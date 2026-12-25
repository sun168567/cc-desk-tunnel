import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { UsageLog, createUsageReceiver, telemetryEnvironment } from '../src/usage.ts';

const minute = 60_000;
const hour = 60 * minute;
const base = Date.parse('2026-10-06T00:00:00.000Z');
function record(at: number, values: Record<string, string | number>, name = 'api_request') {
  return {
    timeUnixNano: `${at}000000`,
    body: { stringValue: `claude_code.${name}` },
    attributes: Object.entries({
      'event.name': name,
      'event.timestamp': new Date(at).toISOString(),
      'user.email': 'user@example.invalid',
      ...values,
    }).map(([key, value]) => ({
      key,
      value:
        typeof value === 'string'
          ? { stringValue: value }
          : Number.isInteger(value)
            ? { intValue: value }
            : { doubleValue: value },
    })),
  };
}
const request = (at: number, id: string, extra: Record<string, string | number> = {}) =>
  record(at, {
    'session.id': '4f0c9d0e-1111-4222-8333-444455556666',
    model: 'claude-opus-5-5',
    input_tokens: 10,
    output_tokens: 200,
    cache_read_tokens: 1000,
    cache_creation_tokens: 50,
    cost_usd: 0.5,
    duration_ms: 3000,
    ttft_ms: 1000,
    request_id: id,
    query_source: 'sdk',
    ...extra,
  });
const batch = (...logRecords: unknown[]) => ({ resourceLogs: [{ scopeLogs: [{ logRecords }] }] });

test('collector keeps model requests only, once each, without account identity', () => {
  const database = new DatabaseSync(':memory:');
  const log = new UsageLog(database);
  assert.equal(
    log.ingest(
      batch(
        record(base, { prompt: '<REDACTED>' }, 'user_prompt'),
        request(base, 'req_1'),
        request(base + 1, 'req_2'),
      ),
    ),
    2,
  );
  assert.equal(log.ingest(batch(request(base, 'req_1'))), 0);
  assert.equal(log.ingest({ unexpected: true }), 0);
  const columns = (
    database.prepare('PRAGMA table_info(api_requests)').all() as { name: string }[]
  ).map((column) => column.name);
  assert.ok(!columns.some((name) => /email|user|account|prompt(?!_id$)/.test(name)));
  const page = log.query({ limit: 1, bucketMinutes: 60, offsetMinutes: 0 }, () => '标题');
  assert.equal(page.rows.length, 1);
  assert.equal(page.hasMore, true);
  assert.deepEqual(
    { ...page.rows[0], id: 0 },
    {
      id: 0,
      at: new Date(base + 1).toISOString(),
      sessionId: '4f0c9d0e-1111-4222-8333-444455556666',
      sessionTitle: '标题',
      model: 'claude-opus-5-5',
      inputTokens: 10,
      outputTokens: 200,
      cacheReadTokens: 1000,
      cacheCreationTokens: 50,
      costUsd: 0.5,
      durationMs: 3000,
      ttftMs: 1000,
      source: 'sdk',
    },
  );
  assert.equal(page.totals.requests, 2);
  assert.equal(page.totals.costUsd, 1);
  assert.equal(page.totals.outputPerSecond, 100);
  assert.equal(
    log.query(
      { limit: 1, beforeId: page.rows[0].id, bucketMinutes: 60, offsetMinutes: 0 },
      () => null,
    ).hasMore,
    false,
  );
});

