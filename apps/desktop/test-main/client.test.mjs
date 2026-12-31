import assert from 'node:assert/strict';
import { test } from 'node:test';
import { randomUUID } from 'node:crypto';
import { ProxyClient, RequestInterruptedError } from '../src/client.ts';
import { PROTOCOL_VERSION } from '@cc-desk-tunnel/protocol';
import { conversation, transcript } from '../src/transcript.ts';
import { t } from '../src/i18n.ts';
import { createI18n } from '@cc-desk-tunnel/i18n';
import { describe, duration, summarize } from '../src/activity.ts';
import {
  describeSchedule,
  formatTasks,
  outcomeText,
  nextRun,
  parseTasks,
  taskMessage,
} from '../src/schedules.ts';
import { decideNotice } from '../src/notifications.ts';

function fixture(t) {
  const Original = globalThis.WebSocket;
  class Socket {
    static OPEN = 1;
    readyState = 1;
    sent = [];
    constructor() {
      Socket.current = this;
    }
    send(raw) {
      this.sent.push(JSON.parse(raw));
    }
    close() {
      this.onclose?.();
    }
    message(message) {
      this.onmessage({ data: JSON.stringify(message) });
    }
  }
  globalThis.WebSocket = Socket;
  const client = new ProxyClient();
  client.connect('ws://127.0.0.1:1/ws', 'test-token-with-enough-characters');
  const socket = Socket.current;
  const now = new Date().toISOString();
  const sessions = Array.from({ length: 6 }, (_, index) => ({
    id: randomUUID(),
    title: `session-${index}`,
    projectPath: 'D:\\project',
    permissionMode: 'auto',
    createdAt: now,
    updatedAt: now,
    activeRun: null,
  }));
  socket.message({
    type: 'ready',
    protocolVersion: PROTOCOL_VERSION,
    serverDeviceId: '00000000-0000-4000-8000-000000000001',
    version: '0.0.1',
    connectionId: randomUUID(),
    adapter: 'simulation',
    projects: [],
    sessions,
  });
  t.after(() => {
    client.disconnect();
    globalThis.WebSocket = Original;
  });
  function snapshot(session, events, extra = {}) {
    const request = socket.sent.at(-1);
    socket.message({
      type: 'session.snapshot',
      requestId: request.requestId,
      session,
      events,
      mode: 'replace',
      firstSequence: events[0]?.sequence ?? 0,
      lastSequence: events.at(-1)?.sequence ?? 0,
      hasEarlier: false,
      ...extra,
    });
    socket.message({
      type: 'response',
      requestId: request.requestId,
      ok: true,
      sessionId: session.id,
    });
  }
  return { client, socket, sessions, snapshot };
}
function event(sessionId, sequence, text = 'text') {
  return {
    sessionId,
    sequence,
    runId: randomUUID(),
    createdAt: new Date().toISOString(),
    payload: { type: 'text.delta', messageId: randomUUID(), text },
  };
}

test('history parts preserve the snapshot boundary while live output continues and renew only their own wait', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { client, socket, sessions } = fixture(t);
  const session = sessions[0];
  client.select(session.id);
  const request = socket.sent.at(-1);
  const recorded = event(session.id, 1, '历史🙂');
  const fragment = {
    type: 'session.fragment',
    sessionId: session.id,
    runId: recorded.runId,
    payload: { type: 'text.delta', messageId: randomUUID(), text: '开始' },
  };
  const page = [
    {
      type: 'session.snapshot',
      requestId: request.requestId,
      session,
      events: [recorded],
      mode: 'replace',
      firstSequence: 1,
      lastSequence: 1,
      hasEarlier: false,
    },
    fragment,
  ];
  const text = JSON.stringify(page);
  socket.message({
    type: 'session.history.part',
    requestId: request.requestId,
    sessionId: session.id,
    data: text.slice(0, 80),
    last: false,
  });
  socket.message({ ...fragment, payload: { ...fragment.payload, text: '继续' } });
  t.mock.timers.tick(20000);
  assert.equal(client.state.history[session.id].loading, true);
  assert.equal(client.state.live[session.id], undefined);
  socket.message({
    type: 'session.history.part',
    requestId: request.requestId,
    sessionId: session.id,
    data: text.slice(80, 160),
    last: false,
  });
  t.mock.timers.tick(20000);
  assert.equal(client.pending.has(request.requestId), true);
  socket.message({
    type: 'session.history.part',
    requestId: request.requestId,
    sessionId: session.id,
    data: text.slice(160),
    last: true,
  });
  socket.message({ type: 'response', requestId: request.requestId, ok: true });
  t.mock.timers.tick(32);
  assert.deepEqual(client.state.events[session.id], [recorded]);
  assert.equal(client.state.live[session.id].payload.text, '开始继续');
  assert.equal(client.state.history[session.id].loading, false);
  assert.equal(socket.sent.filter((message) => message.type === 'session.history.next').length, 3);
});

