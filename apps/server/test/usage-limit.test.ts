import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { WebSocket } from 'ws';
import { PROTOCOL_VERSION, serverMessageSchema } from '@cc-desk-tunnel/protocol';
import type { Device, ServerMessage, Session } from '@cc-desk-tunnel/protocol';
import { createProxyServer } from '../src/server.ts';
import type { ServerOptions } from '../src/server.ts';
import { SessionStore } from '../src/store.ts';
import { LIMIT_TIMES, UsageLimits } from '../src/usage-limit.ts';
import { take, until } from './fixtures/wait.ts';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const pc: Device = { id: randomUUID(), name: 'PC' };

// A folder removed after the test, once what was opened in it is closed.
function folder(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'usage-limit-'));
  const open: (() => unknown)[] = [];
  t.after(async () => {
    for (const close of open.reverse()) await close();
    rmSync(directory, { recursive: true, force: true });
  });
  return { directory, closes: (close: () => unknown) => void open.push(close) };
}

// The waits alone, by a clock of their own. `tick` moves it on and lets what was asked for happen.
function clocked(t: TestContext, resume: (sessionId: string) => boolean | Promise<boolean>) {
  const { directory, closes } = folder(t);
  const store = new SessionStore(directory);
  closes(() => store.close());
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.UTC(2026, 11, 24, 9) });
  const dropped: string[] = [];
  const resumed: { sessionId: string; at: number }[] = [];
  let wanted = true;
  const make = () =>
    new UsageLimits(store, {
      wanted: () => wanted,
      resume: (sessionId) => {
        resumed.push({ sessionId, at: Date.now() });
        return resume(sessionId);
      },
      changed: () => {},
      dropped: (sessionId) => void dropped.push(sessionId),
    });
  const limits = make();
  closes(() => limits.close());
  return {
    store,
    limits,
    dropped,
    resumed,
    make,
    session: () => store.create(randomUUID(), 'Test', 'C:\\work', pc).id,
    want: (value: boolean) => (wanted = value),
    shown: (id: string) => store.get(id).session.usageLimit,
    async tick(ms: number) {
      for (let left = ms; left > 0; left -= 1000) {
        t.mock.timers.tick(Math.min(left, 1000));
        for (let turn = 0; turn < 5; turn++) await Promise.resolve();
      }
    },
  };
}

test('a session waits until a little after the reset and is taken up once', async (t) => {
  const f = clocked(t, () => true);
  const id = f.session();
  const resetsAt = Date.now() + HOUR;
  assert.equal(f.limits.refused(id, resetsAt), true);
  assert.deepEqual(f.shown(id), { resetsAt: new Date(resetsAt).toISOString(), continues: true });
  await f.tick(HOUR);
  assert.equal(f.resumed.length, 0);
  await f.tick(LIMIT_TIMES.afterMs);
  assert.deepEqual(f.resumed, [{ sessionId: id, at: resetsAt + LIMIT_TIMES.afterMs }]);
  assert.equal(f.shown(id), undefined);
  assert.deepEqual(f.store.waits(), []);
  assert.deepEqual(f.dropped, []);
  await f.tick(HOUR);
  assert.equal(f.resumed.length, 1);
});

test('no wait begins for a far reset, against the setting, or after three goes in a row', async (t) => {
  const f = clocked(t, () => true);
  const id = f.session();
  assert.equal(f.limits.refused(id, Date.now() + 24 * HOUR + MINUTE), false);
  f.want(false);
  assert.equal(f.limits.refused(id, Date.now() + HOUR), false);
  f.want(true);
  assert.equal(f.shown(id), undefined);
  for (let go = 0; go < 3; go++) {
    assert.equal(f.limits.refused(id, Date.now() + MINUTE), true);
    await f.tick(2 * MINUTE);
    assert.equal(f.resumed.length, go + 1);
  }
  assert.equal(f.limits.refused(id, Date.now() + MINUTE), false);
  // Refused, continued and well again: the next refusal is the first.
  assert.equal(f.limits.refused(id, Date.now() + MINUTE), true);
  await f.tick(2 * MINUTE);
  f.limits.settled(id);
  for (let go = 0; go < 3; go++) {
    assert.equal(f.limits.refused(id, Date.now() + MINUTE), true);
    await f.tick(2 * MINUTE);
  }
  assert.equal(f.limits.refused(id, Date.now() + MINUTE), false);
});

