import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { EventPayload } from '@cc-desk-tunnel/protocol';
import {
  IDLE_COMPACTION,
  IdleCompactions,
  cacheTtl,
  cacheWrites,
  compactionDue,
  readIdleCompaction,
  writeIdleCompaction,
} from '../src/idle-compaction.ts';
import { SessionStore } from '../src/store.ts';

type Metrics = Extract<EventPayload, { type: 'native.metrics' }>;
const MINUTE = 60_000;
function metrics(usedTokens: number, ttl?: '5m' | '1h'): Metrics {
  return {
    type: 'native.metrics',
    context: {
      model: 'claude-opus-5-5',
      usedTokens,
      windowTokens: 1_000_000,
      percentage: usedTokens / 10_000,
      measuredAt: new Date(0).toISOString(),
      categories: [],
    },
    usage: null,
    ...(ttl ? { cacheTtl: ttl } : {}),
  };
}
function directory(t: { after: (fn: () => void) => void }) {
  const path = mkdtempSync(join(tmpdir(), 'idle-compaction-'));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

test('a turn says how long its cache lasts by what its requests wrote', () => {
  assert.equal(
    cacheTtl({ cache_creation: { ephemeral_1h_input_tokens: 900, ephemeral_5m_input_tokens: 40 } }),
    '1h',
  );
  assert.equal(
    cacheTtl({ cache_creation: { ephemeral_1h_input_tokens: 0, ephemeral_5m_input_tokens: 40 } }),
    '5m',
  );
  // Read from the cache only, or no breakdown: not known.
  assert.equal(cacheTtl({ cache_creation: { ephemeral_1h_input_tokens: 0 } }), undefined);
  assert.equal(cacheTtl({ cache_creation: null }), undefined);
  assert.equal(cacheTtl(undefined), undefined);
});

test('an idle session is due afterMinutes after its turn, only with a one-hour cache and a large context', () => {
  const on = { ...IDLE_COMPACTION, enabled: true };
  assert.equal(compactionDue(on, 1000, metrics(150_000, '1h')), 1000 + 50 * MINUTE);
  assert.equal(compactionDue(IDLE_COMPACTION, 1000, metrics(150_000, '1h')), null, 'off');
  assert.equal(compactionDue(on, 1000, metrics(150_000, '5m')), null, 'five-minute cache');
  assert.equal(compactionDue(on, 1000, metrics(150_000)), null, 'cache not known');
  assert.equal(compactionDue(on, 1000, metrics(99_999, '1h')), null, 'small context');
  assert.equal(compactionDue({ ...on, afterMinutes: 30 }, 0, metrics(100_000, '1h')), 30 * MINUTE);
});

test('the setting is kept with the sessions; a file that cannot be read is the defaults', (t) => {
  const path = directory(t);
  assert.deepEqual(readIdleCompaction(path), IDLE_COMPACTION);
  assert.deepEqual(writeIdleCompaction(path, { enabled: true, afterMinutes: 45 }), {
    ...IDLE_COMPACTION,
    enabled: true,
    afterMinutes: 45,
  });
  assert.equal(readIdleCompaction(path).afterMinutes, 45);
  // The cache lapses at an hour: a compaction after it would read the whole context anew.
  assert.throws(() => writeIdleCompaction(path, { afterMinutes: 60 }));
  assert.equal(readIdleCompaction(path).afterMinutes, 45);
  writeFileSync(join(path, 'idle-compaction.json'), '{');
  assert.deepEqual(readIdleCompaction(path), IDLE_COMPACTION);
});

test('a session is compacted once when due, not after a message, and not once its cache is about to lapse', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  const path = directory(t);
  const fired: string[] = [];
  const compactions = new IdleCompactions(path, (sessionId) => void fired.push(sessionId));
  compactions.update({ enabled: true });
  compactions.arm('a', 0, metrics(150_000, '1h'), 0);
  compactions.arm('b', 0, metrics(150_000, '1h'), 0);
  compactions.arm('small', 0, metrics(10_000, '1h'), 0);
  assert.equal(compactions.armed('small'), false);
  compactions.cancel('b');
  t.mock.timers.tick(50 * MINUTE - 1);
  assert.deepEqual(fired, []);
  t.mock.timers.tick(1);
  assert.deepEqual(fired, ['a']);
  assert.equal(compactions.armed('a'), false);
  // As after a restart: past its time but with the cache still there, at once; within a minute of the hour, not at all.
  compactions.arm('due', 0, metrics(150_000, '1h'), 57 * MINUTE);
  t.mock.timers.tick(0);
  assert.deepEqual(fired, ['a', 'due']);
  compactions.arm('late', 0, metrics(150_000, '1h'), 59 * MINUTE);
  assert.equal(compactions.armed('late'), false);
  // Turning it off clears what was set.
  compactions.arm('c', 50 * MINUTE, metrics(150_000, '1h'), 50 * MINUTE);
  compactions.update({ enabled: false });
  t.mock.timers.tick(60 * MINUTE);
  assert.deepEqual(fired, ['a', 'due']);
});