test('filters, buckets in the viewer time zone, and retention limits', () => {
  const log = new UsageLog(new DatabaseSync(':memory:'), 35, 3);
  log.ingest(
    batch(
      request(base - 30 * hour, 'a', { model: 'claude-haiku-4-5' }),
      request(base - 2 * hour, 'b'),
      request(base + hour, 'c', { model: 'claude-haiku-4-5', ttft_ms: 5000, duration_ms: 4000 }),
      request(base + 2 * hour, 'd'),
    ),
  );
  const range = {
    from: new Date(base - 3 * hour).toISOString(),
    to: new Date(base + 3 * hour).toISOString(),
    limit: 100,
    offsetMinutes: 480,
  };
  const daily = log.query({ ...range, bucketMinutes: 1440 }, () => null);
  // 22:00, 01:00 and 02:00 UTC are all the same calendar day at UTC+8.
  assert.deepEqual(
    daily.series.map((item) => [item.at, item.requests]),
    [['2026-10-05T16:00:00.000Z', 3]],
  );
  assert.deepEqual(daily.models, ['claude-haiku-4-5', 'claude-opus-5-5']);
  const haiku = log.query({ ...range, bucketMinutes: 60, model: 'claude-haiku-4-5' }, () => null);
  assert.equal(haiku.totals.requests, 1);
  assert.equal(haiku.totals.outputPerSecond, null);
  assert.deepEqual(haiku.models, daily.models);
  // The breakdown by model covers the range whatever the filter; each bucket splits its tokens by kind.
  assert.deepEqual(daily.byModel.map((item) => [item.model, item.requests]).sort(), [
    ['claude-haiku-4-5', 1],
    ['claude-opus-5-5', 2],
  ]);
  assert.deepEqual(haiku.byModel, daily.byModel);
  const [day] = daily.series;
  assert.equal(
    day.inputTokens + day.outputTokens + day.cacheReadTokens + day.cacheCreationTokens,
    day.tokens,
  );
  assert.ok(day.cacheReadTokens > 0);
  // Pages are counted from the newest record.
  const first = log.query({ ...range, bucketMinutes: 60, limit: 2 }, () => null);
  const second = log.query({ ...range, bucketMinutes: 60, limit: 2, offset: 2 }, () => null);
  assert.equal(first.hasMore, true);
  assert.equal(second.hasMore, false);
  assert.deepEqual(
    [...first.rows, ...second.rows].map((row) => row.id),
    daily.rows.map((row) => row.id),
  );
  assert.equal(second.totals.requests, 3);
  log.prune(base + 3 * hour);
  assert.equal(
    log.query({ limit: 100, bucketMinutes: 60, offsetMinutes: 0 }, () => null).totals.requests,
    3,
  );
  log.prune(base + 40 * 24 * hour);
  assert.equal(
    log.query({ limit: 100, bucketMinutes: 60, offsetMinutes: 0 }, () => null).totals.requests,
    0,
  );
});

test('period statistics follow the official windows, including early resets and expiry', () => {
  const log = new UsageLog(new DatabaseSync(':memory:'));
  const limits = (fiveHour: [number, number], week: [number, number]) => ({
    windows: [
      {
        name: 'five_hour',
        utilization: fiveHour[0],
        resetsAt: new Date(fiveHour[1]).toISOString(),
      },
      { name: 'seven_day', utilization: week[0], resetsAt: new Date(week[1]).toISOString() },
    ],
  });
  const weekEnd = base + 5 * 24 * hour;
  log.ingest(batch(request(base - 3 * 24 * hour, 'old'), request(base + hour, 'w1')));
  log.observe(limits([20, base + 5 * hour], [30, weekEnd]), base + hour + 1);
  const count = (now: number) =>
    Object.fromEntries(log.summary(now).windows.map((window) => [window.name, window.requests]));
  // First observation: the period start is derived from the reported reset time.
  assert.deepEqual(count(base + hour + 2), { five_hour: 1, seven_day: 1 });
  assert.equal(
    log.summary(base + hour + 2).windows[1].startedAt,
    new Date(weekEnd - 7 * 24 * hour).toISOString(),
  );

  // Sub-second jitter in the reported reset time is not a new period.
  log.ingest(batch(request(base + 2 * hour, 'w2')));
  log.observe(limits([40, base + 5 * hour + 900], [31, weekEnd - 700]), base + 2 * hour + 1);
  assert.deepEqual(count(base + 2 * hour + 2), { five_hour: 2, seven_day: 2 });

  // Past the reset time and before any new report, the old period's requests no longer count.
  assert.deepEqual(count(base + 6 * hour), { five_hour: 0, seven_day: 2 });
  assert.equal(log.summary(base + 6 * hour).windows[0].utilization, null);

  // A new five-hour window starts with the first request after expiry.
  log.ingest(batch(request(base + 7 * hour, 'w3')));
  log.observe(limits([5, base + 12 * hour], [32, weekEnd]), base + 7 * hour + 1);
  assert.deepEqual(count(base + 7 * hour + 2), { five_hour: 1, seven_day: 3 });

  // A reset granted early clears the weekly utilization while its reset time stays; statistics restart too, once
  // the readings have kept saying so.
  log.ingest(batch(request(base + 8 * hour, 'w4')));
  log.observe(limits([10, base + 12 * hour], [0, weekEnd]), base + 8 * hour + 1);
  assert.deepEqual(count(base + 8 * hour + 2), { five_hour: 2, seven_day: 4 });
  log.observe(limits([10, base + 12 * hour], [0, weekEnd]), base + 8 * hour + 10 * minute + 1);
  assert.deepEqual(count(base + 9 * hour), { five_hour: 2, seven_day: 1 });
});