test('sessions that wait for the same reset are taken up one after another', async (t) => {
  const f = clocked(t, () => true);
  const ids = [f.session(), f.session(), f.session()];
  const resetsAt = Date.now() + MINUTE;
  for (const id of ids) f.limits.refused(id, resetsAt);
  await f.tick(5 * MINUTE);
  assert.deepEqual(new Set(f.resumed.map((one) => one.sessionId)), new Set(ids));
  const [first, second, third] = f.resumed.map((one) => one.at);
  assert.ok(second! - first! >= LIMIT_TIMES.apartMs && third! - second! >= LIMIT_TIMES.apartMs);
});

test('a session that cannot be taken up is tried again, and left to the user after half an hour', async (t) => {
  let possible = false;
  const f = clocked(t, () => possible);
  const [late, never] = [f.session(), f.session()];
  const resetsAt = Date.now() + MINUTE;
  f.limits.refused(late, resetsAt);
  await f.tick(4 * MINUTE);
  assert.ok(f.resumed.length > 2);
  assert.ok(f.shown(late)?.continues);
  possible = true;
  await f.tick(MINUTE);
  assert.equal(f.shown(late), undefined);
  assert.deepEqual(f.dropped, []);
  possible = false;
  f.limits.refused(never, Date.now() + MINUTE);
  await f.tick(29 * MINUTE);
  assert.ok(f.shown(never)?.continues);
  await f.tick(3 * MINUTE);
  assert.equal(f.shown(never), undefined);
  assert.deepEqual(f.dropped, [never]);
  const tries = f.resumed.length;
  await f.tick(HOUR);
  assert.equal(f.resumed.length, tries);
});

test('a wait cancelled while a terminal is looked at is not carried out, and the setting is read again', async (t) => {
  let answer!: (free: boolean) => void;
  const f = clocked(t, () => new Promise<boolean>((resolve) => (answer = resolve)));
  const id = f.session();
  f.limits.refused(id, Date.now() + MINUTE);
  await f.tick(2 * MINUTE);
  assert.equal(f.resumed.length, 1);
  f.limits.cancel(id);
  answer(false);
  await f.tick(5 * MINUTE);
  assert.equal(f.resumed.length, 1);
  assert.deepEqual(f.dropped, [id]);
  f.limits.refused(id, Date.now() + MINUTE);
  f.want(false);
  await f.tick(2 * MINUTE);
  assert.equal(f.resumed.length, 1);
  assert.equal(f.shown(id), undefined);
});

test('the reset a terminal waits for is shown until it passed, kept nowhere and never acted on', async (t) => {
  const f = clocked(t, () => true);
  const id = f.session();
  const resetsAt = Date.now() + 2 * MINUTE;
  f.limits.show(id, resetsAt);
  assert.deepEqual(f.shown(id), { resetsAt: new Date(resetsAt).toISOString() });
  assert.equal(f.limits.waiting(id), false);
  assert.deepEqual(f.store.waits(), []);
  f.limits.begun(id);
  assert.equal(f.shown(id), undefined);
  f.limits.show(id, resetsAt);
  await f.tick(3 * MINUTE);
  assert.equal(f.shown(id), undefined);
  assert.equal(f.resumed.length + f.dropped.length, 0);
});

test('kept waits go on after a restart, but for one long past its reset', async (t) => {
  const f = clocked(t, () => true);
  const [kept, past] = [f.session(), f.session()];
  f.limits.refused(kept, Date.now() + 40 * MINUTE);
  f.limits.refused(past, Date.now() + MINUTE);
  f.limits.close();
  await f.tick(35 * MINUTE);
  assert.equal(f.resumed.length, 0);
  const again = f.make();
  t.after(() => again.close());
  again.start();
  assert.deepEqual(f.dropped, [past]);
  assert.equal(again.waiting(kept), true);
  await f.tick(6 * MINUTE);
  assert.deepEqual(
    f.resumed.map((one) => one.sessionId),
    [kept],
  );
});

