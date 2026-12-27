// The process one query of the `sql` command runs in (see sql-query.ts), started for it alone:
//
//   node sql-process.ts <database>
//
// The query comes on standard input as a line of JSON, `""` to list the tables, and its outcome (`SqlOutcome`) goes to
// standard output. Two promises are kept here, by SQLite and not by reading the text of the query: nothing is changed,
// as the database is opened read-only and nothing but a query is compiled, and no table is read that is not open
// (sql-tables.ts), as SQLite asks for every column a statement reads, through a view or a subquery as well.
//
// The query runs in a worker, for the main thread to stay free to end the whole process: when it takes too much
// memory, and when standard input closes, which is the service gone. SQLite cannot be interrupted from Node.
import { writeFileSync } from 'node:fs';
import { constants as os, setPriority } from 'node:os';
import { DatabaseSync, constants } from 'node:sqlite';
import type { DatabaseSyncOptions, StatementSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { CLOSED_TABLES, OPEN_TABLES } from './sql-tables.ts';

export type SqlOutcome =
  // `lines` of JSON, the names of the columns first; `cells` and `rest` say what of it was cut off.
  | { outcome: 'rows'; lines: string[]; cells: number; rest?: 'rows' | 'size' }
  | { outcome: 'tables'; text: string }
  | { outcome: 'error'; message: string }
  | { outcome: 'closed_table'; table: string }
  | { outcome: 'not_a_query' | 'several' | 'memory' | 'unsupported' };

const MAX_CELL = 4000;
const MAX_OUTPUT = 30_000;
const MAX_ROWS = 1000;
// All of the process, some 60 MB of which are Node's own. SQLite's own limit, `PRAGMA hard_heap_limit`, does nothing
// here: Node builds SQLite with SQLITE_DEFAULT_MEMSTATUS=0, without which it does not count what it takes.
const MAX_MEMORY = 256 * 2 ** 20;
const LOOK_EVERY_MS = 25;
// What one value and one row may come to, so that memory cannot run far past the limit between two looks.
const MAX_VALUE = 16 * 2 ** 20;
const MAX_COLUMNS = 100;

function end(outcome?: SqlOutcome): never {
  if (outcome) writeFileSync(1, `${JSON.stringify(outcome)}\n`);
  // `process.exit` would wait for the worker, which hears of nothing while SQLite is at work.
  process.kill(process.pid, 'SIGKILL');
  throw new Error('unreachable');
}

function watch(path: string) {
  // The threads started from here on inherit it.
  try {
    setPriority(os.priority.PRIORITY_LOW);
  } catch {}
  setInterval(() => {
    if (process.memoryUsage.rss() > MAX_MEMORY) end({ outcome: 'memory' });
  }, LOOK_EVERY_MS);
  let text = '';
  let started = false;
  process.stdin.setEncoding('utf8');
  process.stdin.on('close', () => end());
  process.stdin.on('error', () => end());
  process.stdin.on('data', (chunk: string) => {
    text += chunk;
    const line = text.indexOf('\n');
    if (line < 0 || started) return;
    started = true;
    const worker = new Worker(fileURLToPath(import.meta.url), {
      workerData: { path, sql: JSON.parse(text.slice(0, line)) },
    });
    worker.on('message', (outcome: SqlOutcome) => end(outcome));
    worker.on('error', (error: NodeJS.ErrnoException) =>
      end(
        error.code === 'ERR_WORKER_OUT_OF_MEMORY'
          ? { outcome: 'memory' }
          : { outcome: 'error', message: error.message },
      ),
    );
  });
}

function query({ path, sql }: { path: string; sql: string }): SqlOutcome {
  const limits = { length: MAX_VALUE, column: MAX_COLUMNS };
  const database = new DatabaseSync(path, {
    readOnly: true,
    timeout: 2000,
    limits,
  } as DatabaseSyncOptions);
  // They came with Node 24.10 and 24.15. Without them nothing here is promised, so no query is run either.
  if (
    typeof database.setAuthorizer !== 'function' ||
    (database as { limits?: { length: number } }).limits?.length !== MAX_VALUE
  )
    return { outcome: 'unsupported' };
  // What a sort or a grouping sets aside counts as memory, and is not written to a file.
  database.exec('PRAGMA temp_store = MEMORY');
  if (!sql.trim()) return { outcome: 'tables', text: tables(database) };
  const stored = new Set(
    [
      ...database.prepare('SELECT name FROM sqlite_schema').all(),
      ...database.prepare('PRAGMA module_list').all(),
    ].map((row) => String(row.name).toLowerCase()),
  );
  // Of a table no column of which is used, as in `count(*)`, SQLite asks with an empty column, and so it does of what
  // the query itself names in a WITH, whose own tables it asks about apart. The name is then as the query has it, in
  // capitals or not.
  const ownName = (table: string | null, column: string | null) =>
    !column &&
    (!table || (!stored.has(table.toLowerCase()) && !/^(?:pragma|sqlite)_/i.test(table)));
  let refused: { table?: string } | undefined;
  database.setAuthorizer((action, subject, detail) => {
    const { SQLITE_SELECT, SQLITE_RECURSIVE, SQLITE_FUNCTION, SQLITE_READ } = constants;
    if (
      action === SQLITE_SELECT ||
      action === SQLITE_RECURSIVE ||
      (action === SQLITE_FUNCTION && detail !== 'load_extension') ||
      (action === SQLITE_READ && (readable(subject) || ownName(subject, detail)))
    )
      return constants.SQLITE_OK;
    refused ??= action === SQLITE_READ ? { table: String(subject) } : {};
    return constants.SQLITE_DENY;
  });
  // SQLite reads a text up to a NUL and Node compiles its first statement alone: what follows would go unnoticed.
  if (sql.includes('\0'))
    return { outcome: 'error', message: 'the statement holds a NUL character' };
  try {
    const statement = compile(database, sql);
    if (!statement) return { outcome: 'error', message: 'there is no statement in it' };
    if (follows(database, sql.slice(statement.sourceSQL.length))) return { outcome: 'several' };
    if (!statement.columns().length) return { outcome: 'not_a_query' };
    return read(statement);
  } catch (error) {
    const { errcode, message } = error as { errcode?: number; message: string };
    // 7 is SQLITE_NOMEM.
    if (errcode === 7) return { outcome: 'memory' };
    if (!refused || errcode !== 23) return { outcome: 'error', message };
    return refused.table === undefined
      ? { outcome: 'not_a_query' }
      : { outcome: 'closed_table', table: refused.table };
  }
}
// `json_each` and `json_tree` are functions that read as tables; the schema is what every table's definition is in.
const EXTRA = new Set(['json_each', 'json_tree', 'sqlite_master', 'sqlite_schema']);
const readable = (table: string | null) =>
  table !== null &&
  (Object.hasOwn(OPEN_TABLES, table.toLowerCase()) || EXTRA.has(table.toLowerCase()));

// Whether the text after a statement holds another, rather than spaces and comments.
function follows(database: DatabaseSync, rest: string) {
  const text = rest.replace(/^[\s;]+/, '');
  if (!text) return false;
  try {
    return !!compile(database, text);
  } catch {
    return true;
  }
}
// The first statement of a text, or none where it holds spaces and comments alone. Node tells of that with an error of
// its own: from 24.21 on as it compiles the text, before that as the statement is used.
function compile(database: DatabaseSync, text: string) {
  try {
    const statement = database.prepare(text);
    return statement.sourceSQL ? statement : undefined;
  } catch (error) {
    const { code } = error as NodeJS.ErrnoException;
    if (code === 'ERR_INVALID_ARG_VALUE' || code === 'ERR_INVALID_STATE') return undefined;
    throw error;
  }
}

function read(statement: StatementSync): SqlOutcome {
  statement.setReturnArrays(true);
  // Integers past 2^53 would be an error otherwise.
  statement.setReadBigInts(true);
  let cells = 0;
  const line = (values: unknown[], limit: number) => {
    let cut = 0;
    const words = values.map((value) => {
      if (typeof value === 'bigint') return String(value);
      if (value instanceof Uint8Array) return JSON.stringify(`<blob of ${value.length} bytes>`);
      if (typeof value !== 'string' || value.length <= limit) return JSON.stringify(value);
      cut++;
      return JSON.stringify(`${value.slice(0, limit)}… <${value.length} characters in all>`);
    });
    return { text: `[${words.join(',')}]`, cut };
  };
  let room = MAX_OUTPUT;
  const lines: string[] = [];
  const add = (values: unknown[]) => {
    let limit = MAX_CELL;
    let { text, cut } = line(values, limit);
    // The names of the columns and the first row are shown whatever their length, cut shorter to fit.
    while (text.length >= room && lines.length < 2 && limit > 0) {
      limit = Math.floor(limit / 2);
      ({ text, cut } = line(values, limit));
    }
    if (text.length >= room) return false;
    room -= text.length + 1;
    cells += cut;
    lines.push(text);
    return true;
  };
  add(statement.columns().map((column) => column.name));
  for (const row of statement.iterate() as Iterable<unknown>) {
    if (lines.length > MAX_ROWS) return { outcome: 'rows', lines, cells, rest: 'rows' };
    if (!add(row as unknown[])) return { outcome: 'rows', lines, cells, rest: 'size' };
  }
  return { outcome: 'rows', lines, cells };
}

// The tables open, as they are in this database, with their columns and what finds a row quickly.
function tables(database: DatabaseSync) {
  const quoted = (name: string) => `'${name.replaceAll("'", "''")}'`;
  const rows = (sql: string) => database.prepare(sql).all() as Record<string, unknown>[];
  const names = rows("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY rowid").map(
    (row) => String(row.name),
  );
  const open = names.filter((name) => Object.hasOwn(OPEN_TABLES, name));
  return [
    ...open.flatMap((name) => {
      const columns = rows(`PRAGMA table_info(${quoted(name)})`).map((column) =>
        `${column.name} ${column.type}`.trim(),
      );
      const keys = rows(`PRAGMA index_list(${quoted(name)})`).map(
        (index) =>
          `(${rows(`PRAGMA index_info(${quoted(String(index.name))})`)
            .map((column) => column.name)
            .join(', ')})`,
      );
      return [
        `${name}(${columns.join(', ')})`,
        `  ${OPEN_TABLES[name]}`,
        ...(keys.length ? [`  Indexes: ${keys.join(', ')}`] : []),
      ];
    }),
    `Not open: ${names.filter((name) => !open.includes(name)).join(', ') || Object.keys(CLOSED_TABLES).join(', ')}.`,
  ].join('\n');
}

if (isMainThread) watch(process.argv[2]!);
else parentPort!.postMessage(query(workerData as { path: string; sql: string }));