test('history consumers await failure instead of mistaking a stopped loading flag for success', async (t) => {
  const { client, socket, sessions } = fixture(t);
  const session = sessions[0];
  client.select(session.id);
  const request = socket.sent.at(-1);
  const rejected = assert.rejects(client.waitForHistory(session.id), /历史读取失败/);
  socket.message({
    type: 'response',
    requestId: request.requestId,
    ok: false,
    message: '历史读取失败',
  });
  await rejected;
});

test('a failed partial snapshot cannot let later live events skip missing history on the next subscribe', async (t) => {
  const { client, socket, sessions } = fixture(t);
  const session = sessions[0];
  client.select(session.id);
  const request = socket.sent.at(-1);
  socket.message({
    type: 'session.history.part',
    requestId: request.requestId,
    sessionId: session.id,
    data: '[',
    last: false,
  });
  socket.message({ type: 'session.event', event: event(session.id, 5) });
  socket.message({
    type: 'response',
    requestId: request.requestId,
    ok: false,
    message: '历史停滞',
  });
  await new Promise((resolve) => setImmediate(resolve));
  socket.message({ type: 'session.event', event: event(session.id, 6) });
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(client.state.history[session.id].lastSequence, 6);
  client.select(session.id);
  assert.equal(socket.sent.at(-1).afterSequence, 0);
});

test('switching cancels old history, ignores its late error and avoids duplicate subscriptions while loading', async (t) => {
  const { client, socket, sessions } = fixture(t);
  const [a, b] = sessions;
  client.select(a.id);
  const request = socket.sent.at(-1);
  client.select(a.id);
  assert.equal(socket.sent.filter((message) => message.type === 'session.subscribe').length, 1);
  client.select(b.id);
  assert.ok(
    socket.sent.some(
      (message) =>
        message.type === 'session.history.cancel' && message.requestId === request.requestId,
    ),
  );
  socket.message({
    type: 'response',
    requestId: request.requestId,
    ok: false,
    message: '旧会话失败',
  });
  socket.message({
    type: 'session.history.part',
    requestId: request.requestId,
    sessionId: a.id,
    data: 'late',
    last: true,
  });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(client.state.error, null);
  assert.equal(client.state.history[b.id].loading, true);
  assert.equal(client.pending.has(request.requestId), false);
});

for (const type of [
  'session.status',
  'session.history',
  'account.status',
  'usage.query',
  'session.stats',
  'settings.get',
  'message.send',
  'settings.update',
]) {
  test(`an interrupted ${type} reply keeps its operation kind and is never replayed`, async (t) => {
    const { client, socket, sessions } = fixture(t);
    const result = client.request({ type, sessionId: sessions[0].id }).catch((error) => error);
    socket.close();
    const error = await result;
    assert.ok(error instanceof RequestInterruptedError);
    const readOnly = !['message.send', 'settings.update'].includes(type);
    assert.equal(error.readOnly, readOnly);
    assert.match(error.describe(false), /连接中断/);
    assert.match(error.describe(true), /连接已恢复/);
    if (readOnly) {
      assert.match(error.describe(true), /读取未完成/);
      assert.doesNotMatch(error.describe(true), /提交|任务可能/);
    } else {
      assert.match(error.describe(true), /上次请求.*确认.*未收到/);
      assert.match(error.describe(true), /不会自动重发/);
    }
    assert.equal(client.pending.size, 0);
    assert.equal(socket.sent.filter((command) => command.type === type).length, 1);
  });
}

test('a generated setup token is transient and never restored by account status', (t) => {
  const { client, socket } = fixture(t);
  const created = { type: 'account.token.created', token: 'generated-fixture', saved: true };
  const account = { type: 'account.state', loggedIn: true, authMethod: 'oauth_token', login: null };
  socket.message(created);
  assert.equal(client.state.setupToken.token, created.token);
  socket.message(account);
  assert.equal(Object.hasOwn(client.state.account, 'token'), false);
  client.update({ setupToken: null });
  socket.message(account);
  assert.equal(client.state.setupToken, null);
  socket.message(created);
  socket.close();
  assert.equal(client.state.setupToken, null);
});

