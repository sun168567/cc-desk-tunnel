import { createServer } from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import type { ServerMessage } from '@cc-desk-tunnel/protocol';
import type { QuotaReading } from './native-controls.ts';

type Summary = Omit<Extract<ServerMessage, { type: 'usage.summary' }>, 'type' | 'requestId'>;
type Page = Omit<Extract<ServerMessage, { type: 'usage.page' }>, 'type' | 'requestId'>;
type RateLimits = {
  windows: { name: string; utilization: number | null; resetsAt: string | null }[];
  measuredAt?: string | null;
};
export type UsageQuery = {
  from?: string;
  to?: string;
  model?: string;
  deviceId?: string;
  beforeId?: number;
  offset?: number;
  limit: number;
  bucketMinutes: number;
  offsetMinutes: number;
};

const windowLength: Record<string, number> = { five_hour: 5 * 3600_000 };
const lengthOf = (name: string) =>
  windowLength[name] ?? (name.startsWith('seven_day') ? 7 * 24 * 3600_000 : undefined);
// Two readings taken at the same moment can differ by a point, and the later one may be the lower; a reset
// takes away far more than that.
const resetDrop = 5;
// How long the utilization has to stay down for a reset to be believed that no reset time tells of.
const resetHolds = 10 * 60_000;
// The same reset time is not given to the second each time.
const sameReset = (a: number, b: number) => Math.abs(a - b) <= 5 * 60_000;

// A fall of the utilization while the reset time stayed: the reset time, how much was used before and when that was
// last read, and when it was first read as fallen.
type Fall = { resetsAt: number; utilization: number; after: number; at: number };
// A quota period as its readings tell it, the last of them at `observedAt`. `fall` waits to be believed; `early` is
// one that was, the start of the period as long as the reset time stays.
type Period = {
  name: string;
  startedAt: number;
  resetsAt: number | null;
  utilization: number | null;
  observedAt: number;
  fall: Fall | null;
  early: Fall | null;
};

// Where the reset time puts the start of a period last read at `at`: its length before, or at the early reset within.
// None for a window whose length is not known.
function startOf(name: string, resetsAt: number, early: Fall | null, at: number) {
  const length = lengthOf(name);
  if (!length) return undefined;
  const start = resetsAt - length;
  return Math.min(
    at,
    early && sameReset(early.resetsAt, resetsAt) ? Math.max(start, early.after) : start,
  );
}

// The period after one more reading. The reset time gives its start, anew with each reading, so that one out of line
// is put right by the next. The exception is a reset granted early (a reset card), which clears the utilization while
// the reset time stays: a fall that the readings after it hold for `resetHolds` is one, dated from the last reading
// before it, while a source that lags or errs is soon contradicted.
function follow(
  previous: Period | undefined,
  { name, utilization, ...window }: RateLimits['windows'][number],
  at: number,
): Period | undefined {
  const resetsAt = (window.resetsAt && Date.parse(window.resetsAt)) || null;
  // A long turn repeats its last reading with every context refresh, by then possibly older than another session's;
  // only a newer reading says anything, and only of a period not over by then.
  if ((previous && at <= previous.observedAt) || (resetsAt && resetsAt <= at)) return previous;
  let { fall, early } = previous ?? { fall: null, early: null };
  const stays = resetsAt && previous?.resetsAt ? sameReset(resetsAt, previous.resetsAt) : undefined;
  const fell =
    utilization !== null &&
    previous?.utilization != null &&
    previous.utilization - utilization >= resetDrop;
  if (fall && resetsAt && utilization !== null && sameReset(fall.resetsAt, resetsAt)) {
    if (fall.utilization - utilization < resetDrop) fall = null;
    else if (at - fall.at >= resetHolds) [early, fall] = [fall, null];
  } else if (stays && fell)
    fall = {
      resetsAt: resetsAt!,
      utilization: previous!.utilization!,
      after: previous!.observedAt,
      at,
    };
  // Without a reset time, or for a window of unknown length, the period goes on until a reading shows it reset.
  const goesOn = previous && !fell && stays !== false ? previous.startedAt : at;
  return {
    name,
    startedAt: (resetsAt && startOf(name, resetsAt, early, at)) ?? goesOn,
    // An expired window is reported without a reset time until its next period begins; the last one known stays.
    resetsAt: resetsAt ?? previous?.resetsAt ?? null,
    utilization,
    observedAt: at,
    fall,
    early,
  };
}

