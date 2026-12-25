import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import {
  closeSync,
  existsSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { bgSocket } from '../src/bg-command.ts';
import { forwardSocket } from '../src/forward-command.ts';
import { children } from '../src/memory.ts';
import { createProxyServer } from '../src/server.ts';
import { sqlSocket } from '../src/sql-command.ts';
import { MAX_WAITING, SqlQueries } from '../src/sql-query.ts';
import type { SqlAnswer } from '../src/sql-query.ts';
import { CLOSED_TABLES, OPEN_TABLES } from '../src/sql-tables.ts';
import { sessionSsh } from '../src/tunnel.ts';
import { until } from './fixtures/wait.ts';

const linux = process.platform === 'linux';
const onLinux = { skip: !linux && 'looks into /proc' };
const token = `test-sql-service-token-${randomUUID()}`;
const ENDLESS =
  'WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT count(*) FROM c';
const never = new AbortController().signal;

// A directory that goes with the test, once `end` has closed what is in it.
function directory(t: TestContext, end: () => Promise<void>) {
  const dir = mkdtempSync(join(tmpdir(), 'sql-command-'));
  t.after(async () => {
    await end();
    rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });
  return dir;
}
// A service with a session of its own, and nothing connected to it.
async function service(t: TestContext) {
  let open = true;
  const close = async () => {
    if (open) await server.close();
    open = false;
  };
  const dataDir = directory(t, close);
  const server = createProxyServer({ token, dataDir, tunnel: { probe: async () => {} } });
  await server.listen(0);
  const device = { id: randomUUID(), name: '开发机', platform: 'win32' as const };
  const session = server.store.create(randomUUID(), '查历史', 'D:\\work\\额度', device);
  const say = (text: string) =>
    server.store.append(session.id, randomUUID(), {
      type: 'message.user',
      messageId: randomUUID(),
      text,
      scenario: 'chat',
    });
  return { dataDir, server, close, session, say, path: join(dataDir, 'sessions.sqlite') };
}
// The queries of a small database made here, `closed` a table that is not open.
function small(t: TestContext, limitMs?: number) {
  let open = true;
  const close = () => {
    if (open) database.close();
    open = false;
  };
  const dir = directory(t, async () => {
    await queries.close();
    close();
  });
  const path = join(dir, 'small.sqlite');
  const database = new DatabaseSync(path);
  database.exec(`PRAGMA journal_mode = WAL;
    CREATE TABLE migrations (name TEXT PRIMARY KEY);
    INSERT INTO migrations VALUES ('one'), ('two');
    CREATE TABLE events (session_id TEXT, sequence INTEGER, run_id TEXT, data TEXT, PRIMARY KEY (session_id, sequence));
    CREATE TABLE web_settings (id INTEGER PRIMARY KEY, totp_secret TEXT);
    INSERT INTO web_settings VALUES (1, 'KEEP-OUT');
    CREATE VIEW seen AS SELECT totp_secret FROM web_settings;`);
  const queries = new SqlQueries(path, limitMs);
  const run = (sql: string, signal = never) => queries.run(sql, signal);
  return { path, database, queries, run, close };
}
const childOf = (queries: SqlQueries) =>
  (queries as unknown as { jobs: { child?: { pid?: number } }[] }).jobs[0]?.child?.pid;
function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
const gone = (pid: number) => until(() => !alive(pid), `process ${pid} to end`);
// Until the statement itself is under way: Node has started and the worker with it.
const underWay = async (queries: SqlQueries) => {
  const pid = await until(() => childOf(queries), 'the query process');
  if (linux)
    await until(
      () => readdirSync(`/proc/${pid}/fd`).some((fd) => linked(pid, fd).endsWith('.sqlite')),
      'the database to be opened',
    );
  else await delay(1000);
  return pid;
};
function linked(pid: number, fd: string) {
  try {
    return readlinkSync(`/proc/${pid}/fd/${fd}`);
  } catch {
    return '';
  }
}
function rowsOf(answer: SqlAnswer) {
  assert.equal(answer.outcome, 'rows', JSON.stringify(answer));
  return (answer as Extract<SqlAnswer, { outcome: 'rows' }>).lines.map((line) => JSON.parse(line));
}

const command = fileURLToPath(new URL('../src/sql-command.ts', import.meta.url));
// Runs the command as a session does; `input` is what its standard input holds, or nobody's open end by default,
// as Claude Code gives it.
function sql(dataDir: string, session: string, args: string[], input?: string) {
  let file: number | undefined;
  if (input !== undefined) {
    const path = join(dataDir, `input-${randomUUID()}`);
    writeFileSync(path, input);
    file = openSync(path, 'r');
  }
  const child = spawn(process.execPath, [command, sqlSocket(dataDir), session, ...args], {
    stdio: [file ?? 'pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  if (file !== undefined) closeSync(file);
  let stdout = '';
  let stderr = '';
  child.stdout!.setEncoding('utf8').on('data', (chunk) => (stdout += chunk));
  child.stderr!.setEncoding('utf8').on('data', (chunk) => (stderr += chunk));
  const done = once(child, 'close').then(([code]) => ({ code: code as number, stdout, stderr }));
  return { child, done };
}

test('every table of the database is either open to sql or closed to it', async (t) => {
  const { server } = await service(t);
  const tables = server.store.database
    .prepare("SELECT name FROM sqlite_schema WHERE type IN ('table', 'view')")
    .all()
    .map((row) => String(row.name));
  assert.deepEqual(
    tables.toSorted(),
    [...Object.keys(OPEN_TABLES), ...Object.keys(CLOSED_TABLES)].toSorted(),
    'say in sql-tables.ts whether a new table is open, once it is clear what is written to it',
  );
});

test('Claude looks up the sessions with sql, and is told of what it cannot', async (t) => {
  const { dataDir, session, say } = await service(t);
  say('先看看额度');
  say('再改一下');
  const ask = (args: string[], input?: string) => sql(dataDir, session.id, args, input).done;
  const texts = `SELECT sequence, json_extract(data, '$.payload.text') AS text FROM events WHERE session_id = '${session.id}'`;
  assert.deepEqual(await ask([texts]), {
    code: 0,
    stdout: '["sequence","text"]\n[1,"先看看额度"]\n[2,"再改一下"]\n',
    stderr: '',
  });
  // On standard input, with spaces, a semicolon and a comment after it.
  assert.deepEqual(await ask([], `${texts} ORDER BY sequence DESC LIMIT 1;\n-- the last\n`), {
    code: 0,
    stdout: '["sequence","text"]\n[2,"再改一下"]\n',
    stderr: '',
  });
  assert.deepEqual(await ask(['SELECT 1 AS n WHERE 0']), {
    code: 0,
    stdout: '["n"]\n',
    stderr: 'No rows.\n',
  });
  // With nothing asked: the tables, whether its input is empty or left open by whoever started it.
  for (const input of ['', undefined]) {
    const { code, stdout } = await ask([], input);
    assert.equal(code, 0);
    assert.match(
      stdout,
      /^events\(session_id TEXT, sequence INTEGER, run_id TEXT, data TEXT\)\n {2}What happened/m,
    );
    assert.match(stdout, /Indexes: \(session_id, run_id, sequence\), \(session_id, sequence\)/);
    assert.match(stdout, /^Not open: web_settings, web_sessions\.$/m);
    assert.match(stdout, new RegExp(`^This session: ${session.id}$`, 'm'));
  }
  const fails = async (args: string[], words: RegExp, code = 1) => {
    const answer = await ask(args);
    assert.equal(answer.code, code, answer.stderr);
    assert.equal(answer.stdout, '');
    assert.match(answer.stderr, words);
  };
  await fails(['SELECT * FROM web_settings'], /^Table web_settings is not open/);
  await fails(['DELETE FROM events'], /^Only a query is run/);
  await fails(['SELECT 1; SELECT 2'], /^More than one statement/);
  await fails(['SELECT missing FROM events'], /^Error: no such column: missing\. Run sql/);
  await fails(['SELEC 1'], /^Error: near "SELEC": syntax error/);
  await fails(['SELECT', '1'], /^Put the statement in quotes/, 2);
  assert.match((await ask(['--help'])).stdout, /^Usage: sql/);
});

test(
  'sql is on the PATH of a session',
  { skip: process.platform === 'win32' && 'a shell script' },
  async (t) => {
    const { dataDir, session } = await service(t);
    const { bin } = sessionSsh(dataDir, session.id, undefined);
    const child = spawn('bash', ['-c', "sql <<'SQL'\nSELECT count(*) FROM sessions\nSQL"], {
      env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
      stdio: ['pipe', 'pipe', 'inherit'],
    });
    let stdout = '';
    child.stdout.on('data', (chunk) => (stdout += chunk));
    await once(child, 'close');
    assert.equal(stdout, '["count(*)"]\n[1]\n');
  },
);

// The answers to many statements at once, each queue taking its share in turn.
async function answers(path: string, statements: string[]) {
  const queues = Array.from({ length: 4 }, () => new SqlQueries(path));
  const found = new Map<string, SqlAnswer>();
  const left = statements.slice();
  await Promise.all(
    queues.map(async (queries) => {
      for (let next; (next = left.shift()) !== undefined;)
        found.set(next, await queries.run(next, never));
    }),
  );
  return statements.map((statement) => [statement, found.get(statement)] as const);
}

test('a query cannot change anything', async (t) => {
  const { path, database } = small(t);
  const state = () =>
    JSON.stringify([
      database.prepare('SELECT * FROM sqlite_schema').all(),
      database.prepare('SELECT * FROM migrations').all(),
      database.prepare('PRAGMA user_version').all(),
    ]);
  const before = state();
  const other = join(path, '..', 'other.sqlite').replaceAll("'", "''");
  for (const [statement, answer] of await answers(path, [
    "INSERT INTO migrations VALUES ('three')",
    "INSERT INTO migrations VALUES ('three') RETURNING name",
    "WITH x AS (SELECT 'three' AS n) INSERT INTO migrations SELECT n FROM x",
    "REPLACE INTO migrations VALUES ('one')",
    "UPDATE migrations SET name = 'x'",
    'DELETE FROM migrations',
    'DROP TABLE migrations',
    'CREATE TABLE more (a)',
    'CREATE TEMP TABLE more (a)',
    'CREATE TEMP VIEW more AS SELECT * FROM migrations',
    'CREATE VIRTUAL TABLE more USING fts5(a)',
    'ALTER TABLE migrations ADD COLUMN more',
    `ATTACH '${other}' AS other`,
    'DETACH main',
    'PRAGMA user_version',
    'PRAGMA user_version = 3',
    'PRAGMA journal_mode = DELETE',
    'PRAGMA writable_schema = ON',
    'VACUUM',
    `VACUUM INTO '${other}'`,
    'BEGIN',
    'BEGIN IMMEDIATE',
    'COMMIT',
    'SAVEPOINT s',
    'REINDEX',
    'ANALYZE',
  ]))
    assert.deepEqual(answer, { outcome: 'not_a_query' }, statement);
  assert.equal(existsSync(other), false);
  assert.equal(state(), before);
});

test('a query cannot read what is not open', async (t) => {
  const { path } = small(t);
  for (const [statement, answer] of await answers(path, [
    'SELECT * FROM web_settings',
    'SELECT * FROM WEB_Settings',
    'SELECT * FROM "main"."web_settings"',
    'SELECT rowid FROM web_settings',
    'SELECT count(*) FROM web_settings',
    'SELECT exists(SELECT 1 FROM web_settings)',
    'SELECT * FROM seen',
    'SELECT count(*) FROM seen',
    'SELECT name FROM migrations WHERE name IN (SELECT totp_secret FROM web_settings)',
    'SELECT * FROM (SELECT totp_secret FROM web_settings)',
    'WITH x AS (SELECT totp_secret AS s FROM web_settings) SELECT * FROM x',
    'WITH x AS (SELECT totp_secret AS s FROM web_settings) SELECT count(*) FROM x',
    'SELECT name FROM migrations UNION SELECT totp_secret FROM web_settings',
    'SELECT m.name FROM migrations m JOIN web_settings w ON w.id = 1',
    'SELECT max(totp_secret) OVER () FROM web_settings',
    'EXPLAIN SELECT * FROM web_settings',
    'SELECT count(*) FROM web_settings AS c',
    'SELECT count(*) FROM (SELECT 1 FROM web_settings)',
    'WITH web_settings(x) AS (SELECT 1) SELECT count(*) FROM main.web_settings',
  ]))
    assert.deepEqual(answer, { outcome: 'closed_table', table: 'web_settings' }, statement);
  // Of a table no column of which is used, SQLite tells the name as the query has it.
  const cased = [
    'SELECT count(*) FROM WEB_Settings',
    'SELECT count(*) FROM [Web_Settings]',
    'WITH x AS (SELECT 1 FROM Web_Settings) SELECT count(*) FROM x',
    'SELECT count(*) FROM migrations, WEB_SETTINGS',
    'SELECT count(*) FROM Seen',
    'SELECT count(*) FROM DbStat',
  ];
  for (const [statement, answer] of await answers(path, cased))
    assert.equal(answer?.outcome, 'closed_table', statement);
  const others: Record<string, string> = {
    ["SELECT * FROM pragma_table_info('migrations')"]: 'pragma_table_info',
    ["SELECT count(*) FROM pragma_table_info('migrations')"]: 'pragma_table_info',
    ['SELECT * FROM dbstat']: 'dbstat',
    ['SELECT count(*) FROM dbstat']: 'dbstat',
    ['SELECT * FROM sqlite_temp_schema']: 'sqlite_temp_master',
  };
  for (const [statement, answer] of await answers(path, Object.keys(others)))
    assert.deepEqual(answer, { outcome: 'closed_table', table: others[statement] }, statement);
  const failing = [
    "SELECT load_extension('x')",
    'SELECT * FROM sqlite_dbpage',
    'SELECT 1\0; SELECT 2',
    '-- nothing',
  ];
  for (const [statement, answer] of await answers(path, failing))
    assert.equal(answer?.outcome, 'error', statement);
  const several = ['SELECT 1; SELECT 2', 'SELECT 1; DROP TABLE migrations', 'SELECT 1;; x'];
  for (const [statement, answer] of await answers(path, several))
    assert.deepEqual(answer, { outcome: 'several' }, statement);
});

test('a query may use what SQLite has for reading', async (t) => {
  const { run } = small(t);
  const rows = async (statement: string) => rowsOf(await run(statement)).slice(1);
  assert.deepEqual(await rows('WITH x AS (SELECT name FROM migrations) SELECT count(*) FROM x'), [
    [2],
  ]);
  assert.deepEqual(
    await rows(
      'WITH RECURSIVE c(x) AS (VALUES (1) UNION ALL SELECT x + 1 FROM c WHERE x < 3) SELECT x FROM c',
    ),
    [[1], [2], [3]],
  );
  assert.deepEqual(await rows('SELECT count(*) FROM Migrations'), [[2]]);
  assert.deepEqual(await rows(`SELECT value FROM json_each('{"a":[1,2]}', '$.a')`), [[1], [2]]);
  assert.equal((await rows("SELECT fullkey FROM json_tree('[1]')")).length, 2);
  assert.deepEqual(await rows("SELECT name FROM sqlite_schema WHERE name = 'web_settings'"), [
    ['web_settings'],
  ]);
  assert.match(
    String((await rows('EXPLAIN QUERY PLAN SELECT * FROM events'))[0]!.at(-1)),
    /SCAN events/,
  );
  assert.deepEqual(await run("SELECT 9007199254740993 AS n, x'0102' AS n, NULL AS z, 0.5"), {
    outcome: 'rows',
    lines: ['["n","n","z","0.5"]', '[9007199254740993,"<blob of 2 bytes>",null,0.5]'],
    cells: 0,
  });
});

test('what is too long to show is cut, and said to be', async (t) => {
  const { run } = small(t);
  const text = (length: number) => `printf('%.*c', ${length}, 'x')`;
  const count = (n: number) =>
    `WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c LIMIT ${n})`;
  const long = await run(`SELECT ${text(4000)} AS a, ${text(4001)} AS b`);
  assert.ok(long.outcome === 'rows' && long.cells === 1 && !long.rest);
  assert.deepEqual(rowsOf(long)[1], [
    'x'.repeat(4000),
    `${'x'.repeat(4000)}… <4001 characters in all>`,
  ]);
  const many = await run(`${count(1001)} SELECT x FROM c`);
  assert.ok(many.outcome === 'rows' && many.rest === 'rows');
  assert.equal(many.lines.length, 1001);
  assert.equal(
    ((await run(`${count(1000)} SELECT x FROM c`)) as { rest?: string }).rest,
    undefined,
  );
  const wide = await run(`${count(100)} SELECT ${text(1000)} FROM c`);
  assert.ok(wide.outcome === 'rows' && wide.rest === 'size');
  assert.ok(wide.lines.join('\n').length <= 30_000 && wide.lines.length > 25);
  // A first row past the limit by itself is still shown, its values cut shorter.
  const row = await run(`SELECT ${Array(50).fill(text(5000)).join(', ')}`);
  assert.ok(row.outcome === 'rows' && row.lines.length === 2 && row.cells === 50);
  assert.ok(row.lines.join('\n').length <= 30_000);
  assert.equal((await run(`SELECT ${text(17 * 2 ** 20)}`)).outcome, 'error');
});

test('a query that takes too long or too much memory is ended, and the next one runs', async (t) => {
  const { queries, run } = small(t, 1500);
  const first = run(ENDLESS);
  const pid = await underWay(queries);
  assert.deepEqual(await first, { outcome: 'timeout' });
  assert.equal(alive(pid), false, 'the answer comes once the process is gone');
  const memory = small(t);
  const sorted = memory.run(
    'WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT x FROM (SELECT x, randomblob(1000) r FROM c ORDER BY r)',
  );
  // What is sorted stays in memory: no file is written aside, deleted ones that are still open included.
  // (It looks at its own memory in /proc.)
  const files = new Set<string>();
  if (linux) {
    const sorter = await underWay(memory.queries);
    while (alive(sorter)) {
      try {
        for (const fd of readdirSync(`/proc/${sorter}/fd`)) files.add(linked(sorter, fd));
      } catch {}
      await delay(5);
    }
  }
  assert.deepEqual(await sorted, { outcome: 'memory' });
  assert.deepEqual(
    [...files].filter((file) => /^\/(?!dev\/|proc\/)/.test(file)).toSorted(),
    linux ? ['', '-shm', '-wal'].map((end) => memory.path + end) : [],
  );
  assert.deepEqual(rowsOf(await run('SELECT 1 AS n')), [['n'], [1]]);
});

test('the service ends a query process that no longer ends itself', onLinux, async (t) => {
  const { queries, run } = small(t, 1500);
  const answer = run(ENDLESS);
  const pid = await underWay(queries);
  process.kill(pid, 'SIGSTOP');
  assert.deepEqual(await answer, { outcome: 'timeout' });
  assert.equal(alive(pid), false);
});

test('the query process has nothing of the service, and gives way to it', onLinux, async (t) => {
  const { queries, run } = small(t);
  process.env.PROXY_TOKEN = token;
  process.env.NODE_OPTIONS = '--max-http-header-size=20000';
  t.after(() => {
    delete process.env.PROXY_TOKEN;
    delete process.env.NODE_OPTIONS;
  });
  const controller = new AbortController();
  const answer = run(ENDLESS, controller.signal);
  const pid = await underWay(queries);
  const about = (file: string) => readFileSync(`/proc/${pid}/${file}`, 'utf8');
  assert.equal(about('environ'), '');
  assert.ok(
    !about('cmdline').includes('RECURSIVE') && about('cmdline').includes('--disable-sigusr1'),
  );
  assert.equal(about('oom_score_adj').trim(), '500');
  // The nineteenth field of a thread's line, the seventeenth after its name: how far it steps back for others.
  const nice = readdirSync(`/proc/${pid}/task`).map(
    (thread) => about(`task/${thread}/stat`).split(') ')[1]!.split(' ')[16],
  );
  assert.ok(nice.filter((value) => value === '19').length >= 2, nice.join());
  controller.abort();
  assert.deepEqual(await answer, { outcome: 'withdrawn' });
  assert.equal(alive(pid), false);
});

test('queries run one at a time, and only so many wait', async (t) => {
  const { queries, run } = small(t);
  const controller = new AbortController();
  const first = run(ENDLESS, controller.signal);
  const order: number[] = [];
  const dropped = new AbortController();
  const waiting = Array.from({ length: MAX_WAITING }, (_, n) =>
    run(`SELECT ${n} AS n`, n === 3 ? dropped.signal : never).then((answer) => {
      if (answer.outcome === 'rows') order.push(n);
      return answer;
    }),
  );
  assert.deepEqual(await run('SELECT 1'), { outcome: 'busy' });
  // One that is given up while it waits is never begun, and leaves its place.
  dropped.abort();
  assert.deepEqual(await waiting[3], { outcome: 'withdrawn' });
  const last = run('SELECT 8 AS n');
  const pid = await underWay(queries);
  assert.deepEqual(order, []);
  controller.abort();
  assert.deepEqual(await first, { outcome: 'withdrawn' });
  assert.equal(alive(pid), false);
  assert.deepEqual(rowsOf(await last), [['n'], [8]]);
  await Promise.all(waiting);
  assert.deepEqual(order, [0, 1, 2, 4, 5, 6, 7]);
});

test('the query ends with the command that asked it', async (t) => {
  const { dataDir, session } = await service(t);
  const { child, done } = sql(dataDir, session.id, [ENDLESS]);
  if (linux) {
    const process = () =>
      [...children()].find((pid) =>
        readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes('sql-process.ts'),
      );
    const pid = await until(process, 'the query process');
    child.kill('SIGKILL');
    await gone(pid);
  } else {
    await delay(1000);
    child.kill('SIGKILL');
  }
  await done;
  // Nothing holds up the one after it.
  assert.equal((await sql(dataDir, session.id, ['SELECT 1']).done).code, 0);
});

test('the service stops with a query under way, others waiting and connections that ask nothing', async (t) => {
  const { dataDir, session, close, path } = await service(t);
  const ask = (text: string) => sql(dataDir, session.id, [text]);
  const first = ask(ENDLESS);
  const silent = [sqlSocket, bgSocket, forwardSocket].map((of) => connect(of(dataDir)));
  await Promise.all(silent.map((socket) => once(socket, 'connect')));
  const processes = () =>
    [...children()].filter((pid) => {
      try {
        return readFileSync(`/proc/${pid}/cmdline`, 'utf8').includes('sql-process.ts');
      } catch {
        return false;
      }
    });
  // The others are asked once it runs, or one of them could be answered before it.
  if (linux) await until(() => processes().length === 1, 'the query process');
  else await delay(1000);
  const asked = [first, ask('SELECT 1'), ask('SELECT 2')];
  await delay(1000);
  const started = Date.now();
  await close();
  assert.ok(Date.now() - started < 3000, `took ${Date.now() - started} ms`);
  assert.deepEqual(processes(), []);
  for (const { done } of asked) {
    const { code, stderr } = await done;
    assert.equal(code, 1);
    assert.match(stderr, /^The service is stopping\.|^The service takes no queries now\./);
  }
  const database = new DatabaseSync(path);
  assert.equal(database.prepare('PRAGMA integrity_check').get()!.integrity_check, 'ok');
  database.close();
});

test('a query process does not outlive a service that is killed', async (t) => {
  const { path } = small(t);
  const script = join(path, '..', 'service.mjs');
  writeFileSync(
    script,
    `import { SqlQueries } from ${JSON.stringify(new URL('../src/sql-query.ts', import.meta.url).href)};
    const queries = new SqlQueries(${JSON.stringify(path)}, 60_000);
    void queries.run(${JSON.stringify(ENDLESS)}, new AbortController().signal);
    console.log(queries.jobs[0].child.pid);`,
  );
  const parent = spawn(process.execPath, [script], { stdio: ['ignore', 'pipe', 'inherit'] });
  const [line] = await once(parent.stdout, 'data');
  const pid = Number(String(line));
  await delay(1000);
  assert.equal(alive(pid), true);
  parent.kill('SIGKILL');
  await gone(pid);
});

test('the service goes on writing during a query, and a query killed leaves the database whole', async (t) => {
  const { database, queries, run } = small(t);
  const insert = database.prepare('INSERT INTO events VALUES (?, ?, ?, ?)');
  const write = (from: number, rows: number) => {
    for (let n = from; n < from + rows; n++) insert.run('s', n, 'r', 'x'.repeat(200));
  };
  write(0, 5000);
  for (let round = 0; round < 3; round++) {
    const controller = new AbortController();
    const answer = run(
      'SELECT count(*) FROM events a, events b, events c WHERE a.data > b.data',
      controller.signal,
    );
    await underWay(queries);
    write(10_000 * (round + 1), 500);
    controller.abort();
    assert.deepEqual(await answer, { outcome: 'withdrawn' });
  }
  assert.equal(database.prepare('PRAGMA integrity_check').get()!.integrity_check, 'ok');
  assert.deepEqual(rowsOf(await run('SELECT count(*) FROM events'))[1], [6500]);
});

test('a database is read whether or not it has a write-ahead log, an old one as well', async (t) => {
  const { path, run, close } = small(t);
  assert.ok(existsSync(`${path}-wal`));
  assert.deepEqual(rowsOf(await run('SELECT name FROM migrations'))[2], ['two']);
  close();
  assert.ok(!existsSync(`${path}-wal`));
  assert.deepEqual(rowsOf(await run('SELECT name FROM migrations'))[2], ['two']);
  // Written before WAL, and before most of the tables.
  const old = join(path, '..', 'old.sqlite');
  const database = new DatabaseSync(old);
  database.exec(
    "CREATE TABLE migrations (name TEXT); INSERT INTO migrations VALUES ('old'); CREATE TABLE later (a)",
  );
  database.close();
  const queries = new SqlQueries(old);
  assert.deepEqual(rowsOf(await queries.run('SELECT name FROM migrations', never))[1], ['old']);
  // A table nobody has looked at stays closed, and is said to be there.
  assert.deepEqual(await queries.run('SELECT a FROM later', never), {
    outcome: 'closed_table',
    table: 'later',
  });
  const listed = await queries.run('', never);
  assert.ok(listed.outcome === 'tables');
  assert.match(listed.text, /^migrations\(name TEXT\)\n[^]*\nNot open: later\.$/);
});