test('the connected computers are what the service last said, while the connection is down as well', (t) => {
  const { client, socket } = fixture(t);
  const desk = { id: randomUUID(), name: '台式机', ready: true };
  const laptop = { id: randomUUID(), name: '笔记本', platform: 'darwin', ready: false };
  socket.message({ type: 'devices', devices: [desk, laptop] });
  assert.deepEqual(client.state.devices, [desk, laptop]);
  socket.message({ type: 'devices', devices: [desk] });
  assert.deepEqual(client.state.devices, [desk]);
  socket.close();
  assert.equal(client.state.status, 'reconnecting');
  assert.deepEqual(client.state.devices, [desk]);
});

test('login only receives the session directory; content is loaded when selected and cache is bounded', (t) => {
  const { client, socket, sessions, snapshot } = fixture(t);
  assert.equal(client.state.selectedId, null);
  assert.deepEqual(client.state.events, {});
  assert.equal(socket.sent.length, 0);
  for (const session of sessions) {
    client.select(session.id);
    assert.equal(socket.sent.at(-1).type, 'session.subscribe');
    assert.equal(client.state.history[session.id].loading, true);
    snapshot(session, [event(session.id, 1)]);
  }
  assert.equal(Object.keys(client.state.events).length, 4);
  assert.equal(client.state.events[sessions[0].id], undefined);
  client.select(sessions[5].id);
  assert.equal(socket.sent.at(-1).afterSequence, 1);
  snapshot(sessions[5], [], { mode: 'append', lastSequence: 1 });
  assert.equal(client.state.events[sessions[5].id].length, 1);
});

test('stream notifications are batched and pending events cannot cross a disconnect or deletion', async (t) => {
  const { client, socket, sessions, snapshot } = fixture(t);
  const session = sessions[0];
  client.select(session.id);
  snapshot(session, []);
  let notifications = 0;
  client.subscribe(() => notifications++);
  for (let sequence = 1; sequence <= 200; sequence++)
    socket.message({ type: 'session.event', event: event(session.id, sequence) });
  assert.equal(notifications, 0);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(notifications, 1);
  assert.equal(client.state.events[session.id].length, 200);
  socket.message({ type: 'session.event', event: event(session.id, 201) });
  socket.message({ type: 'session.deleted', sessionId: session.id });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(client.state.events[session.id], undefined);
});

test('output still arriving is kept apart from the history until the event that records it', async (t) => {
  const { client, socket, sessions, snapshot } = fixture(t);
  const session = sessions[0];
  client.select(session.id);
  snapshot(session, [event(session.id, 1)]);
  const runId = randomUUID(),
    messageId = randomUUID();
  const piece = (text, id = messageId) =>
    socket.message({
      type: 'session.fragment',
      sessionId: session.id,
      runId,
      payload: { type: 'text.delta', messageId: id, text },
    });
  const settle = () => new Promise((resolve) => setTimeout(resolve, 50));
  piece('你');
  piece('好');
  await settle();
  assert.equal(client.state.live[session.id].payload.text, '你好');
  assert.equal(client.state.events[session.id].length, 1);
  assert.equal(client.state.history[session.id].lastSequence, 1);

  // The recorded event takes its place; what comes after it starts anew.
  const recorded = { ...event(session.id, 2, '你好'), runId };
  socket.message({ type: 'session.event', event: recorded });
  piece('下一段', randomUUID());
  await settle();
  assert.equal(client.state.events[session.id].length, 2);
  assert.equal(client.state.live[session.id].payload.text, '下一段');

  // After a reconnect the history says where it ends and the service sends the rest again, whole.
  client.select(session.id);
  snapshot(session, [], { mode: 'append', lastSequence: 2 });
  assert.equal(client.state.live[session.id], undefined);
  piece('下一段，接着', randomUUID());
  await settle();
  assert.equal(client.state.live[session.id].payload.text, '下一段，接着');
  socket.message({ type: 'session.deleted', sessionId: session.id });
  assert.equal(client.state.live[session.id], undefined);
});