test('a period survives jitter and repeated readings, and a cut-short one is restored', () => {
  const database = new DatabaseSync(':memory:');
  const log = new UsageLog(database);
  const weekEnd = base + 3 * 24 * hour;
  const weekStart = new Date(weekEnd - 7 * 24 * hour).toISOString();
  const reading = (utilization: number, at: number, resetsAt: number | null = weekEnd) => ({
    measuredAt: new Date(at).toISOString(),
    windows: [
      {
        name: 'seven_day',
        utilization,
        resetsAt: resetsAt === null ? null : new Date(resetsAt).toISOString(),
      },
    ],
  });
  const started = () => log.summary(base + 3 * hour).windows[0].startedAt;
  log.ingest(batch(request(base, 'j1')));
  log.observe(reading(45, base + hour));
  // Two readings a few milliseconds apart, the later one a point lower.
  log.observe(reading(44, base + hour + 36));
  assert.equal(started(), weekStart);
  // Another session's long turn emits the reading it took earlier once more.
  log.observe(reading(47, base + 2 * hour));
  log.observe(reading(30, base + hour + 10), base + 2 * hour + 5);
  assert.equal(started(), weekStart);
  assert.equal(log.summary(base + 3 * hour).windows[0].utilization, 47);
  assert.equal(log.summary(base + 3 * hour).windows[0].requests, 1);
  // A reset granted early leaves the reset time alone, and something has been used again by the next reading.
  log.observe(reading(3, base + 2 * hour + 100));
  assert.equal(started(), weekStart);
  log.observe(reading(4, base + 2 * hour + 100 + 10 * minute));
  assert.equal(started(), new Date(base + 2 * hour).toISOString());
  assert.equal(log.summary(base + 3 * hour).windows[0].requests, 0);

  // An expired window is reported empty and without a reset time; its next period is told by the new one.
  const five = (utilization: number, at: number, resetsAt: number | null) => ({
    measuredAt: new Date(at).toISOString(),
    windows: [
      {
        name: 'five_hour',
        utilization,
        resetsAt: resetsAt === null ? null : new Date(resetsAt).toISOString(),
      },
    ],
  });
  const fiveStart = () =>
    log.summary(base + 9 * hour).windows.find((window) => window.name === 'five_hour')!.startedAt;
  log.observe(five(2, base + hour, base + 5 * hour));
  log.observe(five(0, base + 6 * hour, null));
  log.observe(five(1, base + 7 * hour, base + 11.5 * hour));
  assert.equal(fiveStart(), new Date(base + 6.5 * hour).toISOString());

  // A database written before the fix: the start is put back once, and the records stay.
  const old = new DatabaseSync(':memory:');
  new UsageLog(old).ingest(batch(request(Date.now() - hour, 'kept')));
  const resetsAt = Date.now() + 2 * 24 * hour;
  old.exec("DELETE FROM migrations WHERE name = 'usage-window-start'");
  old
    .prepare('INSERT INTO usage_windows VALUES (?, ?, ?, ?, ?)')
    .run('seven_day', Date.now() - 60_000, resetsAt, 51, Date.now() - 1000);
  const records = old.prepare('SELECT * FROM api_requests ORDER BY id').all();
  const restored = new UsageLog(old).summary().windows[0];
  assert.equal(restored.startedAt, new Date(resetsAt - 7 * 24 * hour).toISOString());
  assert.equal(restored.requests, 1);
  assert.deepEqual(old.prepare('SELECT * FROM api_requests ORDER BY id').all(), records);
  // Recovery is once only; a later explicitly observed reset must survive a restart.
  old.prepare('UPDATE usage_windows SET started_at = ?').run(Date.now() - 500);
  new UsageLog(old);
  assert.ok(
    Number(old.prepare('SELECT started_at FROM usage_windows').get()!.started_at) >
      Date.now() - 5000,
  );
});