// A service with sessions that wait already, as one that starts again finds them. In simulation, where any computer
// takes a run up.
const token = `test-usage-limit-${randomUUID()}`;
const SOON = { afterMs: 0, againMs: 20, apartMs: 0 };
async function serve(
  t: TestContext,
  sessions: { resetsIn: number; queued?: string[] }[],
  options: Partial<ServerOptions> = {},
) {
  const { directory, closes } = folder(t);
  const store = new SessionStore(directory);
  const ids = sessions.map(({ resetsIn, queued }) => {
    const { id } = store.create(randomUUID(), 'Test', 'C:\\work', pc);
    store.saveLimit(id, Date.now() + resetsIn, 0);
    if (queued)
      store.saveQueue(id, {
        paused: false,
        items: queued.map((text) => ({ id: randomUUID(), text })),
      });
    return id;
  });
  store.close();
  const server = createProxyServer({
    token,
    dataDir: directory,
    stepMs: 1,
    limitTimes: SOON,
    ...options,
  });
  const url = (await server.listen(0)).replace('http', 'ws') + '/ws';
  const sockets: WebSocket[] = [];
  closes(async () => {
    for (const socket of sockets) socket.terminate();
    await server.close();
  });
  const session = (id: string): Session => server.store.get(id).session;
  const texts = (id: string) =>
    server.store
      .snapshot(id)
      .events.flatMap(({ payload }) =>
        payload.type === 'message.user' ? [payload.continued ? 'continue' : payload.text] : [],
      );
  return {
    server,
    ids,
    session,
    texts,
    waiting: (id: string) => !!session(id).usageLimit?.continues,
    async connect(computer = pc) {
      const socket = new WebSocket(url);
      sockets.push(socket);
      const messages: ServerMessage[] = [];
      socket.on('message', (raw) =>
        messages.push(serverMessageSchema.parse(JSON.parse(raw.toString()))),
      );
      await once(socket, 'open');
      const send = (value: object) => socket.send(JSON.stringify(value));
      send({ type: 'auth', token, protocolVersion: PROTOCOL_VERSION, deviceName: computer.name });
      send({ type: 'device', id: computer.id });
      const ready = await take(messages, (message) => message.type === 'ready', 'ready');
      assert.ok(ready.type === 'ready');
      return {
        ready,
        messages,
        async ask(command: object) {
          const requestId = randomUUID();
          send({ ...command, requestId });
          const reply = await take(
            messages,
            (message) => message.type === 'response' && message.requestId === requestId,
            'its answer',
          );
          assert.ok(reply.type === 'response');
          return reply;
        },
        async end(leaving: boolean) {
          if (leaving) send({ type: 'leave' });
          const over = once(socket, 'close');
          if (leaving) socket.close();
          else socket.terminate();
          await over;
        },
      };
    },
  };
}
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test('a wait outlives the service, waits for its computer, and the queue goes on after it', async (t) => {
  const f = await serve(t, [{ resetsIn: 100, queued: ['first', 'second'] }]);
  const [id] = f.ids as [string];
  // Its computer is not there yet: the session waits on past the reset.
  await pause(300);
  assert.equal(f.waiting(id), true);
  assert.deepEqual(f.texts(id), []);
  const window = await f.connect();
  assert.equal(window.ready.sessions[0]?.usageLimit?.continues, true);
  await until(() => f.texts(id).length === 3 && !f.session(id).activeRun, 'the queue to be sent');
  assert.deepEqual(f.texts(id), ['continue', 'first', 'second']);
  assert.equal(f.session(id).usageLimit, undefined);
  assert.equal(f.session(id).queued, undefined);
  // Every window hears that the wait is over.
  const last = window.messages.findLast((message) => message.type === 'session.updated');
  assert.ok(last?.type === 'session.updated' && !last.session.usageLimit);
});

test('messages queued while a session waits stay in its queue, which nothing resumes early', async (t) => {
  const f = await serve(t, [{ resetsIn: HOUR }]);
  const [id] = f.ids as [string];
  const window = await f.connect();
  const itemId = randomUUID();
  const added = await window.ask({ type: 'queue.add', sessionId: id, itemId, text: 'later' });
  assert.ok(added.ok);
  await window.ask({ type: 'queue.resume', sessionId: id });
  assert.deepEqual(f.session(id).queued, { count: 1, paused: false });
  assert.deepEqual(f.texts(id), []);
  assert.equal(f.waiting(id), true);
  // Sent now, it is a message like any other, and the wait is over.
  await window.ask({ type: 'queue.send', sessionId: id, itemId });
  assert.deepEqual(f.texts(id), ['later']);
  assert.equal(f.waiting(id), false);
});