test('earlier pages prepend in one batch while preserving the newest reconnect cursor', async (t) => {
  const { client, socket, sessions, snapshot } = fixture(t);
  const session = sessions[0];
  client.select(session.id);
  snapshot(session, [event(session.id, 100)], {
    firstSequence: 51,
    lastSequence: 100,
    hasEarlier: true,
  });
  const loading = client.loadEarlier(session.id);
  assert.equal(socket.sent.at(-1).type, 'session.history');
  assert.equal(socket.sent.at(-1).beforeSequence, 51);
  snapshot(session, [event(session.id, 50)], {
    mode: 'prepend',
    firstSequence: 1,
    lastSequence: 50,
    hasEarlier: false,
  });
  await loading;
  assert.equal(client.state.history[session.id].firstSequence, 1);
  assert.equal(client.state.history[session.id].lastSequence, 100);
  assert.equal(client.state.history[session.id].hasEarlier, false);
  assert.deepEqual(
    client.state.events[session.id].map((event) => event.sequence),
    [50, 100],
  );
});

test('earlier pages read for an export come page by page and are shown nowhere', async (t) => {
  const { client, socket, sessions, snapshot } = fixture(t);
  const session = sessions[0];
  client.select(session.id);
  snapshot(session, [event(session.id, 100)], {
    firstSequence: 51,
    lastSequence: 100,
    hasEarlier: true,
  });
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
  const pages = client.earlierPages(session.id, 51);
  const first = pages.next();
  await tick();
  assert.equal(socket.sent.at(-1).type, 'session.history');
  assert.equal(socket.sent.at(-1).beforeSequence, 51);
  snapshot(session, [event(session.id, 40), event(session.id, 50)], {
    mode: 'prepend',
    firstSequence: 40,
    lastSequence: 50,
    hasEarlier: true,
  });
  assert.deepEqual(
    (await first).value.map((read) => read.sequence),
    [40, 50],
  );
  const second = pages.next();
  await tick();
  assert.equal(socket.sent.at(-1).beforeSequence, 40);
  snapshot(session, [event(session.id, 1)], {
    mode: 'prepend',
    firstSequence: 1,
    lastSequence: 1,
    hasEarlier: false,
  });
  assert.deepEqual(
    (await second).value.map((read) => read.sequence),
    [1],
  );
  assert.equal((await pages.next()).done, true);
  // The conversation shown is as it was.
  assert.deepEqual(
    client.state.events[session.id].map((shown) => shown.sequence),
    [100],
  );
  assert.equal(client.state.history[session.id].firstSequence, 51);
  assert.equal(client.state.history[session.id].hasEarlier, true);
});

test('late responses cannot restore an evicted session or seed a cursor from unseen history', (t) => {
  const { client, socket, sessions, snapshot } = fixture(t);
  client.select(sessions[0].id);
  const delayed = socket.sent.at(-1);
  for (const session of sessions.slice(1)) {
    client.select(session.id);
    snapshot(session, []);
  }
  socket.message({
    type: 'session.snapshot',
    requestId: delayed.requestId,
    session: sessions[0],
    events: [event(sessions[0].id, 100)],
    mode: 'replace',
    firstSequence: 1,
    lastSequence: 100,
    hasEarlier: false,
  });
  socket.message({ type: 'response', requestId: delayed.requestId, ok: true });
  socket.message({ type: 'session.event', event: event(sessions[0].id, 101) });
  assert.equal(client.state.events[sessions[0].id], undefined);
  client.select(sessions[0].id);
  assert.equal(socket.sent.at(-1).afterSequence, 0);
  snapshot(sessions[0], []);
});

test('the quota is the account’s: each change the service sends sets it, and no session’s figures touch it', (t) => {
  const { client, socket, sessions } = fixture(t);
  assert.equal(client.state.quota, null);
  const rateLimits = {
    available: true,
    measuredAt: new Date().toISOString(),
    windows: [
      {
        name: 'five_hour',
        utilization: 12,
        resetsAt: new Date(Date.now() + 3600_000).toISOString(),
      },
    ],
  };
  socket.message({ type: 'quota', rateLimits });
  assert.deepEqual(client.state.quota, { rateLimits });
  client.select(sessions[0].id);
  socket.message({
    type: 'session.event',
    event: {
      ...event(sessions[0].id, 1),
      payload: { type: 'native.metrics', context: null, usage: null },
    },
  });
  assert.deepEqual(client.state.quota, { rateLimits });
  socket.message({ type: 'quota', rateLimits, error: '原生接口读取失败' });
  assert.equal(client.state.quota.error, '原生接口读取失败');
});