test('period recovery preserves an early reset recorded in the original quota events', () => {
  const db = new DatabaseSync(':memory:');
  const log = new UsageLog(db);
  const now = Date.now();
  const end = now + 2 * 24 * hour;
  log.ingest(batch(request(now - 4 * hour, 'before-reset'), request(now - hour, 'after-reset')));
  db.exec(
    "DELETE FROM migrations WHERE name = 'usage-window-start'; CREATE TABLE events (data TEXT NOT NULL)",
  );
  db.prepare('INSERT INTO usage_windows VALUES (?, ?, ?, ?, ?)').run(
    'seven_day',
    now - 60000,
    end,
    20,
    now,
  );
  const insert = db.prepare('INSERT INTO events VALUES (?)');
  for (const [at, utilization] of [
    [now - 3 * hour, 60],
    [now - 2 * hour, 2],
    [now - hour, 20],
  ]) {
    insert.run(
      JSON.stringify({
        createdAt: new Date(at).toISOString(),
        payload: {
          type: 'native.metrics',
          rateLimits: {
            available: true,
            measuredAt: new Date(at).toISOString(),
            windows: [{ name: 'seven_day', resetsAt: new Date(end).toISOString(), utilization }],
          },
        },
      }),
    );
  }
  const records = db.prepare('SELECT * FROM api_requests ORDER BY id').all();
  const events = db.prepare('SELECT * FROM events').all();
  const recovered = new UsageLog(db).summary().windows[0];
  assert.equal(recovered.requests, 1);
  assert.equal(recovered.startedAt, new Date(now - 3 * hour).toISOString());
  assert.deepEqual(db.prepare('SELECT * FROM api_requests ORDER BY id').all(), records);
  assert.deepEqual(db.prepare('SELECT * FROM events').all(), events);
});

// Readings of the five-hour window, whose period began at `base` and ends five hours later unless said otherwise.
const end = base + 5 * hour;
const five = (utilization: number, at: number, resetsAt: number | null = end) => ({
  source: 'reply' as const,
  measuredAt: new Date(at).toISOString(),
  windows: [
    {
      name: 'five_hour',
      utilization,
      resetsAt: resetsAt === null ? null : new Date(resetsAt).toISOString(),
    },
  ],
});
const startOf = (log: UsageLog) =>
  Date.parse(log.summary(base + 4 * hour + 59 * minute).windows[0]!.startedAt);

test('a reset time that moves and comes back takes the start of the period with it', () => {
  const log = new UsageLog(new DatabaseSync(':memory:'));
  log.ingest(batch(request(base + minute, 'early'), request(base + 3 * hour, 'late')));
  log.observe(five(50, base + 2 * hour));
  log.observe(five(51, base + 2 * hour + minute, end + 10 * minute));
  assert.equal(startOf(log), base + 10 * minute);
  log.observe(five(52, base + 2 * hour + 2 * minute));
  assert.equal(startOf(log), base);
  assert.equal(log.summary(base + 4 * hour).windows[0]!.requests, 2);
});

test('a fall in utilization starts a period only once it has held for ten minutes', () => {
  const fall = base + 2 * hour;
  const fallen = () => {
    const database = new DatabaseSync(':memory:');
    const log = new UsageLog(database);
    log.observe(five(52, fall - 3 * minute));
    log.observe(five(3, fall));
    assert.equal(startOf(log), base);
    return { database, log };
  };
  // Back at its level, or a little under it as readings differ, it was no reset; the wait does not go on from there.
  const back = fallen().log;
  back.observe(five(49, fall + 5 * minute));
  back.observe(five(50, fall + 15 * minute));
  assert.equal(startOf(back), base);
  back.observe(five(2, fall + 20 * minute));
  back.observe(five(2, fall + 29 * minute));
  assert.equal(startOf(back), base);
  back.observe(five(2, fall + 30 * minute));
  assert.equal(startOf(back), fall + 15 * minute);

  // Two sources that take turns, one of them behind, never hold a low level.
  const taking = fallen().log;
  for (let at = fall + minute; at < fall + 40 * minute; at += 2 * minute) {
    taking.observe(five(53, at));
    taking.observe(five(3, at + minute));
  }
  taking.observe(five(54, fall + 41 * minute));
  assert.equal(startOf(taking), base);

  // Held, it dates from the last reading before the fall, whatever has been used since, and stays so.
  const { database, log } = fallen();
  log.observe(five(5, fall + 9 * minute));
  assert.equal(startOf(log), base);
  // The wait, and later the start it gave, outlive the service.
  const restarted = new UsageLog(database);
  assert.equal(startOf(restarted), base);
  restarted.observe(five(8, fall + 10 * minute));
  assert.equal(startOf(restarted), fall - 3 * minute);
  const again = new UsageLog(database);
  again.observe(five(30, fall + hour));
  assert.equal(startOf(again), fall - 3 * minute);
  // A reset time that moves meanwhile gives its own start, and coming back the one it had.
  again.observe(five(31, fall + hour + minute, end + 20 * minute));
  assert.equal(startOf(again), base + 20 * minute);
  again.observe(five(32, fall + hour + 2 * minute));
  assert.equal(startOf(again), fall - 3 * minute);
  // A later fall that does not hold leaves it too.
  again.observe(five(1, fall + hour + 3 * minute));
  again.observe(five(33, fall + hour + 4 * minute));
  assert.equal(startOf(again), fall - 3 * minute);
});