const totals = `COUNT(*) AS requests, COALESCE(SUM(input_tokens), 0) AS inputTokens, COALESCE(SUM(output_tokens), 0) AS outputTokens,
  COALESCE(SUM(cache_read_tokens), 0) AS cacheReadTokens, COALESCE(SUM(cache_creation_tokens), 0) AS cacheCreationTokens,
  COALESCE(SUM(cost_usd), 0) AS costUsd`;

// Averages over the requests that report a first-token time; the speed counts only the time spent streaming.
const streaming = `AVG(ttft_ms) AS ttftMs,
  SUM(CASE WHEN ttft_ms IS NOT NULL AND duration_ms > ttft_ms THEN output_tokens END) AS streamedTokens,
  SUM(CASE WHEN ttft_ms IS NOT NULL AND duration_ms > ttft_ms THEN duration_ms - ttft_ms END) AS streamedMs`;
const perSecond = (tokens: number | null, ms: number | null) =>
  tokens && ms ? tokens / (ms / 1000) : null;

// The official CLI reports every model request through its own OpenTelemetry log export; the Linux service is the
// collector. Costs are the CLI's API-price estimate for each request, not a subscription bill.
export function telemetryEnvironment(endpoint: string): Record<string, string> {
  return {
    CLAUDE_CODE_ENABLE_TELEMETRY: '1',
    OTEL_LOGS_EXPORTER: 'otlp',
    OTEL_EXPORTER_OTLP_LOGS_PROTOCOL: 'http/json',
    OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: endpoint,
    OTEL_LOGS_EXPORT_INTERVAL: '2000',
  };
}