test('the store finds the last turn that wrote a cache, and when it ended', (t) => {
  const path = mkdtempSync(join(tmpdir(), 'idle-compaction-'));
  const store = new SessionStore(path);
  t.after(() => {
    store.database.close();
    rmSync(path, { recursive: true, force: true });
  });
  const session = store.create(randomUUID(), '会话', 'D:\\工作', {
    id: randomUUID(),
    name: '电脑',
  });
  assert.equal(store.lastCachedTurn(session.id), null);
  const turn = store.append(session.id, 'run', metrics(150_000, '1h'));
  // A status read after it says nothing of the cache.
  store.append(session.id, 'read', metrics(160_000));
  const found = store.lastCachedTurn(session.id);
  assert.equal(found?.metrics.context?.usedTokens, 150_000);
  assert.equal(found?.endedAt, Date.parse(turn.createdAt));
  // A compaction after it, as a terminal's CLI makes of an idle session by itself, leaves nothing to compact.
  store.append(session.id, 'terminal', {
    type: 'native.compact',
    trigger: 'auto',
    previousTokens: 150_000,
  });
  assert.equal(store.lastCachedTurn(session.id), null);
  store.append(session.id, 'run', metrics(20_000, '1h'));
  assert.equal(store.lastCachedTurn(session.id)?.metrics.context?.usedTokens, 20_000);
});

test("a result that does not break its cache writes down is read by the session's totals", () => {
  const written = cacheWrites();
  const usage = (hour: number, minutes: number) => ({
    'claude-opus-5-5': {
      cacheCreationEphemeral1hInputTokens: hour,
      cacheCreationEphemeral5mInputTokens: minutes,
    },
  });
  assert.equal(written(usage(1000, 0)), '1h');
  assert.equal(written(usage(1000, 0)), undefined, 'nothing written this turn');
  assert.equal(written(usage(1000, 300)), '5m');
  assert.equal(written(usage(4000, 600)), '1h');
  assert.equal(written(undefined), undefined, 'a CLI that does not count them');
});