test('an early reset that brings a new reset time starts the period that time gives', () => {
  const log = new UsageLog(new DatabaseSync(':memory:'));
  log.observe(five(52, base + 2 * hour));
  log.observe(five(3, base + 2 * hour + minute));
  log.observe(five(4, base + 2 * hour + 3 * minute, base + 7 * hour + 2 * minute));
  assert.equal(startOf(log), base + 2 * hour + 2 * minute);
  log.observe(five(9, base + 3 * hour, base + 7 * hour + 2 * minute));
  assert.equal(startOf(log), base + 2 * hour + 2 * minute);
});

test('a window already past its reset says nothing of the period under way', () => {
  const log = new UsageLog(new DatabaseSync(':memory:'));
  log.observe(five(10, base + hour));
  log.observe(five(90, base + 2 * hour, base - hour));
  assert.equal(startOf(log), base);
  assert.equal(log.summary(base + 3 * hour).windows[0]!.utilization, 10);
});

test('a period cut short before is put back by its reset time as the service is upgraded', () => {
  const database = new DatabaseSync(':memory:');
  new UsageLog(database);
  // As the version before left it: its own correction done, the period cut where the reset time had moved.
  database.exec(`DROP TABLE usage_falls; DROP TABLE quota_readings;
    DELETE FROM migrations; INSERT INTO migrations VALUES ('usage-window-start'), ('usage-device')`);
  const now = Date.now();
  const resetsAt = now + 2 * hour;
  const insert = database.prepare('INSERT INTO usage_windows VALUES (?, ?, ?, ?, ?)');
  insert.run('five_hour', now - minute, resetsAt, 51, now - 1000);
  insert.run('other', now - minute, resetsAt, 51, now - 1000);
  const upgraded = new UsageLog(database);
  const starts = () => upgraded.summary(now).windows.map((window) => Date.parse(window.startedAt));
  assert.deepEqual(starts(), [resetsAt - 5 * hour, now - minute]);
  upgraded.keep(five(52, now, resetsAt));
  assert.equal(database.prepare('SELECT COUNT(*) AS n FROM quota_readings').get()!.n, 1);
});

test('the quota readings are kept as each source gave them, once until they change', () => {
  const database = new DatabaseSync(':memory:');
  const log = new UsageLog(database, 35, 4);
  const at = (minutes: number) => base + minutes * minute;
  const rows = () =>
    database
      .prepare('SELECT at, source, windows, error FROM quota_readings ORDER BY id')
      .all()
      .map((row) => [
        (Number(row.at) - base) / minute,
        row.source,
        row.windows && JSON.parse(String(row.windows))[0].utilization,
        row.error,
      ]);
  log.keep(five(10, at(0)));
  log.keep(five(10, at(1)));
  // `/usage` gives the same reset time a fraction of a second apart.
  log.keep(five(10, at(2), end + 300));
  log.keep({ ...five(10, at(3)), source: 'terminal' });
  log.keep(five(10, at(4), end + 10 * minute));
  assert.deepEqual(rows(), [
    [0, 'reply', 10, null],
    [3, 'terminal', 10, null],
    [4, 'reply', 10, null],
  ]);
  assert.deepEqual(
    JSON.parse(String(database.prepare('SELECT windows FROM quota_readings').get()!.windows)),
    five(10, at(0)).windows,
  );
  const failed = (minutes: number) => ({
    source: 'query' as const,
    measuredAt: new Date(at(minutes)).toISOString(),
    windows: [],
    error: 'service:status.readTimeout',
  });
  log.keep(failed(5));
  log.keep(failed(6));
  log.keep({ ...five(11, at(7)), source: 'query' });
  log.keep(failed(8));
  assert.deepEqual(rows().slice(3), [
    [5, 'query', null, 'service:status.readTimeout'],
    [7, 'query', 11, null],
    [8, 'query', null, 'service:status.readTimeout'],
  ]);
  // Kept as long as the request records, and no more rows than of those.
  log.prune(at(9));
  assert.deepEqual(
    rows().map(([minutes]) => minutes),
    [4, 5, 7, 8],
  );
  log.prune(at(7) + 35 * 24 * hour);
  assert.deepEqual(
    rows().map(([minutes]) => minutes),
    [7, 8],
  );
  const columns = database.prepare('PRAGMA table_info(quota_readings)').all();
  assert.deepEqual(
    columns.map((column) => column.name),
    ['id', 'at', 'source', 'windows', 'error'],
  );
});

