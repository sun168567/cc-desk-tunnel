// How Claude looks things up in the service's database: `sql`, a command on every session's PATH beside `devices`
// (see `sessionSsh`), sends a query to the service, which runs it read-only and answers with its rows. What it may
// read is in sql-tables.ts, how the query is held to that in sql-process.ts.
//
// This file is both: the service's end of the socket (`listenSqlRequests`), and the command, which Node runs as it is
// (see session-command.ts). The command imports nothing beyond Node, so that it starts at once.
import { fstatSync } from 'node:fs';
import type { Stats } from 'node:fs';
import {
  askService,
  commandScript,
  commandSocket,
  listenRequests,
  runDirectly,
} from './session-command.ts';
import type { SqlAnswer } from './sql-query.ts';

const MAX_SQL = 100_000;

export const sqlSocket = (dataDir: string) => commandSocket(dataDir, 'sql');

export const listenSqlRequests = (
  path: string,
  run: (sql: string, signal: AbortSignal) => Promise<SqlAnswer>,
) =>
  // Every character of a query may take up to six in JSON.
  listenRequests(path, MAX_SQL * 6 + 100, async (request, signal) => {
    const sql = (request as { sql?: unknown } | null | undefined)?.sql;
    return typeof sql === 'string' && sql.length <= MAX_SQL
      ? run(sql, signal)
      : { outcome: 'error', message: 'unreadable request' };
  });

export const sqlCommand = (path: string, session: string) =>
  commandScript(
    import.meta.url,
    "Runs a read-only query on the service's database; sql with nothing after it lists the tables.",
    path,
    session,
  );

const USAGE = `Usage: sql "SELECT ..."    or the statement on standard input, as a here-document
       sql                 lists the tables open to it, their columns and indexes

Runs one read-only SQLite query on the database of the service: the sessions of all projects and what happened in
them, usage and quota, projects and computers. The first line has the names of the columns, each line after it a row,
all as JSON arrays. A query ends after 10 seconds. At most 1000 rows, 30000 characters in all and 4000 of a value are
shown: select what you need, and read a long value in parts with substr(). The tables may change with any version.
`;

function render(answer: SqlAnswer): { stdout?: string; stderr?: string } {
  switch (answer.outcome) {
    case 'tables':
      return { stdout: answer.text };
    case 'rows': {
      const count = answer.lines.length - 1;
      return {
        stdout: answer.lines.join('\n'),
        stderr: [
          ...(count ? [] : ['No rows.']),
          ...(answer.cells
            ? [
                `Cut short: ${answer.cells} value${answer.cells > 1 ? 's' : ''}. Read one in parts with substr(column, start, length), or take a field of JSON with json_extract().`,
              ]
            : []),
          ...(answer.rest
            ? [
                `Stopped after ${count} row${count === 1 ? '' : 's'}, at the limit of ${answer.rest === 'rows' ? '1000 rows' : '30000 characters'}; there are more. Narrow it with WHERE, select fewer or shorter columns, or go on with LIMIT and OFFSET.`,
              ]
            : []),
        ].join('\n'),
      };
    }
    case 'error':
      return {
        stderr: `Error: ${answer.message}${/^no such (table|column)/.test(answer.message) ? '. Run sql with nothing after it to see the tables and their columns.' : ''}`,
      };
    case 'closed_table':
      return {
        stderr: `Table ${answer.table} is not open to this command. Run sql with nothing after it to see those that are.`,
      };
    case 'not_a_query':
      return {
        stderr:
          'Only a query is run: SELECT, WITH ... SELECT, VALUES or EXPLAIN QUERY PLAN. Nothing can be changed here, and PRAGMA, ATTACH and transactions are not available.',
      };
    case 'several':
      return { stderr: 'More than one statement: send one at a time.' };
    case 'timeout':
      return {
        stderr:
          'Stopped after 10 seconds. Narrow it: name a session_id, a range of time or a column with an index (sql with nothing after it lists them), and see what it reads with EXPLAIN QUERY PLAN.',
      };
    case 'memory':
      return {
        stderr:
          'Stopped for taking too much memory. Sort, group or join fewer or shorter values, such as a field of JSON in place of all of data.',
      };
    case 'busy':
      return { stderr: 'Too many queries wait already. Try again in a moment.' };
    case 'unsupported':
      return {
        stderr:
          "The Node the service runs on is too old to hold a query to what it may read, so none is run. Tell the user: the service's installation needs Node 24.15 or later.",
      };
    case 'withdrawn':
      return { stderr: 'The service is stopping. Try again later.' };
    case 'died':
      return { stderr: 'The query ended without an answer. Try a narrower one.' };
  }
}

// What standard input holds. Claude Code leaves that of a command open with nothing in it, as a socket nobody writes
// to, so such a one counts as empty after a moment; a pipe or a here-document is read to its end.
function given() {
  let kind: Stats;
  try {
    kind = fstatSync(0);
  } catch {
    return Promise.resolve('');
  }
  if (process.stdin.isTTY || kind.isCharacterDevice()) return Promise.resolve('');
  return new Promise<string>((resolve) => {
    let text = '';
    const done = () => {
      clearTimeout(timer);
      // Destroyed, a file would be closed for good (Node 24.24), and the connection to the service could be given its
      // descriptor, 0, which Node on macOS aborts at closing.
      if (kind.isFile()) process.stdin.pause();
      else process.stdin.destroy();
      resolve(text);
    };
    const timer = kind.isFile() || kind.isFIFO() ? undefined : setTimeout(done, 500);
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (chunk: string) => {
      clearTimeout(timer);
      text += chunk;
      if (text.length > MAX_SQL) done();
    });
    process.stdin.on('end', done);
    process.stdin.on('error', done);
  });
}

async function main([path, session, ...args]: string[]) {
  if (args[0] === '-h' || args[0] === '--help') {
    process.stdout.write(USAGE);
    return;
  }
  if (!path || !session || args.length > 1) {
    process.stderr.write(
      args.length > 1 ? `Put the statement in quotes, as one argument.\n${USAGE}` : USAGE,
    );
    process.exitCode = 2;
    return;
  }
  const sql = args[0] ?? (await given());
  if (sql.length > MAX_SQL) {
    process.stderr.write(`A statement may have ${MAX_SQL} characters at most.\n`);
    process.exitCode = 2;
    return;
  }
  askService(
    path,
    { session, sql },
    (value) => {
      const answer = value as SqlAnswer | null | undefined;
      const { stdout, stderr } = (answer?.outcome && render(answer)) || {
        stderr: 'The service returned an unreadable answer.',
      };
      if (stdout) process.stdout.write(`${stdout}\n`);
      if (stderr) process.stderr.write(`${stderr}\n`);
      if (answer?.outcome === 'tables') process.stdout.write(`This session: ${session}\n`);
      if (!stdout) process.exitCode = 1;
      return true;
    },
    {
      closed: 'The service takes no queries now. Try again later.',
      unanswered: 'The service ended the query without an answer.',
    },
  );
}

if (runDirectly(import.meta.url)) void main(process.argv.slice(2));