test('what the user does in a session ends its wait and pauses its queue', async (t) => {
  const acts: Record<string, object> = {
    cancelled: { type: 'run.continue.cancel' },
    'a message': { type: 'message.send', text: 'something else' },
    continued: { type: 'run.continue' },
    moved: { type: 'session.move', projectPath: 'C:\\other' },
  };
  const f = await serve(
    t,
    Object.keys(acts).map(() => ({ resetsIn: HOUR, queued: ['queued'] })),
  );
  const window = await f.connect();
  for (const [index, [what, command]] of Object.entries(acts).entries()) {
    const id = f.ids[index]!;
    const reply = await window.ask({ ...command, sessionId: id });
    assert.ok(reply.ok, `${what}: ${reply.message}`);
    assert.equal(f.session(id).usageLimit, undefined, what);
    assert.deepEqual(f.session(id).queued, { count: 1, paused: true }, what);
  }
  assert.deepEqual(f.server.store.waits(), []);
});

test('a session deleted, or whose project moved, waits no more; one renamed or muted does', async (t) => {
  const f = await serve(t, [{ resetsIn: HOUR }, { resetsIn: HOUR }]);
  const [first, second] = f.ids as [string, string];
  const window = await f.connect();
  for (const command of [
    { type: 'session.rename', title: 'Named' },
    { type: 'session.mute', muted: true },
    { type: 'session.configure', permissionMode: 'plan' },
  ])
    assert.ok((await window.ask({ ...command, sessionId: first })).ok);
  assert.equal(f.waiting(first), true);
  assert.ok((await window.ask({ type: 'session.delete', sessionId: first })).ok);
  assert.deepEqual(
    f.server.store.waits().map((wait) => wait.sessionId),
    [second],
  );
  assert.ok((await window.ask({ type: 'project.move', from: 'C:\\work', to: 'C:\\moved' })).ok);
  assert.equal(f.waiting(second), false);
});

test('the last connection of a computer to leave ends its waits; a lost one, or another left, does not', async (t) => {
  const f = await serve(t, [{ resetsIn: HOUR }]);
  const [id] = f.ids as [string];
  const window = await f.connect();
  const other = await f.connect({ id: randomUUID(), name: 'Laptop' });
  await (await f.connect()).end(true);
  await other.end(true);
  assert.equal(f.waiting(id), true);
  await window.end(false);
  await pause(50);
  assert.equal(f.waiting(id), true);
  await (await f.connect()).end(true);
  await until(() => !f.waiting(id), 'the wait to end');
});

test('a copy of a session does not wait with it, nor does one whose terminal a restart cut off', async (t) => {
  const { directory, closes } = folder(t);
  const store = new SessionStore(directory);
  const { id } = store.create(randomUUID(), 'Test', 'C:\\work', pc);
  store.saveLimit(id, Date.now() + HOUR, 1);
  const copy = store.fork(randomUUID(), id, randomUUID(), 'Copy', false, { device: pc });
  assert.equal(store.get(copy.id).session.usageLimit, undefined);
  store.append(id, randomUUID(), {
    type: 'run.status',
    status: 'running',
    surface: 'terminal',
    connectionId: randomUUID(),
  });
  assert.ok(store.get(id).session.usageLimit);
  store.close();
  const again = new SessionStore(directory);
  closes(() => again.close());
  assert.deepEqual(again.waits(), []);
  assert.equal(again.get(id).session.usageLimit, undefined);
});

for (const { what, kept, ended } of [
  {
    what: 'another credential',
    // The one in use already is no other.
    kept: { type: 'account.use', use: 'subscription' },
    ended: { type: 'account.apiKey', key: `sk-ant-api03-${'x'.repeat(40)}` },
  },
  {
    what: 'the setting, once off,',
    kept: { type: 'settings.update', values: { autoContinueAtUsageLimit: true } },
    ended: { type: 'settings.update', values: { autoContinueAtUsageLimit: false } },
  },
])
  test(`${what} ends every wait`, async (t) => {
    const before = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = folder(t).directory;
    t.after(() => {
      if (before === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = before;
    });
    const f = await serve(t, [{ resetsIn: HOUR }, { resetsIn: HOUR }], {
      reverseProxy: true,
      tunnel: { probe: async () => {} },
      // Never started here: only `auth status` would be asked of it.
      claude: { executable: 'claude-that-is-not-there' },
    });
    const window = await f.connect();
    await window.ask(kept);
    assert.equal(f.server.store.waits().length, 2);
    await window.ask(ended);
    assert.deepEqual(f.server.store.waits(), []);
  });