test('loopback receiver accepts OTLP JSON log exports', async () => {
  const log = new UsageLog(new DatabaseSync(':memory:'));
  const receiver = createUsageReceiver(log);
  const endpoint = await receiver.listen();
  try {
    assert.match(endpoint, /^http:\/\/127\.0\.0\.1:\d+\/v1\/logs$/);
    assert.equal(telemetryEnvironment(endpoint).OTEL_EXPORTER_OTLP_LOGS_ENDPOINT, endpoint);
    const post = (body: string, path = '') =>
      fetch(endpoint + path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
      });
    assert.equal(
      (await post(JSON.stringify(batch(request(base, 'http', { input_tokens: '12' }))))).status,
      200,
    );
    assert.equal((await post('not json')).status, 400);
    assert.equal((await post('{}', '/other')).status, 404);
    const page = log.query({ limit: 10, bucketMinutes: 60, offsetMinutes: 0 }, () => null);
    assert.equal(page.rows.length, 1);
    assert.equal(page.rows[0].inputTokens, 12);
  } finally {
    await receiver.close();
  }
});

test('a turn is summed over its time window with the figures the call log shows', () => {
  const log = new UsageLog(new DatabaseSync(':memory:'));
  const session = '4f0c9d0e-1111-4222-8333-444455556666';
  log.ingest(
    batch(
      request(base - 1000, 'before'),
      request(base, 'a'),
      request(base + 5000, 'b', { output_tokens: 400, ttft_ms: 500, duration_ms: 2500 }),
      // Streamed time is what is left after the first token: 2000 ms and 2000 ms for 600 tokens.
      request(base + 9000, 'elsewhere', { 'session.id': 'ffffffff-1111-4222-8333-444455556666' }),
      request(base + 20000, 'after'),
    ),
  );
  assert.deepEqual(
    log.turnStats(session, { promptIds: [], startedAt: base, endedAt: base + 10000 }),
    {
      requests: 2,
      inputTokens: 20,
      outputTokens: 600,
      cacheReadTokens: 2000,
      cacheCreationTokens: 100,
      modelMs: 5500,
      mainRequests: 2,
      ttftMs: 750,
      outputPerSecond: 150,
    },
  );
  assert.deepEqual(
    log.turnStats(session, { promptIds: [], startedAt: base + 30000, endedAt: base + 40000 }),
    {
      requests: 0,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      modelMs: 0,
      mainRequests: 0,
      ttftMs: null,
      outputPerSecond: null,
    },
  );
});

test('a session is summed over all its requests, turns being its distinct prompts', () => {
  const log = new UsageLog(new DatabaseSync(':memory:'));
  const session = '4f0c9d0e-1111-4222-8333-444455556666';
  assert.deepEqual(log.sessionStats(session), {
    turns: 0,
    requests: 0,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    costUsd: 0,
    modelMs: 0,
    ttftMs: null,
    outputPerSecond: null,
    firstRecordAt: null,
  });
  log.ingest(
    batch(
      request(base, 'a1', { 'prompt.id': 'p1' }),
      request(base + 1000, 'a2', {
        'prompt.id': 'p1',
        output_tokens: 400,
        ttft_ms: 500,
        duration_ms: 2500,
      }),
      request(base + 2000, 'b1', { 'prompt.id': 'p2' }),
      request(base + 3000, 'unnamed'),
      request(base + 4000, 'elsewhere', {
        'session.id': 'ffffffff-1111-4222-8333-444455556666',
        'prompt.id': 'p3',
      }),
    ),
  );
  // Streamed time is what is left after the first token: 2000, 2000 and 2000 ms for 800 and 200 tokens.
  assert.deepEqual(log.sessionStats(session), {
    turns: 2,
    requests: 4,
    inputTokens: 40,
    outputTokens: 1000,
    cacheReadTokens: 4000,
    cacheCreationTokens: 200,
    costUsd: 2,
    modelMs: 11500,
    ttftMs: 875,
    outputPerSecond: 1000 / ((2000 * 4) / 1000),
    firstRecordAt: new Date(base).toISOString(),
  });
});