test('an event of a session not shown leaves its cached history to be fetched', async (t) => {
  const { client, socket, sessions, snapshot } = fixture(t);
  const [held, shown] = sessions;
  client.select(held.id);
  snapshot(held, [event(held.id, 1)]);
  client.select(shown.id);
  snapshot(shown, []);
  // While another session is shown, two of its events are recorded (2, 3), and only the second reaches this one.
  socket.message({
    type: 'session.event',
    event: {
      ...event(held.id, 3),
      payload: { type: 'native.metrics', context: null, usage: null },
    },
  });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(
    client.state.events[held.id].map((item) => item.sequence),
    [1],
  );
  client.select(held.id);
  assert.equal(socket.sent.at(-1).afterSequence, 1);
  snapshot(held, [event(held.id, 2), event(held.id, 3)], { mode: 'append' });
  assert.deepEqual(
    client.state.events[held.id].map((item) => item.sequence),
    [1, 2, 3],
  );
});
test('native input receipts update the existing user row without duplicating messages', () => {
  const sessionId = randomUUID(),
    runId = randomUUID(),
    messageId = randomUUID();
  const events = [
    { type: 'message.user', messageId, text: '补充', scenario: 'chat' },
    { type: 'message.delivery', messageId, status: 'submitted' },
    { type: 'message.delivery', messageId, status: 'queued' },
    { type: 'message.delivery', messageId, status: 'received' },
  ].map((payload, index) => ({
    sessionId,
    runId,
    payload,
    sequence: index + 1,
    createdAt: new Date().toISOString(),
  }));
  assert.equal(transcript(events, t).length, 1);
  assert.equal(transcript(events, t)[0].delivery, 'received');
  assert.equal(transcript(events.slice(0, 3), t)[0].delivery, 'queued');
});

test('snapshots fill missing capabilities but cannot restore them after sign-out', (t) => {
  const { client, socket, sessions, snapshot } = fixture(t);
  const payload = { type: 'native.capabilities', account: {}, models: [], commands: [] };
  const replay = (session) => {
    client.select(session.id);
    snapshot(session, [{ ...event(session.id, 1), payload }]);
  };
  replay(sessions[0]);
  assert.deepEqual(client.state.capabilities, payload);
  socket.message({ type: 'account.state', loggedIn: false, authMethod: 'none', login: null });
  replay(sessions[1]);
  assert.equal(client.state.capabilities, null);
});

test('account telemetry can refresh without selecting or loading a conversation', (t) => {
  const { client, socket, sessions } = fixture(t);
  const capabilities = {
    type: 'native.capabilities',
    account: { subscriptionType: 'pro' },
    models: [],
    commands: [],
  };
  socket.message({
    type: 'session.event',
    event: {
      ...event(sessions[0].id, 1),
      payload: capabilities,
    },
  });
  assert.deepEqual(client.state.capabilities, capabilities);
  assert.deepEqual(client.state.events, {});
  assert.equal(client.state.selectedId, null);
  assert.equal(socket.sent.length, 0);
});

test('conversation folds a finished turn into question, activity and answer', () => {
  const sessionId = randomUUID();
  const runId = randomUUID();
  const [question, first, final, next] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  let sequence = 0;
  const at = (seconds) => new Date(Date.UTC(2026, 0, 1, 0, 0, seconds)).toISOString();
  const event = (seconds, payload, run = runId) => ({
    sessionId,
    runId: run,
    sequence: ++sequence,
    createdAt: at(seconds),
    payload,
  });
  const edit = JSON.stringify({
    file_path: 'D:\\work\\app.py',
    old_string: 'a',
    new_string: 'a\nb\nc',
  });
  const events = [
    event(0, { type: 'message.user', messageId: question, text: '改一下', scenario: 'chat' }),
    event(1, { type: 'text.delta', messageId: first, text: '先看文件。' }),
    event(2, {
      type: 'tool.requested',
      toolId: 't1',
      name: 'Read',
      input: '{"file_path":"/x/app.py"}',
      target: 'Linux',
    }),
    event(2, { type: 'tool.requested', toolId: 't2', name: 'Edit', input: edit, target: 'Linux' }),
    event(3, {
      type: 'tool.result',
      toolId: 't1',
      status: 'completed',
      output: 'ok',
      exitCode: null,
    }),
  ];
  let [turn] = conversation(events, t);
  assert.equal(turn.endedAt, undefined);
  assert.deepEqual(
    turn.steps.map((step) => step.kind),
    ['assistant', 'work'],
  );
  assert.equal(summarize(t, turn.steps[1], true, true).label, '正在编辑文件');
  assert.deepEqual(
    (({ verb, subject }) => ({ verb, subject }))(describe(t, turn.steps[1].items[1], true)),
    { verb: '编辑', subject: 'app.py' },
  );
  events.push(
    event(65, {
      type: 'tool.result',
      toolId: 't2',
      status: 'completed',
      output: 'ok',
      exitCode: null,
    }),
    event(66, { type: 'text.delta', messageId: final, text: '改好了。' }),
    event(67, { type: 'run.status', status: 'completed', connectionId: randomUUID() }),
    event(
      90,
      { type: 'message.user', messageId: next, text: '继续', scenario: 'chat' },
      randomUUID(),
    ),
  );
  const turns = conversation(events, t);
  [turn] = turns;
  assert.equal(turns.length, 2);
  assert.equal(turn.answer.text, '改好了。');
  assert.equal(turn.tools, 2);
  assert.equal(duration(t, turn.startedAt, turn.endedAt), '1 分 7 秒');
  assert.equal(summarize(t, turn.steps[1], false, false).label, '编辑了 1 个文件，读取了 1 个文件');
  const en = createI18n('en').t;
  assert.equal(summarize(en, turn.steps[1], false, false).label, 'Edited 1 file, read 1 file');
  assert.equal(duration(en, turn.startedAt, turn.endedAt), '1 min 7 s');
  assert.equal(turns[1].endedAt, undefined);
});