export class UsageLog {
  database: DatabaseSync;
  retentionDays: number;
  maxRows: number;
  private deviceOf: (sessionId: string) => string | null = () => null;
  constructor(database: DatabaseSync, retentionDays = 35, maxRows = 200_000) {
    this.database = database;
    this.retentionDays = retentionDays;
    this.maxRows = maxRows;
    database.exec(`
      CREATE TABLE IF NOT EXISTS api_requests (
        id INTEGER PRIMARY KEY, at INTEGER NOT NULL, session_id TEXT, model TEXT NOT NULL,
        input_tokens INTEGER NOT NULL, output_tokens INTEGER NOT NULL,
        cache_read_tokens INTEGER NOT NULL, cache_creation_tokens INTEGER NOT NULL,
        cost_usd REAL NOT NULL, duration_ms INTEGER NOT NULL, ttft_ms INTEGER, source TEXT, request_id TEXT UNIQUE
      );
      CREATE INDEX IF NOT EXISTS api_requests_at ON api_requests(at);
      CREATE TABLE IF NOT EXISTS usage_windows (
        name TEXT PRIMARY KEY, started_at INTEGER NOT NULL, resets_at INTEGER, utilization REAL, observed_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS usage_falls (
        name TEXT NOT NULL, held INTEGER NOT NULL, resets_at INTEGER NOT NULL, utilization REAL NOT NULL,
        after INTEGER NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (name, held)
      );
      CREATE TABLE IF NOT EXISTS quota_readings (
        id INTEGER PRIMARY KEY, at INTEGER NOT NULL, source TEXT NOT NULL, windows TEXT, error TEXT
      );
      CREATE INDEX IF NOT EXISTS quota_readings_at ON quota_readings(at);
      CREATE INDEX IF NOT EXISTS quota_readings_source ON quota_readings(source);
      CREATE TABLE IF NOT EXISTS migrations (name TEXT PRIMARY KEY);
    `);
    // The prompt a request belongs to, which is how one turn's requests, subagents included, are told apart.
    const columns = database.prepare('PRAGMA table_info(api_requests)').all() as { name: string }[];
    if (!columns.some((column) => column.name === 'prompt_id'))
      database.exec('ALTER TABLE api_requests ADD COLUMN prompt_id TEXT');
    database.exec('CREATE INDEX IF NOT EXISTS api_requests_prompt ON api_requests(prompt_id)');
    database.exec('CREATE INDEX IF NOT EXISTS api_requests_session ON api_requests(session_id)');
    // The computer the request's session was on when it was made: a session moved to another computer later
    // leaves what it had cost with the first.
    if (!columns.some((column) => column.name === 'device_id'))
      database.exec('ALTER TABLE api_requests ADD COLUMN device_id TEXT');
    database.exec('CREATE INDEX IF NOT EXISTS api_requests_device ON api_requests(device_id, at)');
    this.restoreStarts();
    this.prune();
  }
  // Versions before kept the start of a period from one reading to the next, so that a reading out of line for a
  // moment, a point lower or with another reset time, cut the period short for good. The start goes back to what the
  // reset time implies; the request records were never touched. A reset card's start left the same mark as such a cut:
  // it is kept where the quota readings once stored with the sessions show it, and is lost to the reset time otherwise.
  private restoreStarts(now = Date.now()) {
    const names = ['usage-window-start', 'usage-window-reset-time'];
    const done = this.database.prepare('SELECT 1 FROM migrations WHERE name = ?');
    if (names.every((name) => done.get(name))) return;
    const cut = this.periods().filter((period) => {
      const length = lengthOf(period.name);
      return (
        length &&
        period.resetsAt &&
        period.resetsAt > now &&
        period.startedAt > period.resetsAt - length
      );
    });
    this.database.exec('BEGIN');
    try {
      // The old readings are gone through once, and only when some period needs it.
      const readings = cut.length ? this.sessionReadings(now) : [];
      for (const period of cut) {
        const seen = readings.reduce<Period | undefined>((seen, { at, windows }) => {
          const window = windows.find((item) => item.name === period.name);
          return window ? follow(seen, window, at) : seen;
        }, undefined);
        const early = seen?.early ?? null;
        const startedAt = startOf(period.name, period.resetsAt!, early, period.startedAt)!;
        this.savePeriod({ ...period, early, startedAt });
      }
      const mark = this.database.prepare('INSERT OR IGNORE INTO migrations VALUES (?)');
      for (const name of names) mark.run(name);
      this.database.exec('COMMIT');
    } catch (error) {
      this.database.exec('ROLLBACK');
      throw error;
    }
  }
  // The quota readings versions before kept with the sessions, oldest first.
  private sessionReadings(now: number) {
    if (
      !this.database
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'events'")
        .get()
    )
      return [];
    // The text test spares parsing every event of every session; few of them are quota readings.
    return (
      this.database
        .prepare(
          `SELECT COALESCE(json_extract(data, '$.payload.rateLimits.measuredAt'), json_extract(data, '$.createdAt')) AS at,
            json_extract(data, '$.payload.rateLimits.windows') AS windows
          FROM events
          WHERE instr(data, '"native.metrics"') > 0 AND json_extract(data, '$.payload.type') = 'native.metrics'
            AND json_extract(data, '$.payload.rateLimits.available') = 1`,
        )
        .all() as { at: string; windows: string }[]
    )
      .map((row) => ({
        at: Date.parse(row.at),
        windows: (JSON.parse(row.windows) ?? []) as RateLimits['windows'],
      }))
      .filter((reading) => reading.at <= now)
      .sort((a, b) => a.at - b.at);
  }
  // Tells which computer a session is on, for the requests that arrive from now on. The requests recorded before
  // computers were kept take, once, the computer their session is on now; those of deleted sessions stay without.
  attribute(deviceOf: (sessionId: string) => string | null) {
    this.deviceOf = deviceOf;
    if (this.database.prepare("SELECT 1 FROM migrations WHERE name = 'usage-device'").get()) return;
    this.database.exec('BEGIN');
    try {
      const assign = this.database.prepare(
        'UPDATE api_requests SET device_id = ? WHERE session_id = ? AND device_id IS NULL',
      );
      for (const row of this.database
        .prepare(
          'SELECT DISTINCT session_id FROM api_requests WHERE device_id IS NULL AND session_id IS NOT NULL',
        )
        .all() as { session_id: string }[]) {
        const device = deviceOf(row.session_id);
        if (device) assign.run(device, row.session_id);
      }
      this.database.prepare("INSERT INTO migrations VALUES ('usage-device')").run();
      this.database.exec('COMMIT');
    } catch (error) {
      this.database.exec('ROLLBACK');
      throw error;
    }
  }
  // Accepts one OTLP/HTTP JSON log export and keeps only the model request records.
  ingest(body: unknown) {
    const insert = this.database.prepare(`INSERT OR IGNORE INTO api_requests
      (at, session_id, model, input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens, cost_usd, duration_ms, ttft_ms, source, request_id, prompt_id, device_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    let stored = 0;
    for (const resource of asArray((body as { resourceLogs?: unknown })?.resourceLogs))
      for (const scope of asArray(resource?.scopeLogs))
        for (const record of asArray(scope?.logRecords)) {
          const fields = new Map<string, string | number>();
          for (const attribute of asArray(record?.attributes)) {
            const value =
              attribute?.value?.stringValue ??
              attribute?.value?.intValue ??
              attribute?.value?.doubleValue;
            if (typeof attribute?.key === 'string' && value !== undefined)
              fields.set(attribute.key, value);
          }
          if (fields.get('event.name') !== 'api_request') continue;
          const number = (name: string) => {
            const value = Number(fields.get(name));
            return Number.isFinite(value) && value >= 0 ? value : 0;
          };
          const text = (name: string) => {
            const value = fields.get(name);
            return typeof value === 'string' && value ? value.slice(0, 200) : null;
          };
          const at =
            Date.parse(String(fields.get('event.timestamp'))) ||
            Math.floor(Number(record.timeUnixNano) / 1e6) ||
            Date.now();
          const session = text('session.id');
          stored += Number(
            insert.run(
              at,
              session,
              text('model') ?? 'unknown',
              number('input_tokens'),
              number('output_tokens'),
              number('cache_read_tokens'),
              number('cache_creation_tokens'),
              number('cost_usd'),
              number('duration_ms'),
              fields.has('ttft_ms') ? number('ttft_ms') : null,
              text('query_source'),
              text('request_id'),
              text('prompt.id'),
              session && this.deviceOf(session),
            ).changes,
          );
        }
    return stored;
  }
  // Keeps a reading of the quota as its source gave it, for a figure or a period to be traced back later: nothing of
  // whose account it is. One that says what its source said last is not kept again; `/usage` gives the same reset time
  // a fraction of a second apart.
  keep({ source, windows, measuredAt, error }: QuotaReading) {
    const said = (windows: RateLimits['windows']) =>
      JSON.stringify(
        windows.map(({ name, utilization, resetsAt }) => [
          name,
          utilization,
          resetsAt && Math.round(Date.parse(resetsAt) / 60_000),
        ]),
      );
    const last = this.database
      .prepare(
        'SELECT windows, error FROM quota_readings WHERE source = ? ORDER BY id DESC LIMIT 1',
      )
      .get(source) as { windows: string | null; error: string | null } | undefined;
    if (
      last &&
      last.error === (error ?? null) &&
      said(JSON.parse(last.windows ?? '[]')) === said(windows)
    )
      return;
    this.database
      .prepare('INSERT INTO quota_readings (at, source, windows, error) VALUES (?, ?, ?, ?)')
      .run(Date.parse(measuredAt), source, error ? null : JSON.stringify(windows), error ?? null);
  }
  // Statistics follow the official quota periods, window by window (see `follow`).
  observe(rateLimits: RateLimits, now = Date.now()) {
    const measuredAt = (rateLimits.measuredAt && Date.parse(rateLimits.measuredAt)) || now;
    const periods = new Map(this.periods().map((period) => [period.name, period]));
    for (const window of rateLimits.windows) {
      const previous = periods.get(window.name);
      const period = follow(previous, window, measuredAt);
      if (period && period !== previous) this.savePeriod(period, previous);
    }
  }
  private periods(): Period[] {
    const falls = this.database
      .prepare('SELECT name, held, resets_at AS resetsAt, utilization, after, at FROM usage_falls')
      .all() as (Fall & { name: string; held: number })[];
    const fallOf = (name: string, held: number) =>
      falls.find((fall) => fall.name === name && fall.held === held) ?? null;
    return (
      this.database
        .prepare(
          `SELECT name, started_at AS startedAt, resets_at AS resetsAt, utilization, observed_at AS observedAt
          FROM usage_windows ORDER BY rowid`,
        )
        .all() as Omit<Period, 'fall' | 'early'>[]
    ).map((row) => ({ ...row, fall: fallOf(row.name, 0), early: fallOf(row.name, 1) }));
  }
  private savePeriod(period: Period, previous?: Period) {
    const { name, startedAt, resetsAt, utilization, observedAt } = period;
    this.database
      .prepare(
        `INSERT INTO usage_windows (name, started_at, resets_at, utilization, observed_at) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(name) DO UPDATE SET started_at = excluded.started_at, resets_at = excluded.resets_at,
          utilization = excluded.utilization, observed_at = excluded.observed_at`,
      )
      .run(name, startedAt, resetsAt, utilization, observedAt);
    for (const [held, fall, before] of [
      [0, period.fall, previous?.fall],
      [1, period.early, previous?.early],
    ] as const) {
      if (fall === before) continue;
      if (!fall)
        this.database
          .prepare('DELETE FROM usage_falls WHERE name = ? AND held = ?')
          .run(name, held);
      else
        this.database
          .prepare('INSERT OR REPLACE INTO usage_falls VALUES (?, ?, ?, ?, ?, ?)')
          .run(name, held, fall.resetsAt, fall.utilization, fall.after, fall.at);
    }
  }
  // The periods are the account's, and so is how much of each is used; the totals are those of one computer
  // when one is named.
  summary(now = Date.now(), deviceId?: string): Summary {
    const first = this.database.prepare('SELECT MIN(at) AS at FROM api_requests').get() as {
      at: number | null;
    };
    return {
      retentionDays: this.retentionDays,
      firstRecordAt: first.at ? new Date(first.at).toISOString() : null,
      windows: this.periods().map(({ name, resetsAt, utilization, ...period }) => {
        // Past the reset time nothing has been reported yet for the next period; only later requests can belong to it.
        const expired = resetsAt !== null && resetsAt <= now;
        const startedAt = expired ? resetsAt : period.startedAt;
        return {
          name,
          startedAt: new Date(startedAt).toISOString(),
          resetsAt: resetsAt && !expired ? new Date(resetsAt).toISOString() : null,
          utilization: expired ? null : utilization,
          ...(this.database
            .prepare(
              `SELECT ${totals} FROM api_requests WHERE at >= ?${deviceId ? ' AND device_id = ?' : ''}`,
            )
            .get(startedAt, ...(deviceId ? [deviceId] : [])) as Omit<
            Summary['windows'][number],
            'name' | 'startedAt' | 'resetsAt' | 'utilization'
          >),
        };
      }),
    };
  }
  query(
    query: UsageQuery,
    title: (sessionId: string) => string | null,
    deviceName: (deviceId: string) => string | null = () => null,
  ): Page {
    const conditions = ['at >= ?', 'at < ?'];
    const range: (string | number)[] = [
      query.from ? Date.parse(query.from) : 0,
      query.to ? Date.parse(query.to) : Number.MAX_SAFE_INTEGER,
    ];
    const ofModel = query.model ? ['model = ?'] : [],
      ofDevice = query.deviceId ? ['device_id = ?'] : [];
    const model = query.model ? [query.model] : [],
      device = query.deviceId ? [query.deviceId] : [];
    const filtered = [...conditions, ...ofModel, ...ofDevice].join(' AND ');
    const values = [...range, ...model, ...device];
    const rows = this.database
      .prepare(
        `SELECT id, at, session_id, model, input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens,
        cost_usd, duration_ms, ttft_ms, source FROM api_requests
      WHERE ${filtered}${query.beforeId ? ' AND id < ?' : ''} ORDER BY id DESC LIMIT ? OFFSET ?`,
      )
      .all(
        ...values,
        ...(query.beforeId ? [query.beforeId] : []),
        query.limit + 1,
        query.offset ?? 0,
      ) as Record<string, number | string | null>[];
    const total = this.database
      .prepare(
        `SELECT ${totals}, COALESCE(SUM(duration_ms), 0) AS durationMs, ${streaming}
      FROM api_requests WHERE ${filtered}`,
      )
      .get(...values) as Record<string, number | null>;
    const bucket = query.bucketMinutes * 60_000,
      offset = query.offsetMinutes * 60_000;
    const series = this.database
      .prepare(
        `SELECT CAST((at + ?) / ? AS INTEGER) AS bucket, COUNT(*) AS requests, SUM(cost_usd) AS costUsd,
        SUM(input_tokens + output_tokens + cache_read_tokens + cache_creation_tokens) AS tokens,
        SUM(input_tokens) AS inputTokens, SUM(output_tokens) AS outputTokens,
        SUM(cache_read_tokens) AS cacheReadTokens, SUM(cache_creation_tokens) AS cacheCreationTokens
      FROM api_requests WHERE ${filtered} GROUP BY bucket ORDER BY bucket`,
      )
      .all(offset, bucket, ...values) as ({
      bucket: number;
      tokens: number;
    } & Page['series'][number])[];
    // Like the model list, the breakdown covers every model of the range, whichever one is being looked at; and
    // likewise every computer, whichever one is. Each follows the other's filter.
    const byModel = this.database
      .prepare(
        `SELECT model, ${totals} FROM api_requests WHERE ${[...conditions, ...ofDevice].join(' AND ')}
        GROUP BY model ORDER BY costUsd DESC, requests DESC, model`,
      )
      .all(...range, ...device) as Page['byModel'];
    const byDevice = this.database
      .prepare(
        `SELECT device_id AS deviceId, ${totals} FROM api_requests WHERE ${[...conditions, ...ofModel].join(' AND ')}
        GROUP BY device_id ORDER BY costUsd DESC, requests DESC, device_id`,
      )
      .all(...range, ...model) as Omit<Page['byDevice'][number], 'deviceName'>[];
    const { streamedTokens, streamedMs, ...sums } = total;
    return {
      rows: rows.slice(0, query.limit).map((row) => ({
        id: row.id as number,
        at: new Date(row.at as number).toISOString(),
        sessionId: row.session_id as string | null,
        sessionTitle: row.session_id ? title(row.session_id as string) : null,
        model: row.model as string,
        inputTokens: row.input_tokens as number,
        outputTokens: row.output_tokens as number,
        cacheReadTokens: row.cache_read_tokens as number,
        cacheCreationTokens: row.cache_creation_tokens as number,
        costUsd: row.cost_usd as number,
        durationMs: row.duration_ms as number,
        ttftMs: row.ttft_ms as number | null,
        source: row.source as string | null,
      })),
      hasMore: rows.length > query.limit,
      totals: {
        ...(sums as Page['totals']),
        outputPerSecond: perSecond(streamedTokens, streamedMs),
      },
      // The model list ignores the model filter so the filter can be changed from any selection.
      models: byModel.map((row) => row.model).sort(),
      byModel,
      byDevice: byDevice.map((row) => ({
        ...row,
        deviceName: row.deviceId ? deviceName(row.deviceId) : null,
      })),
      series: series.map(({ bucket: index, ...item }) => ({
        ...item,
        at: new Date(index * bucket - offset).toISOString(),
      })),
    };
  }
  // One question's model requests, summed with the figures the call log shows: the requests of its prompts, which
  // include a subagent's long after the turn, and those inside its time window, which include the ones made under a
  // prompt the CLI never told us of.
  turnStats(sessionId: string, turn: { promptIds: string[]; startedAt: number; endedAt: number }) {
    const { streamedTokens, streamedMs, costUsd, ...sums } = this.database
      .prepare(
        `SELECT ${totals}, COALESCE(SUM(duration_ms), 0) AS modelMs, COALESCE(SUM(source = 'sdk'), 0) AS mainRequests, ${streaming}
      FROM api_requests WHERE session_id = ? AND (at >= ? AND at <= ?${
        turn.promptIds.length > 0
          ? ` OR prompt_id IN (${turn.promptIds.map(() => '?').join(',')})`
          : ''
      })`,
      )
      .get(sessionId, turn.startedAt, turn.endedAt, ...turn.promptIds) as Record<
      string,
      number | null
    > & {
      requests: number;
      inputTokens: number;
      outputTokens: number;
      cacheReadTokens: number;
      cacheCreationTokens: number;
      modelMs: number;
      mainRequests: number;
      ttftMs: number | null;
    };
    return { ...sums, outputPerSecond: perSecond(streamedTokens, streamedMs) };
  }
  // A whole session's requests, subagents included, summed the way turnStats sums a turn. Turns are the distinct
  // prompts; a request without one belongs to no turn.
  sessionStats(sessionId: string) {
    const { streamedTokens, streamedMs, ...sums } = this.database
      .prepare(
        `SELECT ${totals}, COUNT(DISTINCT prompt_id) AS turns, COALESCE(SUM(duration_ms), 0) AS modelMs, ${streaming}
      FROM api_requests WHERE session_id = ?`,
      )
      .get(sessionId) as {
      turns: number;
      requests: number;
      inputTokens: number;
      outputTokens: number;
      cacheReadTokens: number;
      cacheCreationTokens: number;
      modelMs: number;
      ttftMs: number | null;
      streamedTokens: number | null;
      streamedMs: number | null;
      costUsd: number;
    };
    const first = this.database.prepare('SELECT MIN(at) AS at FROM api_requests').get() as {
      at: number | null;
    };
    return {
      ...sums,
      outputPerSecond: perSecond(streamedTokens, streamedMs),
      firstRecordAt: first.at ? new Date(first.at).toISOString() : null,
    };
  }
  prune(now = Date.now()) {
    for (const table of ['api_requests', 'quota_readings']) {
      this.database
        .prepare(`DELETE FROM ${table} WHERE at < ?`)
        .run(now - this.retentionDays * 24 * 3600_000);
      this.database
        .prepare(
          `DELETE FROM ${table} WHERE id <= (SELECT id FROM ${table} ORDER BY id DESC LIMIT 1 OFFSET ?)`,
        )
        .run(this.maxRows);
    }
  }
}
function asArray(value: unknown): any[] {
  return Array.isArray(value) ? value : [];
}

// Loopback only: the CLI processes on this host are the only senders.
export function createUsageReceiver(log: UsageLog) {
  const server = createServer((request, response) => {
    if (request.method !== 'POST' || request.url !== '/v1/logs') {
      response.writeHead(404).end();
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    request.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > 8 * 1024 * 1024) request.destroy();
      else chunks.push(chunk);
    });
    request.on('end', () => {
      try {
        log.ingest(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        response.writeHead(200, { 'Content-Type': 'application/json' }).end('{}');
      } catch {
        response.writeHead(400).end();
      }
    });
  });
  const timer = setInterval(() => log.prune(), 3600_000);
  timer.unref();
  return {
    async listen() {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
          server.off('error', reject);
          resolve();
        });
      });
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('No listening address');
      return `http://127.0.0.1:${address.port}/v1/logs`;
    },
    async close() {
      clearInterval(timer);
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