test('a turn is summed over the requests of its prompts, whatever the time, and of its window', () => {
  const log = new UsageLog(new DatabaseSync(':memory:'));
  const session = '4f0c9d0e-1111-4222-8333-444455556666';
  log.ingest(
    batch(
      request(base, 'main', { 'prompt.id': 'p1' }),
      // A subagent's request arrives with the prompt it ran for, even long after the turn's window.
      request(base + 60000, 'subagent', {
        'prompt.id': 'p1',
        output_tokens: 100,
        query_source: 'agent:builtin:general-purpose',
      }),
      request(base + 1000, 'next', { 'prompt.id': 'p2' }),
      request(base + 2000, 'unnamed'),
    ),
  );
  const turn = (promptIds: string[]) => ({ promptIds, startedAt: base, endedAt: base + 500 });
  assert.equal(log.turnStats(session, turn(['p1'])).requests, 2);
  assert.equal(log.turnStats(session, turn(['p1'])).outputTokens, 300);
  // Only the main loop's requests count towards the requests the turn is waiting for.
  assert.equal(log.turnStats(session, turn(['p1'])).mainRequests, 1);
  assert.equal(log.turnStats(session, turn(['p1', 'p2'])).requests, 3);
  // Without prompts, the window alone: the first request, not the subagent's a minute later.
  assert.equal(log.turnStats(session, turn([])).requests, 1);
  // A request in the window counts once, whether or not its prompt is named too.
  assert.equal(
    log.turnStats(session, { promptIds: ['p1'], startedAt: base, endedAt: base + 1500 }).requests,
    3,
  );
});

test('a question is summed over the prompts of every turn it took, late subagent requests included', () => {
  const log = new UsageLog(new DatabaseSync(':memory:'));
  const session = '4f0c9d0e-1111-4222-8333-444455556666';
  const subagent = { query_source: 'agent:builtin:general-purpose', output_tokens: 100 };
  log.ingest(
    batch(
      // The user's prompt: a main request, then a background subagent's while the first turn is still running.
      request(base, 'a', { 'prompt.id': 'p1' }),
      request(base + 1000, 'b', { 'prompt.id': 'p1', ...subagent }),
      // The subagent hands back, which starts a turn with a prompt of its own.
      request(base + 5000, 'c', { 'prompt.id': 'p2' }),
      // Subagent requests made after that turn ended carry the latest prompt's id, not the first one's.
      request(base + 6000, 'd', { 'prompt.id': 'p2', ...subagent }),
      request(base + 9000, 'e', { 'prompt.id': 'p3' }),
      request(base + 9500, 'f', { 'prompt.id': 'p3', ...subagent }),
      // Subagent requests under a prompt the CLI never told us of still fall in the question's window.
      request(base + 7000, 'h', { 'prompt.id': 'unseen', ...subagent }),
      // Another question's request, and one nobody named, both after the question.
      request(base + 20000, 'g', { 'prompt.id': 'p4' }),
      request(base + 30000, 'i'),
    ),
  );
  const turn = (promptIds: string[]) => ({ promptIds, startedAt: base, endedAt: base + 10000 });
  // The first prompt alone, over the first turn's window, misses the subagent requests made later.
  assert.equal(
    log.turnStats(session, { promptIds: ['p1'], startedAt: base, endedAt: base + 2000 }).requests,
    2,
  );
  const whole = log.turnStats(session, turn(['p1', 'p2', 'p3']));
  assert.equal(whole.requests, 7);
  assert.equal(whole.mainRequests, 3);
  assert.equal(whole.outputTokens, 3 * 200 + 4 * 100);
  // The same prompt named twice is counted once.
  assert.equal(log.turnStats(session, turn(['p1', 'p2', 'p3', 'p3'])).requests, 7);
});