test('a run of calls names what failed first, then two kinds, and all of them only when that leaves some out', () => {
  const words = (...calls) => {
    const items = calls.map(([name, state]) => ({
      kind: 'tool',
      name,
      state,
      input: '{}',
      at: '2026-01-01T00:00:00.000Z',
      endedAt: '2026-01-01T00:00:01.000Z',
    }));
    const { trouble, label } = summarize(t, { items }, false, false);
    return [trouble, label];
  };
  const [read, edit, run] = ['Read', 'Edit', 'Bash'].map((name) => [name, 'completed']);
  assert.deepEqual(words(read, read, run), ['', '运行了 1 条命令，读取了 2 个文件']);
  assert.deepEqual(words(read, run, edit), ['', '编辑了 1 个文件，运行了 1 条命令 · 共 3 步']);
  // A command declined or cancelled was not run.
  assert.deepEqual(words(['Bash', 'denied'], ['Bash', 'cancelled'], run), [
    '2 项未成功',
    '运行了 1 条命令',
  ]);
  assert.deepEqual(words(['Bash', 'failed'], read, edit, run), [
    '1 项未成功',
    '编辑了 1 个文件，运行了 1 条命令 · 共 4 步',
  ]);
  assert.deepEqual(words(['Bash', 'denied']), ['1 项未成功', '']);
});