// A terminal's CLI compacts by itself at nine tenths of the hour; what it left is compacted at 56 minutes, as the
// setting's own time would come before the CLI's. Until the terminal's prompt is free, every half minute, up to the
// minute before the cache lapses; a session cancelled while it was being tried is not tried again.
test('a session a terminal holds is compacted after its CLI would have, and tried again until its prompt is free', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  const settle = async () => {
    for (let i = 0; i < 3; i++) await Promise.resolve();
  };
  const path = directory(t);
  const tried: string[] = [];
  let ready = false;
  const compactions = new IdleCompactions(path, async (sessionId) => {
    tried.push(sessionId);
    return sessionId === 'free' ? undefined : ready;
  });
  compactions.update({ enabled: true });
  compactions.arm('held', 0, metrics(150_000, '1h'), 0, true);
  compactions.arm('free', 0, metrics(150_000, '1h'), 0);
  t.mock.timers.tick(50 * MINUTE);
  await settle();
  assert.deepEqual(tried, ['free']);
  t.mock.timers.tick(6 * MINUTE - 1);
  await settle();
  assert.deepEqual(tried, ['free']);
  t.mock.timers.tick(1);
  await settle();
  assert.deepEqual(tried, ['free', 'held']);
  t.mock.timers.tick(30_000);
  await settle();
  assert.deepEqual(tried, ['free', 'held', 'held']);
  ready = true;
  t.mock.timers.tick(30_000);
  await settle();
  assert.deepEqual(tried, ['free', 'held', 'held', 'held']);
  assert.equal(compactions.armed('held'), false);
  // Never free: at 57 minutes, then every half minute while another try still comes before 59.
  ready = false;
  const start = Date.now();
  compactions.arm('busy', start - 57 * MINUTE, metrics(150_000, '1h'), start, true);
  for (let i = 0; i < 8; i++) {
    t.mock.timers.tick(i ? 30_000 : 0);
    await settle();
  }
  assert.equal(tried.filter((id) => id === 'busy').length, 4);
  assert.equal(compactions.armed('busy'), false);
  // Cancelled, as by a message, while it was being tried.
  let release!: (done: boolean) => void;
  const slow = new IdleCompactions(
    path,
    () => new Promise<boolean>((resolve) => (release = resolve)),
  );
  slow.arm('held', Date.now(), metrics(150_000, '1h'), Date.now(), true);
  t.mock.timers.tick(56 * MINUTE);
  assert.equal(slow.armed('held'), true);
  slow.cancel('held');
  release(false);
  await settle();
  t.mock.timers.tick(MINUTE);
  await settle();
  assert.equal(slow.armed('held'), false);
});

test('an existing cache keeps its age through terminal open, settings update and close', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  const fired: string[] = [];
  const timers = new IdleCompactions(directory(t), (id) => {
    fired.push(id);
  });
  timers.update({ enabled: true });
  const turn = metrics(150_000, '1h');
  for (const id of ['held', 'closed']) timers.arm(id, 0, turn);
  t.mock.timers.tick(45 * MINUTE);
  for (const id of ['held', 'closed']) timers.arm(id, 0, turn, Date.now(), true);
  t.mock.timers.tick(6 * MINUTE);
  assert.deepEqual(fired, []);
  timers.update({ afterMinutes: 51 });
  timers.arm('held', 0, turn, Date.now(), true);
  timers.arm('closed', 0, turn, Date.now(), false);
  t.mock.timers.tick(2 * MINUTE);
  assert.deepEqual(fired, ['closed']);
  t.mock.timers.tick(3 * MINUTE);
  assert.deepEqual(fired, ['closed', 'held']);
});

test('a prompt check that finishes after a timer was replaced, disabled or expired cannot submit', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 0 });
  const checks: (() => boolean)[] = [];
  const timers = new IdleCompactions(directory(t), (_id, stillDue) => {
    checks.push(stillDue);
    return Promise.resolve();
  });
  timers.update({ enabled: true });
  const arm = () => timers.arm('held', 0, metrics(150_000, '1h'), Date.now(), true);
  arm();
  t.mock.timers.tick(56 * MINUTE);
  assert.equal(checks[0](), true);
  arm();
  assert.equal(checks[0](), false);
  t.mock.timers.tick(0);
  timers.update({ enabled: false });
  assert.equal(checks[1](), false);
  timers.update({ enabled: true });
  arm();
  t.mock.timers.tick(0);
  assert.equal(checks[2](), true);
  t.mock.timers.tick(3 * MINUTE);
  assert.equal(checks[2](), false);
  timers.clear();
});