const laptop = '11111111-1111-4111-8111-111111111111',
  desktop = '22222222-2222-4222-8222-222222222222';
const moved = '5a1d0e2f-1111-4222-8333-444455556666',
  gone = '6b2e1f30-1111-4222-8333-444455556666';
const everything = { limit: 100, bucketMinutes: 60, offsetMinutes: 0 };

test('a request counts for the computer its session was on when it was made', () => {
  const log = new UsageLog(new DatabaseSync(':memory:'));
  let home = laptop;
  log.attribute((sessionId) => (sessionId === moved ? home : null));
  log.ingest(
    batch(
      request(base, 'a', { 'session.id': moved }),
      request(base + 1, 'b', { 'session.id': moved, model: 'claude-haiku-4-5', cost_usd: 0.1 }),
    ),
  );
  // The session goes to another computer: what it cost before stays with the first.
  home = desktop;
  log.ingest(
    batch(
      request(base + 2, 'c', { 'session.id': moved, cost_usd: 2 }),
      request(base + 3, 'd', { 'session.id': gone }),
    ),
  );
  const names = (id: string) => (id === laptop ? '笔记本' : null);
  const all = log.query(everything, () => null, names);
  assert.deepEqual(
    all.byDevice.map((item) => [item.deviceId, item.deviceName, item.requests, item.costUsd]),
    [
      [desktop, null, 1, 2],
      [laptop, '笔记本', 2, 0.6],
      [null, null, 1, 0.5],
    ],
  );
  const onLaptop = log.query({ ...everything, deviceId: laptop }, () => null, names);
  assert.equal(onLaptop.totals.requests, 2);
  assert.equal(onLaptop.rows.length, 2);
  assert.deepEqual(
    onLaptop.series.map((item) => item.requests),
    [2],
  );
  // The computers listed do not follow the computer looked at, the models do; and the other way round.
  assert.deepEqual(onLaptop.byDevice, all.byDevice);
  assert.deepEqual(onLaptop.models, ['claude-haiku-4-5', 'claude-opus-5-5']);
  assert.deepEqual(log.query({ ...everything, deviceId: desktop }, () => null).models, [
    'claude-opus-5-5',
  ]);
  assert.deepEqual(
    log
      .query({ ...everything, model: 'claude-haiku-4-5' }, () => null)
      .byDevice.map((item) => [item.deviceId, item.requests]),
    [[laptop, 1]],
  );
});

test('the totals of a period can be those of one computer, its utilization staying the account’s', () => {
  const log = new UsageLog(new DatabaseSync(':memory:'));
  log.attribute((sessionId) => (sessionId === moved ? laptop : desktop));
  log.observe(
    {
      windows: [
        {
          name: 'five_hour',
          utilization: 40,
          resetsAt: new Date(base + 4 * hour).toISOString(),
        },
      ],
    },
    base,
  );
  log.ingest(
    batch(
      request(base + 1, 'a', { 'session.id': moved }),
      request(base + 2, 'b'),
      request(base + 3, 'c'),
    ),
  );
  const [account] = log.summary(base + hour).windows;
  const [mine] = log.summary(base + hour, laptop).windows;
  assert.deepEqual([account.requests, account.costUsd, account.utilization], [3, 1.5, 40]);
  assert.deepEqual([mine.requests, mine.costUsd, mine.utilization], [1, 0.5, 40]);
  assert.equal(mine.resetsAt, account.resetsAt);
});

test('requests recorded before computers were kept take the one their session is on now, once', () => {
  // Opening the log drops what is older than it keeps, which these records of a fixed date would be.
  const forever = 100_000;
  const database = new DatabaseSync(':memory:');
  const old = new UsageLog(database, forever);
  old.ingest(
    batch(
      request(base, 'a', { 'session.id': moved }),
      request(base + 1, 'b', { 'session.id': gone }),
    ),
  );
  const log = new UsageLog(database, forever);
  log.attribute((sessionId) => (sessionId === moved ? laptop : null));
  const devices = () =>
    log.query(everything, () => null).byDevice.map((item) => [item.deviceId, item.requests]);
  assert.deepEqual(devices(), [
    [null, 1],
    [laptop, 1],
  ]);
  // Only once: a later start does not hand the requests of a session to wherever it has gone since.
  new UsageLog(database, forever).attribute(() => desktop);
  assert.deepEqual(devices(), [
    [null, 1],
    [laptop, 1],
  ]);
});