test('scheduled tasks: the file round-trips, bad tasks are named, and rules find their next time', () => {
  const task = {
    id: 'daily-report',
    name: '日报',
    enabled: true,
    prompt: '整理今天的提交',
    schedule: { type: 'weekly', days: [1, 5], time: '09:30' },
    target: { type: 'new', projectPath: 'D:\\项目' },
    model: null,
    effort: 'high',
  };
  const text = formatTasks(t, [task]);
  assert.ok(JSON.parse(text).说明.length > 0);
  assert.deepEqual(parseTasks(t, text), { tasks: [task], problems: [] });
  // The file explains itself in the window's language, and is read the same in any.
  const en = createI18n('en').t;
  assert.ok(JSON.parse(formatTasks(en, [task])).about.length > 0);
  assert.deepEqual(parseTasks(en, text), { tasks: [task], problems: [] });
  // What Claude or an editor may leave behind: missing optional fields, a bad task beside a good one.
  const mixed = parseTasks(
    t,
    JSON.stringify({
      tasks: [
        { ...task, model: undefined, effort: undefined, enabled: undefined },
        { ...task, id: 'other', name: '坏时间', schedule: { type: 'daily', time: '9点' } },
        { ...task, name: '重复' },
        { ...task, id: 'fast', name: '太频繁', schedule: { type: 'interval', minutes: 1 } },
        null,
      ],
    }),
  );
  assert.deepEqual(mixed.tasks, [{ ...task, effort: null }]);
  assert.deepEqual(
    mixed.problems.map((problem) => problem.split('：')[0]),
    ['“坏时间”', '“重复”', '“太频繁”', '第 5 个任务'],
  );
  assert.ok(parseTasks(t, '{ not json').broken);
  assert.ok(parseTasks(t, '{}').broken);
  assert.deepEqual(parseTasks(t, ''), { tasks: [], problems: [] });

  const local = (...parts) => new Date(...parts).getTime();
  // 2026-10-07 is a Wednesday.
  const wednesday = local(2026, 9, 7, 10, 0);
  assert.equal(nextRun({ type: 'daily', time: '10:30' }, wednesday), local(2026, 9, 7, 10, 30));
  assert.equal(nextRun({ type: 'daily', time: '10:00' }, wednesday), local(2026, 9, 8, 10, 0));
  assert.equal(nextRun(task.schedule, wednesday), local(2026, 9, 9, 9, 30));
  assert.equal(
    nextRun({ type: 'weekly', days: [3], time: '09:00' }, wednesday),
    local(2026, 9, 14, 9, 0),
  );
  assert.equal(
    nextRun({ type: 'weekly', days: [7], time: '23:59' }, wednesday),
    local(2026, 9, 11, 23, 59),
  );
  assert.equal(nextRun({ type: 'interval', minutes: 90 }, wednesday), local(2026, 9, 7, 11, 30));
  assert.equal(
    nextRun({ type: 'once', at: '2026-10-07T10:01' }, wednesday),
    local(2026, 9, 7, 10, 1),
  );
  assert.equal(nextRun({ type: 'once', at: '2026-10-07T10:00' }, wednesday), null);
  assert.equal(describeSchedule(t, task.schedule), '每周一、五 09:30');
  assert.equal(describeSchedule(t, { type: 'interval', minutes: 120 }), '每 2 小时');
  assert.equal(describeSchedule(en, task.schedule), 'Every Mon and Fri at 09:30');
  assert.equal(describeSchedule(en, { type: 'interval', minutes: 60 }), 'Every hour');
  assert.equal(
    taskMessage(t, task, wednesday),
    '[定时任务「日报」· 计划时间 2026-10-07 10:00]\n\n整理今天的提交',
  );
  assert.equal(
    outcomeText(t, { at: wednesday, status: 'missed', due: wednesday }),
    '错过了 2026-10-07 10:00 的一次',
  );
  assert.equal(
    outcomeText(en, { at: wednesday, status: 'blocked' }).startsWith('can’t send now'),
    true,
  );
});

test('a remote connection that breaks is made again through a new bridge, and only a refusal ends it', async (t) => {
  const Original = globalThis.WebSocket;
  const sockets = [];
  class Socket {
    static OPEN = 1;
    readyState = 1;
    sent = [];
    constructor(url) {
      this.url = url;
      sockets.push(this);
    }
    send(raw) {
      this.sent.push(JSON.parse(raw));
    }
    close() {
      this.readyState = 3;
      this.onclose?.();
    }
    message(message) {
      this.onmessage({ data: JSON.stringify(message) });
    }
  }
  globalThis.WebSocket = Socket;
  const client = new ProxyClient();
  t.after(() => {
    client.disconnect();
    globalThis.WebSocket = Original;
  });
  let bridges = 0;
  const device = { id: randomUUID(), name: 'this computer' };
  const now = new Date().toISOString();
  const session = {
    id: randomUUID(),
    title: 'kept',
    projectPath: 'D:\\project',
    device,
    permissionMode: 'auto',
    createdAt: now,
    updatedAt: now,
    activeRun: null,
  };
  const ready = (socket) =>
    socket.message({
      type: 'ready',
      protocolVersion: PROTOCOL_VERSION,
      serverDeviceId: '00000000-0000-4000-8000-000000000001',
      version: '0.0.1',
      connectionId: randomUUID(),
      adapter: 'claude-code',
      projects: [],
      sessions: [session],
    });
  const settle = () => new Promise((resolve) => setTimeout(resolve, 5));
  const connect = () =>
    client.connect(
      'ws://127.0.0.1/ws',
      'test-token-with-enough-characters',
      device,
      true,
      async () => `ws://127.0.0.1:${9000 + ++bridges}/bridge`,
    );

  // Before it ever stood, a failure is shown and nothing is tried again.
  connect();
  await settle();
  sockets[0].message({ type: 'connection.error', code: 'connection_lost', message: '连不上' });
  assert.equal(client.state.status, 'disconnected');
  assert.equal(client.state.error, '连不上');

  connect();
  await settle();
  ready(sockets[1]);
  client.select(session.id);
  assert.equal(client.state.status, 'connected');
  sockets[1].message({ type: 'connection.error', code: 'connection_lost', message: '断了' });
  assert.equal(client.state.status, 'reconnecting');
  // What the window showed stays; the attempt waiting for its turn is made at once on request.
  assert.equal(client.state.selectedId, session.id);
  assert.equal(client.state.sessions.length, 1);
  client.retryNow();
  await settle();
  assert.equal(sockets.length, 3);
  assert.equal(sockets[2].url, 'ws://127.0.0.1:9003/bridge');
  ready(sockets[2]);
  assert.equal(client.state.status, 'connected');
  assert.equal(client.state.error, null);
  // The selected session is read on from where the window had it.
  assert.equal(sockets[2].sent.at(-1).type, 'session.subscribe');

  // A connection that just ends is a fault on the way too.
  sockets[2].close();
  assert.equal(client.state.status, 'reconnecting');
  client.retryNow();
  await settle();
  // The service refusing this client is not.
  sockets[3].message({ type: 'connection.error', code: 'unauthorized', message: '凭据不对' });
  assert.equal(client.state.status, 'disconnected');

  // Leaving on purpose is said to the service first.
  connect();
  await settle();
  ready(sockets[4]);
  client.disconnect();
  assert.equal(sockets[4].sent.at(-1).type, 'leave');
  assert.equal(bridges, 5);
});

test('ProxyClient exposes devices[].bg, fetches bg.log as read-only data, and decideNotice preserves external bg failures even when viewing the session', async (t) => {
  const { client, socket, sessions } = fixture(t);
  const deviceId = randomUUID();
  const now = new Date().toISOString();

  socket.message({
    type: 'devices',
    devices: [
      {
        id: deviceId,
        name: 'Workstation',
        ready: true,
        bg: [
          {
            name: 'dev-web',
            command: 'npm run dev',
            shell: 'pwsh',
            cwd: 'D:\\work\\app',
            session: { id: sessions[0].id, title: sessions[0].title },
            state: 'running',
            pid: 3001,
            startedAt: now,
            endedAt: null,
            exitCode: null,
          },
        ],
      },
    ],
  });
  assert.equal(client.state.devices[0]?.bg?.[0]?.name, 'dev-web');

  const logPromise = client.fetch({ type: 'bg.log', deviceId, name: 'dev-web', tail: 50 });
  const sentLog = socket.sent.at(-1);
  assert.equal(sentLog.type, 'bg.log');
  assert.equal(sentLog.tail, 50);
  socket.message({
    type: 'bg.log',
    requestId: sentLog.requestId,
    deviceId,
    name: 'dev-web',
    content: 'listening on :5173\n',
    truncated: false,
  });
  socket.message({ type: 'response', requestId: sentLog.requestId, ok: true });
  const logReply = await logPromise;
  assert.equal(logReply.content, 'listening on :5173\n');
  assert.equal(new RequestInterruptedError('bg.log').readOnly, true);
  assert.equal(new RequestInterruptedError('bg.stop').readOnly, false);

  const stopPromise = client.request({ type: 'bg.stop', deviceId, name: 'dev-web' });
  const sentStop = socket.sent.at(-1);
  assert.equal(sentStop.type, 'bg.stop');
  socket.message({ type: 'response', requestId: sentStop.requestId, ok: true });
  assert.equal((await stopPromise).ok, true);

  const notifyPrefs = {
    enabled: true,
    sound: true,
    done: true,
    failed: true,
    approval: true,
    question: true,
    schedule: true,
    connection: true,
    quietDevices: [],
  };
  // Normal chat failure while viewing the session is dropped (shown inline in transcript).
  assert.equal(
    decideNotice({ kind: 'failed', sessionId: sessions[0].id }, notifyPrefs, sessions, {
      away: false,
      viewing: sessions[0].id,
    }),
    'drop',
  );
  // External background service crash is kept even while viewing the session, unless muted.
  assert.equal(
    decideNotice(
      { kind: 'failed', sessionId: sessions[0].id, external: true },
      notifyPrefs,
      sessions,
      { away: false, viewing: sessions[0].id },
    ),
    'notify',
  );
  assert.equal(
    decideNotice(
      { kind: 'failed', sessionId: sessions[0].id, external: true },
      notifyPrefs,
      [{ ...sessions[0], muted: true }],
      { away: false, viewing: sessions[0].id },
    ),
    'drop',
  );
});
