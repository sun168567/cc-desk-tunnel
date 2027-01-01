import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { createServer as createHttpServer } from 'node:http';
import { connect as connectTcp } from 'node:net';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { WebSocket } from 'ws';
import { PROTOCOL_VERSION, serverMessageSchema } from '@cc-desk-tunnel/protocol';
import type { Project, ServerMessage, Session, SessionEvent } from '@cc-desk-tunnel/protocol';
import {
  IdleCompactions,
  readIdleCompaction,
  writeIdleCompaction,
} from '../src/idle-compaction.ts';
import { quotas } from '../src/claude.ts';
import { createProxyServer, upgradeHeld } from '../src/server.ts';
import { SessionStore } from '../src/store.ts';
import { serviceVersion } from '../src/updates.ts';
import { zhOf } from './fixtures/zh.ts';
import { take, until } from './fixtures/wait.ts';

const token = 'offline-test-' + randomUUID();
// One computer unless a test is about several.
const device = { id: randomUUID(), name: '测试设备' };
class Client {
  socket: WebSocket;
  messages: ServerMessage[] = [];
  computer: typeof device;
  constructor(url: string, origin?: string, computer = device, compression = true) {
    this.computer = computer;
    this.socket = new WebSocket(url.replace('http', 'ws') + '/ws', {
      origin,
      perMessageDeflate: compression,
    });
    this.socket.on('message', (raw) =>
      this.messages.push(serverMessageSchema.parse(JSON.parse(raw.toString()))),
    );
  }
  async open(authToken = token, protocolVersion = PROTOCOL_VERSION) {
    await new Promise<void>((resolve, reject) => {
      this.socket.once('open', resolve);
      this.socket.once('error', reject);
    });
    this.socket.send(
      JSON.stringify({
        type: 'auth',
        token: authToken,
        protocolVersion,
        deviceName: this.computer.name,
      }),
    );
    this.socket.send(JSON.stringify({ type: 'device', id: this.computer.id }));
    return this.wait((message) => message.type === 'ready' || message.type === 'connection.error');
  }
  send(command: object) {
    this.socket.send(JSON.stringify(command));
  }
  async request(command: object) {
    const requestId = randomUUID();
    this.send({ ...command, requestId });
    return this.wait((message) => message.type === 'response' && message.requestId === requestId);
  }
  wait(predicate: (message: ServerMessage) => boolean): Promise<ServerMessage> {
    return take(this.messages, predicate, 'a server message');
  }
  // Forgets what it was told of the connected computers so far, for a test of what it is told next.
  forgetDevices() {
    const kept = this.messages.filter((message) => message.type !== 'devices');
    this.messages.splice(0, this.messages.length, ...kept);
  }
  event(type: SessionEvent['payload']['type']) {
    return this.wait(
      (message) => message.type === 'session.event' && message.event.payload.type === type,
    );
  }
}

async function fixture(t: TestContext, stepMs = 2, graceMs?: number) {
  const directory = mkdtempSync(join(tmpdir(), 'cc-desk-tunnel-test-'));
  const server = createProxyServer({ token, dataDir: directory, stepMs, graceMs });
  const url = await server.listen(0);
  const clients: Client[] = [];
  t.after(async () => {
    for (const client of clients) client.socket.terminate();
    await server.close();
    rmSync(directory, { recursive: true, force: true });
  });
  async function connect(computer = device) {
    const client = new Client(url, undefined, computer);
    clients.push(client);
    assert.equal((await client.open()).type, 'ready');
    return client;
  }
  async function create(client: Client) {
    const response = await client.request({
      type: 'session.create',
      title: '中文会话',
      projectPath: 'D:\\工作\\测试',
    });
    assert.equal(response.type, 'response');
    assert.ok(response.type === 'response' && response.ok && response.sessionId);
    return response.sessionId;
  }
  return { directory, server, url, clients, connect, create };
}

test('archive persists and broadcasts without changing activity, blocks runs and allows management', async (t) => {
  const f = await fixture(t, 500);
  const client = await f.connect();
  const sessionId = await f.create(client);
  const pin = await client.request({ type: 'session.pin', sessionId, pinned: true });
  assert.ok(pin.type === 'response' && pin.ok);
  assert.equal(f.server.store.get(sessionId).session.pinned, true);
  const observer = await f.connect();
  const read = () => f.server.store.get(sessionId).session;
  const updatedAt = read().updatedAt;
  async function ask(command: object) {
    const result = await client.request({ sessionId, ...command });
    assert.ok(result.type === 'response');
    return result;
  }
  for (const archived of [true, false, true]) {
    assert.ok((await ask({ type: 'session.archive', archived })).ok);
    const event = await observer.wait(
      (m) => m.type === 'session.updated' && m.session.id === sessionId,
    );
    assert.ok(event.type === 'session.updated');
    assert.equal(event.session.updatedAt, updatedAt);
    assert.equal(!!event.session.archivedAt, archived);
    assert.equal(event.session.archivedAt, read().archivedAt);
    assert.equal(event.session.pinned, false);
    assert.equal(read().pinned, false);
    assert.equal('archivedAt' in read(), archived);
  }
  for (const command of [
    { type: 'session.pin', pinned: true },
    { type: 'message.send', text: 'hello' },
    { type: 'session.compact' },
    { type: 'run.continue' },
    { type: 'queue.add', itemId: randomUUID(), text: 'later' },
    { type: 'queue.send', itemId: randomUUID() },
    { type: 'queue.resume' },
    { type: 'terminal.open', cols: 80, rows: 24 },
    { type: 'session.configure', permissionMode: 'auto' },
    { type: 'session.status' },
  ]) {
    const result = await ask(command);
    assert.ok(!result.ok && result.code === 'session_archived', JSON.stringify(result));
  }
  assert.equal(read().queued, undefined);
  for (const command of [
    { type: 'session.subscribe' },
    { type: 'session.history', beforeSequence: 1 },
    { type: 'session.stats' },
    { type: 'session.rename', title: 'renamed' },
    { type: 'session.move', projectPath: 'D:\\archive' },
    { type: 'session.mute', muted: true },
  ])
    assert.ok((await ask(command)).ok, command.type);
  assert.ok(read().archivedAt && read().muted);
  const fork = await ask({ type: 'session.fork', title: 'copy' });
  assert.ok(fork.ok && fork.sessionId);
  assert.equal(f.server.store.get(fork.sessionId).session.archivedAt, undefined);
  assert.ok((await ask({ type: 'session.delete' })).ok);
  const send = await client.request({
    type: 'message.send',
    sessionId: fork.sessionId,
    text: 'working',
  });
  assert.ok(send.type === 'response' && send.ok);
  const busy = await ask({ type: 'session.archive', sessionId: fork.sessionId, archived: true });
  assert.ok(!busy.ok && busy.code === 'run_active');
  assert.ok(
    (await ask({ type: 'session.archive', sessionId: fork.sessionId, archived: false })).ok,
  );
});

test('archive cancels quota continuation and idle compaction, startup skips archived sessions', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'ccdt-archive-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const store = new SessionStore(directory);
  const { id: sessionId } = store.create(randomUUID(), 'waiting', 'D:\\test', device);
  const other = store.create(randomUUID(), 'archived', 'D:\\test', device);
  for (const id of [sessionId, other.id])
    store.append(id, randomUUID(), {
      type: 'native.metrics',
      cacheTtl: '1h',
      usage: null,
      context: {
        model: 'test',
        usedTokens: 150000,
        windowTokens: 200000,
        percentage: 75,
        measuredAt: new Date().toISOString(),
        categories: [],
      },
    });
  store.archive(other.id, true);
  store.saveLimit(sessionId, Date.now() + 3600000, 0);
  store.close();
  writeIdleCompaction(directory, { enabled: true });
  const arm = t.mock.method(IdleCompactions.prototype, 'arm');
  const server = createProxyServer({ token, dataDir: directory });
  const client = new Client(await server.listen(0));
  try {
    await client.open();
    const compactions = arm.mock.calls[0].this as IdleCompactions;
    assert.ok(compactions.armed(sessionId));
    assert.ok(!compactions.armed(other.id));
    assert.ok(server.store.get(sessionId).session.usageLimit?.continues);
    const response = await client.request({ type: 'session.archive', sessionId, archived: true });
    assert.ok(response.type === 'response' && response.ok);
    assert.ok(!compactions.armed(sessionId));
    assert.equal(server.store.get(sessionId).session.usageLimit, undefined);
    const archivedAt = server.store.get(other.id).session.archivedAt;
    const repeated = await client.request({
      type: 'session.archive',
      sessionId: other.id,
      archived: true,
    });
    assert.ok(repeated.type === 'response' && repeated.ok);
    assert.equal(server.store.get(other.id).session.archivedAt, archivedAt);
    const restored = await client.request({
      type: 'session.archive',
      sessionId: other.id,
      archived: false,
    });
    assert.ok(restored.type === 'response' && restored.ok);
    assert.ok(compactions.armed(other.id));
  } finally {
    client.socket.terminate();
    await server.close();
  }
  const reopened = new SessionStore(directory);
  try {
    assert.ok(reopened.get(sessionId).session.archivedAt);
    assert.equal(reopened.get(sessionId).session.usageLimit, undefined);
    assert.equal(reopened.get(other.id).session.archivedAt, undefined);
  } finally {
    reopened.close();
  }
});

test('archive refuses a terminal while it is opening', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'ccdt-opening-'));
  const server = createProxyServer({
    token,
    dataDir: directory,
    reverseProxy: true,
    tunnel: { probe: async () => {} },
    // Fail after reading history, before spawning a CLI.
    claude: {
      executable: join(directory, 'missing'),
      settingsPath: join(directory, 'missing.json'),
    },
  });
  const client = new Client(await server.listen(0), undefined, device, false);
  t.after(async () => {
    client.socket.terminate();
    await server.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const ready = await client.open();
  assert.ok(ready.type === 'ready');
  const { id: sessionId } = server.store.create(randomUUID(), 'terminal', '/test', {
    id: ready.serverDeviceId,
    name: 'server',
    platform: 'linux',
  });
  const opening = client.request({ type: 'terminal.open', sessionId, cols: 80, rows: 24 });
  const answer = await client.request({ type: 'session.archive', sessionId, archived: true });
  assert.ok(
    answer.type === 'response' && !answer.ok && answer.code === 'native_busy',
    JSON.stringify(answer),
  );
  const failed = await opening;
  assert.ok(failed.type === 'response' && !failed.ok && failed.code === 'terminal_failed');
});

test('a plugin added while the service runs hears of a wait, its end and the end of the run', async (t) => {
  const f = await fixture(t);
  const client = await f.connect();
  const sessionId = await f.create(client);
  const root = join(f.directory, 'plugins', 't.log');
  mkdirSync(join(root, 'hooks'), { recursive: true });
  writeFileSync(
    join(root, 'log.mjs'),
    "import { readFileSync, writeFileSync } from 'node:fs';\n" +
      'const event = JSON.parse(readFileSync(0, "utf8"));\n' +
      'writeFileSync(`${process.env.CLAUDE_PLUGIN_DATA}/${event.hook_event_name}`, JSON.stringify(event));\n',
  );
  const log = [
    {
      hooks: [
        { type: 'command', command: process.execPath, args: ['${CLAUDE_PLUGIN_ROOT}/log.mjs'] },
      ],
    },
  ];
  writeFileSync(
    join(root, 'hooks', 'hooks.json'),
    JSON.stringify({ hooks: { ApprovalRequested: log, WaitResolved: log, RunEnded: log } }),
  );
  // The directory is read once its changes have settled, and every connection is told what is in it.
  await client.wait(
    (message) =>
      message.type === 'plugins' &&
      message.plugins.some((plugin) => plugin.id === 't.log' && plugin.events.length > 0),
  );
  const heard = async (name: string) => {
    for (const deadline = Date.now() + 10_000; Date.now() < deadline;) {
      try {
        return JSON.parse(readFileSync(join(f.directory, 'plugin-data', 't.log', name), 'utf8'));
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    }
    throw new Error(`The plugin did not hear ${name}`);
  };
  await client.request({ type: 'message.send', sessionId, text: '试试', scenario: 'tool' });
  const asked = await client.event('approval.requested');
  assert.ok(asked.type === 'session.event' && asked.event.payload.type === 'approval.requested');
  const { runId, payload } = asked.event;
  const waiting = await heard('ApprovalRequested');
  assert.equal(waiting.version, 1);
  assert.equal(waiting.session_title, '中文会话');
  assert.equal(waiting.device.name, device.name);
  assert.equal(waiting.tool_name, 'PowerShell');
  assert.equal(waiting.wait_id, payload.approvalId);
  await client.request({
    type: 'approval.reply',
    sessionId,
    runId,
    approvalId: payload.approvalId,
    allowed: false,
  });
  const resolved = await heard('WaitResolved');
  assert.deepEqual([resolved.wait_id, resolved.allowed], [waiting.wait_id, false]);
  assert.equal((await heard('RunEnded')).status, 'completed');
});

test('plugins hear nothing more of a session muted during its run, nor of one shown in a window in front; a copy is heard', async (t) => {
  const f = await fixture(t);
  const client = await f.connect();
  const other = await f.connect();
  const sessionId = await f.create(client);
  const root = join(f.directory, 'plugins', 'heard');
  mkdirSync(join(root, 'hooks'), { recursive: true });
  writeFileSync(
    join(root, 'log.mjs'),
    "import { appendFileSync, readFileSync } from 'node:fs';\n" +
      'const event = JSON.parse(readFileSync(0, "utf8"));\n' +
      'appendFileSync(`${process.env.CLAUDE_PLUGIN_DATA}/heard`, `${event.hook_event_name}\\n`);\n',
  );
  const log = [
    {
      hooks: [
        { type: 'command', command: process.execPath, args: ['${CLAUDE_PLUGIN_ROOT}/log.mjs'] },
      ],
    },
  ];
  writeFileSync(
    join(root, 'hooks', 'hooks.json'),
    JSON.stringify({ hooks: { ApprovalRequested: log, WaitResolved: log, RunEnded: log } }),
  );
  await client.wait(
    (message) =>
      message.type === 'plugins' &&
      message.plugins.some((plugin) => plugin.id === 'heard' && plugin.events.length > 0),
  );
  const heard = () => {
    try {
      return readFileSync(join(f.directory, 'plugin-data', 'heard', 'heard'), 'utf8')
        .split('\n')
        .filter(Boolean);
    } catch {
      return [];
    }
  };
  // Waits for the lines expected, then a moment longer for any that should not come. Commands of events that come
  // together run at once, so which writes first is not known.
  const hears = async (expected: string[]) => {
    for (const deadline = Date.now() + 10_000; Date.now() < deadline;) {
      if (heard().length >= expected.length) break;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.deepEqual(heard().toSorted(), expected.toSorted());
  };
  const turn = async () => {
    await client.request({ type: 'message.send', sessionId, text: '等待审批', scenario: 'tool' });
    const asked = await client.event('approval.requested');
    assert.ok(asked.type === 'session.event' && asked.event.payload.type === 'approval.requested');
    return async () => {
      await client.request({
        type: 'approval.reply',
        sessionId,
        runId: asked.event.runId,
        approvalId: (asked.event.payload as { approvalId: string }).approvalId,
        allowed: false,
      });
      await client.wait(
        (message) =>
          message.type === 'session.event' &&
          message.event.payload.type === 'run.status' &&
          message.event.payload.status === 'completed',
      );
    };
  };
  // Muted while it waits: the wait plugins were told of is told to end, the end of the run is not.
  let answer = await turn();
  await hears(['ApprovalRequested']);
  const muted = await client.request({ type: 'session.mute', sessionId, muted: true });
  assert.ok(muted.type === 'response' && muted.ok);
  // Every window is told.
  await other.wait(
    (message) =>
      message.type === 'session.updated' &&
      message.session.id === sessionId &&
      message.session.muted === true,
  );
  await answer();
  await hears(['ApprovalRequested', 'WaitResolved']);
  const fork = await client.request({ type: 'session.fork', sessionId, title: '副本' });
  assert.ok(fork.type === 'response' && fork.ok && fork.sessionId);
  assert.equal(f.server.store.get(fork.sessionId).session.muted, undefined);
  // Heard again, but shown in a window in front of the user.
  await client.request({ type: 'session.mute', sessionId, muted: false });
  assert.equal(f.server.store.get(sessionId).session.muted, undefined);
  await other.request({ type: 'presence', sessionId });
  answer = await turn();
  await answer();
  await hears(['ApprovalRequested', 'WaitResolved']);
  await other.request({ type: 'presence', sessionId: null });
  answer = await turn();
  await answer();
  await hears([
    'ApprovalRequested',
    'WaitResolved',
    'ApprovalRequested',
    'WaitResolved',
    'RunEnded',
  ]);
});

test('a session is pinned for every window, during its run too, without counting as updated; a copy is not', async (t) => {
  const f = await fixture(t);
  const client = await f.connect();
  const other = await f.connect();
  const sessionId = await f.create(client);
  const session = () => f.server.store.get(sessionId).session;
  const { updatedAt } = session();
  const pin = async (pinned: boolean) => {
    const answer = await client.request({ type: 'session.pin', sessionId, pinned });
    assert.ok(answer.type === 'response' && answer.ok);
    await other.wait(
      (message) =>
        message.type === 'session.updated' &&
        message.session.id === sessionId &&
        message.session.pinned === pinned,
    );
  };
  await pin(true);
  assert.equal(session().updatedAt, updatedAt);
  const fork = await client.request({ type: 'session.fork', sessionId, title: '副本' });
  assert.ok(fork.type === 'response' && fork.ok && fork.sessionId);
  assert.equal(f.server.store.get(fork.sessionId).session.pinned, undefined);
  await client.request({ type: 'message.send', sessionId, text: '需要审批', scenario: 'tool' });
  await client.wait(
    (message) =>
      message.type === 'session.updated' &&
      message.session.activeRun?.status === 'awaiting_approval',
  );
  // Told apart from one nobody decided on, which a computer's pins of before may still pin.
  await pin(false);
  assert.equal(session().pinned, false);
});

test('requires authentication, rejects wrong token/version/origin and accepts health', async (t) => {
  const f = await fixture(t);
  assert.deepEqual(await (await fetch(f.url + '/health')).json(), {
    status: 'ok',
    protocolVersion: PROTOCOL_VERSION,
    adapter: 'simulation',
  });
  for (const [badToken, version, code] of [
    ['wrong-token-with-enough-length', 1, 'unauthorized'],
    [token, 9999, 'version_mismatch'],
  ] as const) {
    const client = new Client(f.url);
    f.clients.push(client);
    const message = await client.open(badToken, version);
    assert.ok(message.type === 'connection.error' && message.code === code);
    // Only a client holding the token learns which version runs here.
    assert.equal(message.service, code === 'unauthorized' ? undefined : serviceVersion());
  }
  const denied = new Client(f.url, 'https://untrusted.example');
  f.clients.push(denied);
  await assert.rejects(denied.open(), /403/);
});

test('repeated wrong tokens block the address; an outdated client with the right token is not counted', async (t) => {
  const f = await fixture(t);
  for (let attempt = 0; attempt < 8; attempt++) {
    const client = new Client(f.url);
    f.clients.push(client);
    await client.open(token, 9999);
  }
  for (let attempt = 0; attempt < 6; attempt++) {
    const client = new Client(f.url);
    f.clients.push(client);
    await client.open('wrong-token-with-enough-length');
  }
  const blocked = new Client(f.url);
  f.clients.push(blocked);
  await assert.rejects(blocked.open(), /429/);
  assert.equal(
    (await fetch(f.url + '/client/installer', { headers: { Authorization: `Bearer ${token}` } }))
      .status,
    429,
  );
});

test('handshakes the WebSocket library refuses give back their places among those not signed in', async (t) => {
  const f = await fixture(t);
  // More than one address may hold at once; each is refused by the library, which closes the socket itself.
  for (let attempt = 0; attempt < 6; attempt++) {
    const socket = connectTcp(Number(new URL(f.url).port), '127.0.0.1');
    socket.end(
      'GET /ws HTTP/1.1\r\nHost: 127.0.0.1\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
        'Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: not-a-key\r\n\r\n',
    );
    let answer = '';
    socket.on('data', (chunk) => (answer += chunk));
    await once(socket, 'close');
    assert.match(answer, /^HTTP\/1\.1 400/);
  }
  await new Promise((resolve) => setTimeout(resolve, 50));
  await f.connect();
});

test('malformed frames and invalid commands never create sessions; an invalid request is answered as failed', async (t) => {
  const f = await fixture(t);
  const client = await f.connect();
  const requestId = randomUUID();
  client.send({ type: 'session.create', requestId, title: '', projectPath: 'D:\\测试' });
  const refused = await client.wait(
    (message) => message.type === 'response' && message.requestId === requestId,
  );
  assert.ok(refused.type === 'response' && !refused.ok && refused.code === 'invalid_command');
  assert.equal(f.server.store.list().length, 0);
  // Without a request ID, the connection is told.
  client.send({ type: 'session.create', title: '', projectPath: 'D:\\测试' });
  assert.equal(
    (await client.wait((message) => message.type === 'connection.error')).type,
    'connection.error',
  );
  client.socket.send('not JSON');
  const error = await client.wait((message) => message.type === 'connection.error');
  assert.ok(error.type === 'connection.error' && error.code === 'invalid_json');
});

test('streams ordered multi-turn UTF-8 events and persists without credentials', async (t) => {
  const f = await fixture(t);
  const client = await f.connect();
  const sessionId = await f.create(client);
  for (const text of ['你好，检查项目', '第二轮']) {
    await client.request({ type: 'message.send', sessionId, text, scenario: 'chat' });
    await client.wait(
      (message) =>
        message.type === 'session.event' &&
        message.event.payload.type === 'run.status' &&
        message.event.payload.status === 'completed',
    );
  }
  const snapshot = f.server.store.snapshot(sessionId);
  assert.equal(snapshot.events.filter((event) => event.payload.type === 'message.user').length, 2);
  assert.ok(
    snapshot.events.some(
      (event) => event.payload.type === 'text.delta' && event.payload.text.includes('离线'),
    ),
  );
  assert.deepEqual(
    snapshot.events.map((event) => event.sequence),
    snapshot.events.map((_, index) => index + 1),
  );
  assert.equal(
    readFileSync(join(f.directory, 'sessions.sqlite')).includes(Buffer.from(token)),
    false,
  );
  const restored = new SessionStore(f.directory);
  assert.equal(restored.list()[0].projectPath, 'D:\\工作\\测试');
  restored.close();
});

test('output goes out in fragments and is recorded once it is whole', async (t) => {
  const f = await fixture(t, 20);
  const client = await f.connect();
  const sessionId = await f.create(client);
  const text = '一段足够长的话，分成许多片送出。'.repeat(4);
  await client.request({ type: 'message.send', sessionId, text, scenario: 'chat' });
  const pieces: string[] = [];
  const fragment = async (from: Client) => {
    const message = await from.wait((message) => message.type === 'session.fragment');
    assert.ok(message.type === 'session.fragment' && message.payload.type === 'text.delta');
    return message.payload.text;
  };
  pieces.push(await fragment(client));
  pieces.push(await fragment(client));
  // Nothing of it is in the history yet; a window that opens the session now is sent what there is so far.
  assert.ok(
    !f.server.store.snapshot(sessionId).events.some((e) => e.payload.type === 'text.delta'),
  );
  const other = await f.connect();
  await other.request({ type: 'session.subscribe', sessionId, afterSequence: 0 });
  const caught = await fragment(other);
  assert.ok(caught.startsWith(pieces.join('')));
  await client.wait(
    (message) =>
      message.type === 'session.event' &&
      message.event.payload.type === 'run.status' &&
      message.event.payload.status === 'completed',
  );
  const recorded = f.server.store
    .snapshot(sessionId)
    .events.flatMap((event) => (event.payload.type === 'text.delta' ? [event.payload.text] : []));
  // One event for each of the two messages of the simulated reply, however many pieces they came in.
  assert.equal(recorded.length, 2);
  assert.ok(recorded[0].startsWith(pieces.join('')));
  assert.ok(recorded[1].includes('离线模拟回复'));
});

for (const allowed of [true, false]) {
  test(`approval ${allowed ? 'allow' : 'deny'} produces a single simulated tool result`, async (t) => {
    const f = await fixture(t);
    const client = await f.connect();
    const sessionId = await f.create(client);
    await client.request({ type: 'message.send', sessionId, text: '查看目录', scenario: 'tool' });
    const approval = await client.event('approval.requested');
    assert.ok(
      approval.type === 'session.event' && approval.event.payload.type === 'approval.requested',
    );
    const { runId, payload } = approval.event;
    await client.request({
      type: 'approval.reply',
      sessionId,
      runId,
      approvalId: payload.approvalId,
      allowed,
    });
    const result = await client.event('tool.result');
    assert.ok(result.type === 'session.event' && result.event.payload.type === 'tool.result');
    assert.equal(result.event.payload.status, allowed ? 'completed' : 'denied');
    await client.wait(
      (message) =>
        message.type === 'session.event' &&
        message.event.payload.type === 'run.status' &&
        message.event.payload.status === 'completed',
    );
    assert.equal(
      f.server.store
        .snapshot(sessionId)
        .events.filter((event) => event.payload.type === 'tool.result').length,
      1,
    );
  });
}

test('cancel during streaming stops events and never restarts the run', async (t) => {
  const f = await fixture(t, 20);
  const client = await f.connect();
  const sessionId = await f.create(client);
  await client.request({ type: 'message.send', sessionId, text: '停止测试', scenario: 'chat' });
  const runId = f.server.store.get(sessionId).session.activeRun!.id;
  await client.request({ type: 'run.cancel', sessionId, runId });
  const length = f.server.store.snapshot(sessionId).events.length;
  await new Promise((resolve) => setTimeout(resolve, 70));
  assert.equal(f.server.store.snapshot(sessionId).events.length, length);
  assert.equal(f.server.store.get(sessionId).session.activeRun, null);
  // Another window may have stopped it first: stopping it again is nothing.
  const late = await client.request({ type: 'run.cancel', sessionId, runId });
  assert.ok(late.type === 'response' && late.ok);
});

test('disconnect while awaiting approval cancels, cursor replay restores history and does not execute', async (t) => {
  const f = await fixture(t);
  const client = await f.connect();
  const sessionId = await f.create(client);
  await client.request({ type: 'message.send', sessionId, text: '断线测试', scenario: 'tool' });
  const approval = await client.event('approval.requested');
  assert.ok(
    approval.type === 'session.event' && approval.event.payload.type === 'approval.requested',
  );
  const cursor = approval.event.sequence;
  const closed = new Promise((resolve) => client.socket.once('close', resolve));
  client.socket.terminate();
  await closed;
  const next = await f.connect();
  await next.request({ type: 'session.subscribe', sessionId, afterSequence: cursor });
  const history = await next.wait((message) => message.type === 'session.snapshot');
  assert.ok(history.type === 'session.snapshot');
  assert.ok(history.events.every((event) => event.sequence > cursor));
  assert.equal(history.session.activeRun, null);
  assert.ok(
    history.events.some(
      (event) => event.payload.type === 'tool.result' && event.payload.status === 'cancelled',
    ),
  );
  const late = await next.request({
    type: 'approval.reply',
    sessionId,
    runId: approval.event.runId,
    approvalId: approval.event.payload.approvalId,
    allowed: true,
  });
  assert.ok(late.type === 'response' && !late.ok);
});

test('another computer answers and stops a run; of two answers the first counts, the later is told so', async (t) => {
  const f = await fixture(t, 100);
  const owner = await f.connect();
  const other = await f.connect({ id: randomUUID(), name: '另一台' });
  const sessionId = await f.create(owner);
  await owner.request({ type: 'message.send', sessionId, text: '两端审批', scenario: 'tool' });
  const approval = await owner.event('approval.requested');
  assert.ok(
    approval.type === 'session.event' && approval.event.payload.type === 'approval.requested',
  );
  const reply = {
    type: 'approval.reply',
    sessionId,
    runId: approval.event.runId,
    approvalId: approval.event.payload.approvalId,
  };
  const first = await other.request({ ...reply, allowed: true });
  assert.ok(first.type === 'response' && first.ok);
  const second = await owner.request({ ...reply, allowed: false });
  assert.ok(second.type === 'response' && !second.ok && second.code === 'approval_answered');
  assert.match(zhOf(second.phrase ?? second.message ?? ''), /已经处理过了/);
  const resolved = f.server.store
    .snapshot(sessionId)
    .events.filter((event) => event.payload.type === 'approval.resolved');
  assert.deepEqual(
    resolved.map((event) => event.payload.type === 'approval.resolved' && event.payload.allowed),
    [true],
  );
  const stop = { type: 'run.cancel', sessionId, runId: approval.event.runId };
  for (const client of [other, owner]) {
    const stopped = await client.request(stop);
    assert.ok(stopped.type === 'response' && stopped.ok);
  }
  assert.equal(f.server.store.get(sessionId).session.activeRun, null);
});

// A run waiting for approval, and where its record stood when the connection was cut.
async function cutOff(f: Awaited<ReturnType<typeof fixture>>, leave = false) {
  const client = await f.connect();
  const sessionId = await f.create(client);
  await client.request({ type: 'message.send', sessionId, text: '断线测试', scenario: 'tool' });
  const approval = await client.event('approval.requested');
  assert.ok(
    approval.type === 'session.event' && approval.event.payload.type === 'approval.requested',
  );
  const closed = new Promise((resolve) => client.socket.once('close', resolve));
  if (leave) {
    client.send({ type: 'leave' });
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  client.socket.terminate();
  await closed;
  return {
    sessionId,
    runId: approval.event.runId,
    approvalId: approval.event.payload.approvalId,
    cursor: approval.event.sequence,
  };
}
async function snapshot(client: Client, sessionId: string, afterSequence: number) {
  await client.request({ type: 'session.subscribe', sessionId, afterSequence });
  const history = await client.wait((message) => message.type === 'session.snapshot');
  assert.ok(history.type === 'session.snapshot');
  return history;
}

test('a run outlives its connection: the same computer comes back, answers the approval and sees it finish', async (t) => {
  const f = await fixture(t, 2, 2000);
  const cut = await cutOff(f);
  // Another computer finds it running, its computer away.
  const other = await f.connect({ id: randomUUID(), name: '另一台' });
  assert.ok((await snapshot(other, cut.sessionId, cut.cursor)).session.activeRun);
  const back = await f.connect();
  const history = await snapshot(back, cut.sessionId, cut.cursor);
  assert.equal(history.session.activeRun?.id, cut.runId);
  assert.equal(history.session.activeRun?.status, 'awaiting_approval');
  const reply = await back.request({
    type: 'approval.reply',
    sessionId: cut.sessionId,
    runId: cut.runId,
    approvalId: cut.approvalId,
    allowed: true,
  });
  assert.ok(reply.type === 'response' && reply.ok);
  const end = await back.wait(
    (message) =>
      message.type === 'session.event' &&
      message.event.payload.type === 'run.status' &&
      message.event.payload.status === 'completed',
  );
  assert.ok(end.type === 'session.event' && end.event.runId === cut.runId);
});

test('a computer that stays away longer than the grace has its run stopped; one that says it leaves, at once', async (t) => {
  const f = await fixture(t, 2, 150);
  const cut = await cutOff(f);
  const watcher = await f.connect({ id: randomUUID(), name: '另一台' });
  assert.ok((await snapshot(watcher, cut.sessionId, cut.cursor)).session.activeRun);
  await new Promise((resolve) => setTimeout(resolve, 300));
  const after = await snapshot(watcher, cut.sessionId, cut.cursor);
  assert.equal(after.session.activeRun, null);
  const stop = after.events.findLast((event) => event.payload.type === 'run.status')?.payload;
  assert.ok(stop?.type === 'run.status' && stop.status === 'cancelled');
  assert.equal(
    stop.reason && zhOf(stop.reason),
    '设备离线超过 0 秒，运行已停止；在途命令结果可能未知。',
  );

  const patient = await fixture(t, 2, 60_000);
  const left = await cutOff(patient, true);
  const next = await patient.connect();
  assert.equal((await snapshot(next, left.sessionId, left.cursor)).session.activeRun, null);
});

test('a stopped turn is taken up again without a message of the user', async (t) => {
  const f = await fixture(t);
  const client = await f.connect();
  const sessionId = await f.create(client);
  await client.request({ type: 'message.send', sessionId, text: '做到一半', scenario: 'tool' });
  const approval = await client.event('approval.requested');
  assert.ok(approval.type === 'session.event');
  const busy = await client.request({ type: 'run.continue', sessionId });
  assert.ok(busy.type === 'response' && !busy.ok && busy.code === 'run_active');
  await client.request({ type: 'run.cancel', sessionId, runId: approval.event.runId });
  await client.wait(
    (message) =>
      message.type === 'session.event' &&
      message.event.payload.type === 'run.status' &&
      message.event.payload.status === 'cancelled',
  );
  const resumed = await client.request({ type: 'run.continue', sessionId });
  assert.ok(resumed.type === 'response' && resumed.ok);
  const message = await client.wait(
    (item) =>
      item.type === 'session.event' &&
      item.event.payload.type === 'message.user' &&
      item.event.payload.continued === true,
  );
  assert.ok(message.type === 'session.event' && message.event.runId !== approval.event.runId);
});

test('a session runs on its own computer whichever sends to it; another one takes it over or forks it, with a directory there', async (t) => {
  const f = await fixture(t);
  const laptop = { id: randomUUID(), name: '笔记本' };
  const desk = await f.connect();
  const sessionId = await f.create(desk);
  const away = new Client(f.url, undefined, laptop);
  f.clients.push(away);
  const ready = await away.open();
  // Both computers are signed in at once, and each sees whose a session is.
  assert.ok(ready.type === 'ready');
  assert.deepEqual(ready.sessions[0]!.device, device);
  const send = (client: Client, id = sessionId) =>
    client.request({ type: 'message.send', sessionId: id, text: '继续', scenario: 'chat' });
  // Sent from the laptop, the message runs on the desk's computer, where the session is.
  const remote = await send(away);
  assert.ok(remote.type === 'response' && remote.ok);
  await desk.wait(
    (message) =>
      message.type === 'session.event' &&
      message.event.payload.type === 'run.status' &&
      message.event.payload.status === 'completed',
  );
  assert.deepEqual(f.server.store.get(sessionId).session.device, device);

  // A fork lands on the computer that asked, in the directory it names there; the original stays put.
  const forked = await away.request({
    type: 'session.fork',
    sessionId,
    title: '分叉',
    projectPath: 'E:\\笔记本\\项目',
  });
  assert.ok(forked.type === 'response' && forked.ok && forked.sessionId);
  const copy = f.server.store.get(forked.sessionId).session;
  assert.deepEqual([copy.device, copy.projectPath], [laptop, 'E:\\笔记本\\项目']);
  assert.deepEqual(f.server.store.get(sessionId).session.device, device);
  assert.ok((await send(away, copy.id)).type === 'response');

  // Naming a directory for it on this computer takes the session over, even the same path as before.
  const moved = await away.request({
    type: 'session.move',
    sessionId,
    projectPath: 'D:\\工作\\测试',
  });
  assert.ok(moved.type === 'response' && moved.ok);
  assert.deepEqual(f.server.store.get(sessionId).session.device, laptop);
  const accepted = await send(away);
  assert.ok(accepted.type === 'response' && accepted.ok);
  await away.wait(
    (message) =>
      message.type === 'session.event' &&
      message.event.sessionId === sessionId &&
      message.event.payload.type === 'run.status' &&
      message.event.payload.status === 'completed',
  );
  // Its computer gone, the session can only be read.
  desk.forgetDevices();
  away.send({ type: 'leave' });
  away.socket.terminate();
  const gone = await desk.wait(
    (message) => message.type === 'devices' && message.devices.length === 1,
  );
  assert.ok(gone.type === 'devices' && gone.devices[0]!.id === device.id);
  const back = await send(desk);
  assert.ok(back.type === 'response' && !back.ok && back.code === 'device_offline');
  assert.match(back.message ?? '', /笔记本/);
});

test('every window is told which computers are connected and whether commands reach them', async (t) => {
  const f = await fixture(t);
  const laptop = { id: randomUUID(), name: '笔记本' };
  const desk = await f.connect();
  const both = (message: ServerMessage) =>
    message.type === 'devices' && message.devices.length === 2;
  const away = await f.connect(laptop);
  const told = await desk.wait(both);
  assert.ok(told.type === 'devices');
  assert.deepEqual(
    told.devices.map(({ id, name, ready }) => [id, name, ready]).sort(),
    [
      [device.id, device.name, true],
      [laptop.id, laptop.name, true],
    ].sort(),
  );
  // A second window of a computer is not another computer.
  desk.forgetDevices();
  await f.connect();
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.ok(!desk.messages.some((message) => message.type === 'devices'));
  await away.wait(both);
  away.send({ type: 'leave' });
  away.socket.terminate();
  const left = await desk.wait((message) => message.type === 'devices');
  assert.ok(left.type === 'devices');
  assert.deepEqual(
    left.devices.map((item) => item.id),
    [device.id],
  );
});
test('a connection that never said which computer it is can look but not work', async (t) => {
  const f = await fixture(t);
  const sessionId = await f.create(await f.connect());
  const socket = new WebSocket(f.url.replace('http', 'ws') + '/ws');
  t.after(() => socket.terminate());
  const messages: ServerMessage[] = [];
  socket.on('message', (raw) => messages.push(JSON.parse(raw.toString())));
  await new Promise((resolve) => socket.once('open', resolve));
  socket.send(
    JSON.stringify({ type: 'auth', token, protocolVersion: PROTOCOL_VERSION, deviceName: '无名' }),
  );
  const requestId = randomUUID();
  socket.send(
    JSON.stringify({ type: 'message.send', requestId, sessionId, text: '你好', scenario: 'chat' }),
  );
  await until(() => messages.some((message) => message.type === 'response'), 'the response');
  assert.equal(messages[0]!.type, 'ready');
  const response = messages.find((message) => message.type === 'response');
  assert.ok(response?.type === 'response' && !response.ok && response.code === 'device_unknown');
});

test('session.mcp registers editor servers for a device session, not a server session', async (t) => {
  const f = await fixture(t);
  const owner = await f.connect();
  const sessionId = await f.create(owner);
  const registration = {
    type: 'session.mcp',
    sessionId,
    registrationId: randomUUID(),
    servers: ['editor'],
  };
  const current = await f.connect({ id: randomUUID(), name: 'Editor' });
  const accepted = await current.request(registration);
  assert.ok(accepted.type === 'response' && accepted.ok);
  assert.equal(accepted.sessionId, sessionId);
  const created = await current.request({ type: 'server.session.create', title: 'Server session' });
  assert.ok(created.type === 'response' && created.ok && created.sessionId);
  const denied = await current.request({ ...registration, sessionId: created.sessionId });
  assert.ok(denied.type === 'response' && !denied.ok);
  assert.equal(denied.code, 'mcp_server_session');
});

test('busy sessions, invalid history cursor and stale approval are rejected without effects', async (t) => {
  const f = await fixture(t);
  const client = await f.connect();
  const sessionId = await f.create(client);
  await client.request({ type: 'message.send', sessionId, text: '保持运行', scenario: 'tool' });
  const approval = await client.event('approval.requested');
  assert.ok(
    approval.type === 'session.event' && approval.event.payload.type === 'approval.requested',
  );
  const cases = [
    {
      command: { type: 'message.send', sessionId, text: '重复并发', scenario: 'chat' },
      code: 'run_active',
    },
    { command: { type: 'session.delete', sessionId }, code: 'run_active' },
    {
      command: { type: 'session.subscribe', sessionId, afterSequence: 99999 },
      code: 'invalid_cursor',
    },
    {
      command: {
        type: 'approval.reply',
        sessionId,
        runId: approval.event.runId,
        approvalId: randomUUID(),
        allowed: true,
      },
      code: 'approval_inactive',
    },
  ];
  const count = f.server.store.snapshot(sessionId).events.length;
  for (const { command, code } of cases) {
    const response = await client.request(command);
    assert.ok(response.type === 'response' && !response.ok && response.code === code);
  }
  assert.equal(f.server.store.snapshot(sessionId).events.length, count);
  assert.equal(f.server.store.get(sessionId).session.activeRun!.status, 'awaiting_approval');
});

test('duplicate message and create request IDs survive reconnect without replay', async (t) => {
  const f = await fixture(t);
  const client = await f.connect();
  const requestId = randomUUID();
  const create = { type: 'session.create', requestId, title: '幂等', projectPath: 'D:\\项目' };
  client.send(create);
  const created = await client.wait(
    (message) => message.type === 'response' && message.requestId === requestId,
  );
  assert.ok(created.type === 'response' && created.sessionId);
  const command = {
    type: 'message.send',
    requestId: randomUUID(),
    sessionId: created.sessionId,
    text: '只运行一次',
    scenario: 'chat',
  };
  client.send(command);
  client.send(command);
  await client.wait(
    (message) =>
      message.type === 'session.event' &&
      message.event.payload.type === 'run.status' &&
      message.event.payload.status === 'completed',
  );
  const count = f.server.store.snapshot(created.sessionId).events.length;
  const next = await f.connect();
  next.send(create);
  next.send(command);
  await next.wait(
    (message) => message.type === 'response' && message.requestId === command.requestId,
  );
  assert.equal(f.server.store.list().length, 1);
  assert.equal(f.server.store.snapshot(created.sessionId).events.length, count);
  next.send({ ...command, text: 'different' });
  const conflict = await next.wait(
    (message) => message.type === 'response' && message.requestId === command.requestId,
  );
  assert.ok(conflict.type === 'response' && !conflict.ok && conflict.code === 'request_conflict');
});

test('simulated upstream errors are terminal and session deletion removes history only', async (t) => {
  const f = await fixture(t);
  const client = await f.connect();
  const sessionId = await f.create(client);
  await client.request({ type: 'message.send', sessionId, text: '失败测试', scenario: 'error' });
  await client.event('run.error');
  await client.wait(
    (message) =>
      message.type === 'session.event' &&
      message.event.payload.type === 'run.status' &&
      message.event.payload.status === 'failed',
  );
  await client.request({ type: 'session.delete', sessionId });
  assert.equal(f.server.store.list().length, 0);
});

test('restart recovery closes interrupted tools and does not replay side effects', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'cc-desk-tunnel-recovery-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const store = new SessionStore(directory);
  const session = store.create(randomUUID(), '重启', 'D:\\项目', device);
  const runId = randomUUID();
  const toolId = randomUUID();
  const connectionId = randomUUID();
  store.append(session.id, runId, { type: 'run.status', status: 'running', connectionId });
  store.append(session.id, runId, {
    type: 'tool.requested',
    toolId,
    name: 'PowerShell',
    input: 'Get-Location',
    target: 'Windows (simulation)',
  });
  store.append(session.id, runId, {
    type: 'run.status',
    status: 'awaiting_approval',
    connectionId,
  });
  store.close();
  const restarted = new SessionStore(directory);
  const recovered = restarted.snapshot(session.id);
  restarted.close();
  assert.equal(recovered.session.activeRun, null);
  assert.ok(
    recovered.events.some(
      (event) => event.payload.type === 'tool.result' && event.payload.status === 'cancelled',
    ),
  );
  assert.equal(recovered.events.at(-1)?.payload.type, 'run.status');
  const second = new SessionStore(directory);
  assert.equal(second.snapshot(session.id).events.length, recovered.events.length);
  second.close();
});
test('native permission preference defaults to auto and persists; changing a running session is rejected', async (t) => {
  const f = await fixture(t);
  const client = await f.connect();
  const sessionId = await f.create(client);
  assert.equal(f.server.store.get(sessionId).session.permissionMode, 'auto');
  const response = await client.request({
    type: 'session.configure',
    sessionId,
    permissionMode: 'default',
  });
  assert.ok(response.type === 'response' && response.ok);
  const restored = new SessionStore(f.directory);
  assert.equal(restored.get(sessionId).session.permissionMode, 'default');
  restored.close();
  await client.request({ type: 'message.send', sessionId, text: '等待审批', scenario: 'tool' });
  await client.event('approval.requested');
  const busy = await client.request({
    type: 'session.configure',
    sessionId,
    permissionMode: 'auto',
  });
  assert.ok(busy.type === 'response' && !busy.ok && busy.code === 'run_active');
});

test("Claude's plan approved in a mode moves the session into it; only a plan's answer may carry one", async (t) => {
  const f = await fixture(t);
  const client = await f.connect();
  const sessionId = await f.create(client);
  const other = await f.create(client);
  // Claude goes into plan mode by itself: the session follows, remembering the mode it was in.
  await client.request({ type: 'message.send', sessionId, text: '做个计划', scenario: 'plan' });
  const asked = await client.event('approval.requested');
  assert.ok(asked.type === 'session.event' && asked.event.payload.type === 'approval.requested');
  assert.equal(f.server.store.get(sessionId).session.permissionMode, 'plan');
  assert.equal(f.server.store.get(sessionId).session.modeBeforePlan, 'auto');
  // An approval of anything else cannot change the mode by its answer.
  await client.request({ type: 'message.send', sessionId: other, text: '工具', scenario: 'tool' });
  const tool = await client.wait(
    (message) =>
      message.type === 'session.event' &&
      message.event.sessionId === other &&
      message.event.payload.type === 'approval.requested',
  );
  assert.ok(tool.type === 'session.event' && tool.event.payload.type === 'approval.requested');
  const refused = await client.request({
    type: 'approval.reply',
    sessionId: other,
    runId: tool.event.runId,
    approvalId: tool.event.payload.approvalId,
    allowed: true,
    plan: { mode: 'acceptEdits' },
  });
  assert.ok(refused.type === 'response' && !refused.ok && refused.code === 'approval_invalid');
  const approved = await client.request({
    type: 'approval.reply',
    sessionId,
    runId: asked.event.runId,
    approvalId: asked.event.payload.approvalId,
    allowed: true,
    plan: { mode: 'acceptEdits', edited: '# 改过的计划' },
  });
  assert.ok(approved.type === 'response' && approved.ok);
  const resolved = await client.event('approval.resolved');
  assert.ok(resolved.type === 'session.event');
  assert.deepEqual(resolved.event.payload, {
    type: 'approval.resolved',
    approvalId: asked.event.payload.approvalId,
    allowed: true,
    mode: 'acceptEdits',
    edited: true,
  });
  await client.wait(
    (message) =>
      message.type === 'session.updated' &&
      message.session.id === sessionId &&
      message.session.permissionMode === 'acceptEdits',
  );
  // Sent back, the plan leaves the session planning, and Claude reads why.
  await client.wait(
    (message) =>
      message.type === 'session.event' &&
      message.event.runId === asked.event.runId &&
      message.event.payload.type === 'run.status' &&
      message.event.payload.status === 'completed',
  );
  await client.request({ type: 'message.send', sessionId, text: '再计划', scenario: 'plan' });
  const again = await client.event('approval.requested');
  assert.ok(again.type === 'session.event' && again.event.payload.type === 'approval.requested');
  assert.equal(f.server.store.get(sessionId).session.modeBeforePlan, 'acceptEdits');
  const planTool = again.event.payload.toolId;
  await client.request({
    type: 'approval.reply',
    sessionId,
    runId: again.event.runId,
    approvalId: again.event.payload.approvalId,
    allowed: false,
    plan: { feedback: '先别动第二步' },
  });
  const result = await client.wait(
    (message) =>
      message.type === 'session.event' &&
      message.event.payload.type === 'tool.result' &&
      message.event.payload.toolId === planTool,
  );
  assert.ok(result.type === 'session.event' && result.event.payload.type === 'tool.result');
  assert.equal(result.event.payload.status, 'denied');
  assert.match(result.event.payload.output, /Their feedback:\n先别动第二步/);
  assert.equal(f.server.store.get(sessionId).session.permissionMode, 'plan');
  const restored = new SessionStore(f.directory);
  assert.equal(restored.get(sessionId).session.modeBeforePlan, 'acceptEdits');
  restored.close();
});

test('session directory does not push history; switching subscribes to only the current session', async (t) => {
  const f = await fixture(t);
  const owner = await f.connect();
  const first = await f.create(owner);
  const second = await f.create(owner);
  const observer = await f.connect();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(!observer.messages.some((message) => message.type === 'session.snapshot'));
  await observer.request({ type: 'session.subscribe', sessionId: first });
  const snapshot = await observer.wait((message) => message.type === 'session.snapshot');
  assert.ok(snapshot.type === 'session.snapshot' && snapshot.mode === 'replace');
  await observer.request({ type: 'session.subscribe', sessionId: second });
  await observer.wait((message) => message.type === 'session.snapshot');
  await owner.request({
    type: 'message.send',
    sessionId: first,
    text: '背景内容',
    scenario: 'chat',
  });
  await owner.wait(
    (message) =>
      message.type === 'session.event' &&
      message.event.payload.type === 'run.status' &&
      message.event.payload.status === 'completed',
  );
  assert.ok(
    !observer.messages.some(
      (message) => message.type === 'session.event' && message.event.sessionId === first,
    ),
  );
  assert.ok(
    observer.messages.some(
      (message) => message.type === 'session.updated' && message.session.id === first,
    ),
  );
});

test('a new session offers the models Claude Code last gave in any session, without counting as use', async (t) => {
  const f = await fixture(t);
  const client = await f.connect();
  const first = await f.create(client);
  const read = (sessionId: string) =>
    f.server.store
      .snapshot(sessionId)
      .events.filter((event) => event.payload.type === 'native.capabilities')
      .map((event) => event.payload);
  // Nothing has been read yet: a new session holds no reading.
  assert.deepEqual(read(first), []);
  const capabilities = {
    type: 'native.capabilities' as const,
    models: [
      {
        value: 'default',
        displayName: 'Default',
        description: '推荐',
        source: 'native' as const,
        supportedEffortLevels: [],
      },
    ],
    commands: [],
    account: {},
  };
  f.server.store.append(first, randomUUID(), capabilities);
  const second = await f.create(client);
  assert.deepEqual(read(second), [capabilities]);
  const { session } = f.server.store.get(second);
  assert.equal(session.updatedAt, session.createdAt);
});

test('history is identical with negotiated compression and without compression', async (t) => {
  const f = await fixture(t);
  const owner = await f.connect();
  const sessionId = await f.create(owner);
  f.server.store.append(sessionId, randomUUID(), {
    type: 'text.delta',
    messageId: randomUUID(),
    text: '中文历史🙂\n'.repeat(10000),
  });
  const expected = f.server.store.snapshot(sessionId).events;
  for (const compression of [true, false]) {
    const client = new Client(f.url, undefined, device, compression);
    f.clients.push(client);
    await client.open();
    assert.equal(client.socket.extensions, compression ? 'permessage-deflate' : '');
    const requestId = randomUUID();
    client.send({ type: 'session.subscribe', sessionId, requestId });
    const parts: string[] = [];
    for (;;) {
      const part = await client.wait((message) => message.type === 'session.history.part');
      assert.ok(part.type === 'session.history.part');
      parts.push(part.data);
      // An unrelated reply must get through before the receiver asks for another part.
      if (parts.length === 1) {
        const usage = await client.request({ type: 'usage.summary' });
        assert.ok(usage.type === 'response' && usage.ok);
      }
      client.send({ type: 'session.history.next', requestId });
      if (part.last) break;
    }
    const response = await client.wait(
      (message) => message.type === 'response' && message.requestId === requestId,
    );
    assert.ok(response.type === 'response' && response.ok);
    const snapshot = serverMessageSchema.parse(JSON.parse(parts.join(''))[0]);
    assert.ok(snapshot.type === 'session.snapshot');
    assert.deepEqual(snapshot.events, expected);
  }
});

test('native model, effort and plan preferences persist while offline compact is rejected', async (t) => {
  const f = await fixture(t);
  const client = await f.connect();
  const sessionId = await f.create(client);
  const response = await client.request({
    type: 'session.configure',
    sessionId,
    permissionMode: 'plan',
    model: 'deepseek-chat',
    effort: 'high',
  });
  assert.ok(response.type === 'response' && response.ok);
  const settings = f.server.store.get(sessionId).session;
  assert.equal(settings.model, 'deepseek-chat');
  assert.equal(settings.effort, 'high');
  assert.equal(settings.permissionMode, 'plan');
  const unavailable = await client.request({ type: 'session.compact', sessionId });
  assert.ok(
    unavailable.type === 'response' && !unavailable.ok && unavailable.code === 'native_unavailable',
  );
  await client.request({
    type: 'session.configure',
    sessionId,
    permissionMode: 'auto',
    model: null,
    effort: null,
  });
  assert.equal(f.server.store.get(sessionId).session.model, null);
  assert.equal(f.server.store.get(sessionId).session.effort, null);
});

test('renaming persists, duplicate asynchronous requests are deduped and running sessions cannot be renamed', async (t) => {
  const f = await fixture(t);
  const client = await f.connect();
  const sessionId = await f.create(client);
  const command = { type: 'session.rename', requestId: randomUUID(), sessionId, title: '重命名后' };
  client.send(command);
  client.send(command);
  for (let index = 0; index < 2; index++) {
    const response = await client.wait(
      (message) => message.type === 'response' && message.requestId === command.requestId,
    );
    assert.ok(response.type === 'response' && response.ok);
  }
  assert.equal(f.server.store.get(sessionId).session.title, '重命名后');
  await client.request({ type: 'message.send', sessionId, text: '等待审批', scenario: 'tool' });
  await client.event('approval.requested');
  const busy = await client.request({ type: 'session.rename', sessionId, title: '不能改名' });
  assert.ok(busy.type === 'response' && !busy.ok && busy.code === 'run_active');
});

test('forking copies a session whole or up to a message, and leaves the original alone', async (t) => {
  const f = await fixture(t);
  const client = await f.connect();
  const sessionId = await f.create(client);
  const texts = ['第一问', '第二问', '第三问'];
  const ids: string[] = [];
  const completed = (id: string) =>
    client.wait(
      (message) =>
        message.type === 'session.event' &&
        message.event.sessionId === id &&
        message.event.payload.type === 'run.status' &&
        message.event.payload.status === 'completed',
    );
  for (const text of texts) {
    const requestId = randomUUID();
    ids.push(requestId);
    client.send({ type: 'message.send', requestId, sessionId, text, scenario: 'chat' });
    await completed(sessionId);
  }
  const questions = (id: string) =>
    f.server.store
      .get(id)
      .events.flatMap((event) =>
        event.payload.type === 'message.user' ? [event.payload.text] : [],
      );
  const original = f.server.store.get(sessionId).events.length;
  // The client names the copy.
  const command = { type: 'session.fork', requestId: randomUUID(), sessionId, title: '副本' };
  client.send(command);
  client.send(command);
  const copies = new Set<string>();
  for (let index = 0; index < 2; index++) {
    const response = await client.wait(
      (message) => message.type === 'response' && message.requestId === command.requestId,
    );
    assert.ok(response.type === 'response' && response.ok && response.sessionId);
    copies.add(response.sessionId);
  }
  assert.equal(copies.size, 1);
  const [whole] = [...copies];
  assert.notEqual(whole, sessionId);
  assert.deepEqual(questions(whole!), texts);
  const copy = f.server.store.get(whole!);
  assert.equal(copy.session.title, '副本');
  assert.equal(copy.session.projectPath, f.server.store.get(sessionId).session.projectPath);
  assert.ok(
    copy.events.every((event, index) => event.sessionId === whole && event.sequence === index + 1),
  );
  const fork = { type: 'session.fork', sessionId, title: '分叉' } as const;
  const cut = await client.request({ ...fork, beforeMessageId: ids[2] });
  assert.ok(cut.type === 'response' && cut.ok && cut.sessionId);
  assert.deepEqual(questions(cut.sessionId), texts.slice(0, 2));
  assert.equal(f.server.store.get(cut.sessionId).session.activeRun, null);
  const first = await client.request({ ...fork, beforeMessageId: ids[0] });
  assert.ok(first.type === 'response' && first.ok && first.sessionId);
  assert.equal(f.server.store.get(first.sessionId).events.length, 0);
  // The fork continues on its own.
  await client.request({
    type: 'message.send',
    sessionId: cut.sessionId,
    text: '另一条路',
    scenario: 'chat',
  });
  await completed(cut.sessionId);
  assert.deepEqual(questions(cut.sessionId), [...texts.slice(0, 2), '另一条路']);
  assert.equal(f.server.store.get(sessionId).events.length, original);
  const missing = await client.request({ ...fork, beforeMessageId: randomUUID() });
  assert.ok(missing.type === 'response' && !missing.ok && missing.code === 'not_found');
  await client.request({ type: 'message.send', sessionId, text: '等待审批', scenario: 'tool' });
  await client.event('approval.requested');
  const busy = await client.request(fork);
  assert.ok(busy.type === 'response' && !busy.ok && busy.code === 'run_active');
});

test('offline mode cannot open a native terminal or accept unauthenticated terminal controls', async (t) => {
  const f = await fixture(t);
  const client = await f.connect();
  const sessionId = await f.create(client);
  const result = await client.request({ type: 'terminal.open', sessionId, cols: 80, rows: 24 });
  assert.ok(result.type === 'response' && !result.ok && result.code === 'native_unavailable');
  client.send({ type: 'terminal.input', sessionId, terminalId: randomUUID(), data: '/config\r' });
  const error = await client.wait((message) => message.type === 'connection.error');
  assert.ok(error.type === 'connection.error' && error.code === 'terminal_inactive');
});

test('restart distinguishes a local send from one already handed to the SDK and never queues them again', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'cc-desk-tunnel-input-recovery-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const store = new SessionStore(directory);
  const session = store.create(randomUUID(), '消息恢复', 'D:\\项目', device);
  const runId = randomUUID(),
    connectionId = randomUUID();
  const ids = [randomUUID(), randomUUID(), randomUUID()];
  store.append(session.id, runId, { type: 'run.status', status: 'running', connectionId });
  ids.forEach((messageId, index) => {
    store.append(session.id, runId, {
      type: 'message.user',
      messageId,
      text: '补充',
      scenario: 'chat',
    });
    store.append(session.id, runId, {
      type: 'message.delivery',
      messageId,
      status: index === 0 ? 'submitted' : index === 1 ? 'queued' : 'received',
    });
  });
  store.close();
  const restarted = new SessionStore(directory);
  const events = restarted.snapshot(session.id).events;
  assert.deepEqual(
    events
      .filter((event) => event.payload.type === 'message.delivery')
      .slice(-2)
      .map((event) => event.payload),
    [
      { type: 'message.delivery', messageId: ids[0], status: 'not_sent' },
      { type: 'message.delivery', messageId: ids[1], status: 'unconfirmed' },
    ],
  );
  assert.equal(restarted.get(session.id).session.activeRun, null);
  const count = events.length;
  restarted.close();
  const second = new SessionStore(directory);
  assert.equal(second.snapshot(session.id).events.length, count);
  second.close();
});

test('native titles update only automatic names; a user rename remains authoritative', async (t) => {
  const f = await fixture(t);
  const requestId = randomUUID();
  const automatic = f.server.store.create(requestId, '新会话', 'D:\\项目', device, false, true);
  assert.equal(automatic.autoTitle, true);
  f.server.store.renameNative(automatic.id, '原生标题');
  // A request sent again is the same one, though its placeholder may be another language's by then.
  assert.equal(
    f.server.store.create(requestId, 'New session', 'D:\\项目', device, false, true).id,
    automatic.id,
  );
  assert.throws(() => f.server.store.create(requestId, '不同请求', 'D:\\项目', device), {
    code: 'request_conflict',
  });
  f.server.store.rename(automatic.id, '用户标题');
  assert.equal(f.server.store.get(automatic.id).session.autoTitle, false);
});

test('a service that follows no releases says so and reports its version at sign-in', async (t) => {
  const f = await fixture(t);
  const client = new Client(f.url);
  f.clients.push(client);
  const ready = await client.open();
  assert.ok(ready.type === 'ready' && ready.version === serviceVersion() && !ready.update);
  const response = await client.request({ type: 'service.update.check' });
  assert.ok(
    response.type === 'response' && !response.ok && response.code === 'updates_unavailable',
  );
});

test('the newest client installer is announced on sign-in and downloads only with the token', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'cc-desk-tunnel-test-'));
  mkdirSync(join(directory, 'client'));
  writeFileSync(join(directory, 'client', 'CC-Desk-Tunnel-Setup-0.9.0-x64.exe'), 'old');
  writeFileSync(
    join(directory, 'client', 'CC-Desk-Tunnel-Setup-0.10.1-x64.exe'),
    'installer bytes',
  );
  writeFileSync(join(directory, 'client', 'notes.txt'), 'ignored');
  const server = createProxyServer({ token, dataDir: directory });
  const url = await server.listen(0);
  const client = new Client(url);
  t.after(async () => {
    client.socket.terminate();
    await server.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const ready = await client.open();
  assert.ok(ready.type === 'ready' && ready.client);
  assert.equal(ready.client.version, '0.10.1');
  assert.equal(ready.client.sha256, createHash('sha256').update('installer bytes').digest('hex'));
  assert.equal((await fetch(`${url}/client/installer`)).status, 401);
  assert.equal(
    (await fetch(`${url}/client/installer`, { headers: { Authorization: 'Bearer wrong' } })).status,
    401,
  );
  const download = await fetch(`${url}/client/installer`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  assert.equal(download.status, 200);
  assert.equal(await download.text(), 'installer bytes');
});

test('a project moves to another folder of its computer with all its sessions, and every window hears of each', async (t) => {
  const f = await fixture(t);
  const desk = await f.connect();
  const watcher = await f.connect();
  const ids = [await f.create(desk), await f.create(desk)];
  const moved = await desk.request({
    type: 'project.move',
    from: 'd:/工作/测试/',
    to: 'E:\\新家\\测试',
  });
  assert.ok(moved.type === 'response' && moved.ok);
  for (const id of ids) {
    assert.equal(f.server.store.get(id).session.projectPath, 'E:\\新家\\测试');
    await watcher.wait(
      (message) =>
        message.type === 'session.updated' &&
        message.session.id === id &&
        message.session.projectPath === 'E:\\新家\\测试',
    );
  }
  // A session made in the new folder joins the project's directory.
  const next = await desk.request({
    type: 'session.create',
    title: '新会话',
    projectPath: 'E:\\新家\\测试',
  });
  assert.ok(next.type === 'response' && next.sessionId);
  assert.equal(
    f.server.store.get(next.sessionId).session.nativeRoot,
    f.server.store.get(ids[0]!).session.nativeRoot,
  );
});

test('the idle compaction setting is read, changed for every window and kept with the sessions', async (t) => {
  const f = await fixture(t);
  const client = await f.connect();
  const other = await f.connect({ id: randomUUID(), name: '另一台' });
  await client.request({ type: 'compaction.get' });
  const read = await client.wait((message) => message.type === 'compaction.state');
  assert.ok(read.type === 'compaction.state');
  assert.deepEqual(read.values, { enabled: false, afterMinutes: 50, minTokens: 100_000 });
  const changed = await client.request({
    type: 'compaction.update',
    values: { enabled: true, minTokens: 150_000 },
  });
  assert.ok(changed.type === 'response' && changed.ok);
  const told = await other.wait((message) => message.type === 'compaction.state');
  assert.ok(told.type === 'compaction.state');
  assert.deepEqual(told.values, { enabled: true, afterMinutes: 50, minTokens: 150_000 });
  // Past the hour the cache has lapsed: refused, and nothing changes.
  const refused = randomUUID();
  other.send({ type: 'compaction.update', requestId: refused, values: { afterMinutes: 60 } });
  const answer = await other.wait(
    (message) => message.type === 'response' && message.requestId === refused,
  );
  assert.ok(answer.type === 'response' && !answer.ok && answer.code === 'invalid_command');
  // Kept with the sessions, for the service as it starts again.
  assert.equal(readIdleCompaction(f.directory).minTokens, 150_000);
});

test('an upgrade is held back only by what is at work, and says what that is', () => {
  const now = new Date().toISOString();
  const session = (title: string, activeRun: Session['activeRun']): Session => ({
    id: randomUUID(),
    title,
    autoTitle: false,
    projectPath: 'D:\\项目',
    permissionMode: 'default',
    model: null,
    effort: null,
    createdAt: now,
    updatedAt: now,
    activeRun,
  });
  const run = { id: randomUUID(), connectionId: randomUUID(), status: 'running' as const };
  const resting = [
    session('空闲', null),
    session('终端开着', { ...run, surface: 'terminal', activity: 'idle' }),
    session('等后台任务', { ...run, waiting: 'background' }),
  ];
  assert.equal(upgradeHeld(resting, false, false), null);
  const held = upgradeHeld(
    [
      ...resting,
      session('在回答', run),
      session('终端在跑', { ...run, surface: 'terminal', activity: 'working' }),
    ],
    false,
    false,
  );
  const text = (words: ReturnType<typeof upgradeHeld>) => (words ? zhOf(words) : '');
  assert.equal(
    text(held),
    '「在回答」「终端在跑」正在运行。升级会重启服务端并中断它们：等结束后再升级，或选择强行升级。',
  );
  const many = Array.from({ length: 5 }, (_, index) => session(`会话${index}`, run));
  assert.equal(
    text(upgradeHeld(many, false, false)),
    '「会话0」「会话1」「会话2」 等 5 个会话正在运行。升级会重启服务端并中断它们：等结束后再升级，或选择强行升级。',
  );
  assert.equal(
    text(upgradeHeld([], true, true)),
    '有会话正在移动或修改，Claude 账号正在登录。升级会重启服务端并中断它们：等结束后再升级，或选择强行升级。',
  );
});

test('the projects are kept by the service, told to every window, and named or removed from any', async (t) => {
  const f = await fixture(t);
  const laptop = { id: randomUUID(), name: '笔记本' };
  const desk = await f.connect();
  let away = await f.connect(laptop);
  const told = async (client: Client, check: (list: Project[]) => boolean) => {
    const message = await client.wait((item) => item.type === 'projects' && check(item.projects));
    assert.ok(message.type === 'projects');
    return message.projects;
  };
  // Added on the laptop, as the laptop's, and every window is told; adding it again changes nothing.
  for (let time = 0; time < 2; time++) {
    const added = await away.request({ type: 'project.add', path: 'E:\\笔记本\\项目' });
    assert.ok(added.type === 'response' && added.ok);
  }
  const list = await told(desk, (projects) => projects.length === 1);
  assert.deepEqual(
    list.map(({ device, path, name }) => [device, path, name]),
    [[laptop, 'E:\\笔记本\\项目', undefined]],
  );
  // Its sessions work in the directory it names on the service.
  const made = await away.request({
    type: 'session.create',
    title: '在笔记本上',
    projectPath: 'e:/笔记本/项目',
  });
  assert.ok(made.type === 'response' && made.sessionId);
  assert.equal(f.server.store.get(made.sessionId).session.nativeRoot, list[0].root);
  // Named from the desk, and an empty name gives it back the folder's.
  const renamed = await desk.request({
    type: 'project.rename',
    deviceId: laptop.id,
    path: 'e:\\笔记本\\项目',
    name: '笔记',
  });
  assert.ok(renamed.type === 'response' && renamed.ok);
  await told(away, (projects) => projects[0]?.name === '笔记');
  await desk.request({
    type: 'project.rename',
    deviceId: laptop.id,
    path: 'E:\\笔记本\\项目',
    name: '',
  });
  await told(away, (projects) => projects.length === 1 && !projects[0].name);
  // A computer that signs in under another name has its projects follow; one that is gone still has them, and a
  // window that signs in is told them.
  away.send({ type: 'leave' });
  away.socket.terminate();
  away = await f.connect({ ...laptop, name: '新笔记本' });
  await told(desk, (projects) => projects[0]?.device.name === '新笔记本');
  away.send({ type: 'leave' });
  away.socket.terminate();
  const late = new Client(f.url);
  f.clients.push(late);
  const ready = await late.open();
  assert.ok(ready.type === 'ready');
  assert.deepEqual(
    ready.projects.map(({ device, path }) => [device.name, path]),
    [['新笔记本', 'E:\\笔记本\\项目']],
  );
  // Removed from the desk while the laptop is away: its session stays where it is, a plain one now.
  const removed = await desk.request({
    type: 'project.remove',
    deviceId: laptop.id,
    path: 'E:\\笔记本\\项目',
  });
  assert.ok(removed.type === 'response' && removed.ok);
  await told(desk, (projects) => projects.length === 0);
  assert.equal(f.server.store.get(made.sessionId).session.projectPath, 'e:/笔记本/项目');
  const missing = await desk.request({
    type: 'project.remove',
    deviceId: laptop.id,
    path: 'E:\\笔记本\\项目',
  });
  assert.ok(missing.type === 'response' && !missing.ok && missing.code === 'not_found');
  // Made a project again, it has the directory it had, and with it what Claude Code kept there.
  away = await f.connect(laptop);
  await away.request({ type: 'project.add', path: 'E:\\笔记本\\项目', name: '回来了' });
  const back = await told(desk, (projects) => projects[0]?.name === '回来了');
  assert.deepEqual([back.length, back[0].root], [1, list[0].root]);
});

test('computers report their projects’ remotes; the same one shares a memory, which the user links, unlinks and picks for a session', async (t) => {
  const f = await fixture(t);
  const laptop = { id: randomUUID(), name: '笔记本' };
  const desk = await f.connect();
  const away = await f.connect(laptop);
  const told = async (check: (list: Project[]) => boolean) => {
    const message = await desk.wait((item) => item.type === 'projects' && check(item.projects));
    assert.ok(message.type === 'projects');
    return message.projects;
  };
  await desk.request({ type: 'project.add', path: 'D:\\项目' });
  await away.request({ type: 'project.add', path: '/home/me/项目' });
  await away.request({ type: 'project.add', path: '/home/me/其他' });
  // Read again by the service: the user and password never count.
  desk.send({
    type: 'project.remotes',
    remotes: [{ path: 'D:\\项目', remote: 'https://me:secret@github.com/me/app.git' }],
  });
  away.send({
    type: 'project.remotes',
    remotes: [
      // As the clients send it: normalized on the computer.
      { path: '/home/me/项目', remote: 'github.com/me/app' },
      { path: '/home/me/其他', remote: null },
      // Not a project of this computer: left alone.
      { path: 'D:\\项目', remote: 'git@github.com:me/else' },
    ],
  });
  const shared = await told(
    (projects) => projects.filter((project) => project.memory).length === 2,
  );
  const [mine, theirs, other] = ['D:\\项目', '/home/me/项目', '/home/me/其他'].map((path) =>
    shared.find((project) => project.path === path)!,
  );
  assert.equal(mine.remote, 'github.com/me/app');
  assert.equal(mine.memory?.group, theirs.memory?.group);
  assert.equal(other.memory, undefined);
  // Unlinked from the desk, and linked again to another project of the laptop's, away or not.
  const unlinked = await desk.request({ type: 'project.memory.unlink', path: 'D:\\项目' });
  assert.ok(unlinked.type === 'response' && unlinked.ok);
  await told((projects) =>
    projects.some((project) => project.path === 'D:\\项目' && project.memory?.manual),
  );
  const linked = await desk.request({
    type: 'project.memory.link',
    path: 'D:\\项目',
    to: { deviceId: laptop.id, path: '/home/me/其他' },
  });
  assert.ok(linked.type === 'response' && linked.ok);
  const relinked = await told((projects) =>
    projects.some((project) => project.path === '/home/me/其他' && project.memory),
  );
  assert.equal(
    relinked.find((project) => project.path === 'D:\\项目')?.memory?.group,
    relinked.find((project) => project.path === '/home/me/其他')?.memory?.group,
  );
  // A session picks another project's memory, and every window hears of it.
  const made = await desk.request({
    type: 'session.create',
    title: '会话',
    projectPath: 'E:\\别处',
    plain: true,
  });
  assert.ok(made.type === 'response' && made.sessionId);
  const chosen = await desk.request({
    type: 'session.memory',
    sessionId: made.sessionId,
    project: { deviceId: laptop.id, path: '/home/me/项目' },
  });
  assert.ok(chosen.type === 'response' && chosen.ok);
  const heard = await away.wait(
    (item) =>
      item.type === 'session.updated' &&
      item.session.id === made.sessionId &&
      !!item.session.memory,
  );
  assert.ok(heard.type === 'session.updated');
  assert.deepEqual(heard.session.memory, { device: laptop.id, path: '/home/me/项目' });
  assert.equal(f.server.store.memoryOf(heard.session)?.shared, true);
});

test('a session is started on or moved to a project of another connected computer, and nowhere else', async (t) => {
  const f = await fixture(t);
  const laptop = { id: randomUUID(), name: '笔记本' };
  const desk = await f.connect();
  const away = await f.connect(laptop);
  const said = await away.request({ type: 'project.add', path: 'E:\\笔记本\\项目' });
  assert.ok(said.type === 'response' && said.ok);
  // Started from the desk, the session is the laptop's.
  const made = await desk.request({
    type: 'session.create',
    title: '在笔记本上',
    projectPath: 'e:\\笔记本\\项目',
    deviceId: laptop.id,
  });
  assert.ok(made.type === 'response' && made.ok && made.sessionId);
  const there = f.server.store.get(made.sessionId).session;
  assert.deepEqual([there.device, there.projectPath], [laptop, 'e:\\笔记本\\项目']);
  // Not in a folder that is no project there.
  const unknown = await desk.request({
    type: 'session.create',
    title: '别处',
    projectPath: 'E:\\别处',
    deviceId: laptop.id,
  });
  assert.ok(unknown.type === 'response' && !unknown.ok && unknown.code === 'unknown_project');
  // A session of the desk moves there too.
  const own = await desk.request({
    type: 'session.create',
    title: '本机',
    projectPath: 'D:\\工作\\测试',
  });
  assert.ok(own.type === 'response' && own.sessionId);
  const moved = await desk.request({
    type: 'session.move',
    sessionId: own.sessionId,
    projectPath: 'E:\\笔记本\\项目',
    deviceId: laptop.id,
  });
  assert.ok(moved.type === 'response' && moved.ok);
  assert.deepEqual(f.server.store.get(own.sessionId).session.device, laptop);
  // Not to a computer that is gone.
  desk.forgetDevices();
  away.send({ type: 'leave' });
  away.socket.terminate();
  await desk.wait((message) => message.type === 'devices' && message.devices.length === 1);
  const gone = await desk.request({
    type: 'session.create',
    title: '不在了',
    projectPath: 'E:\\笔记本\\项目',
    deviceId: laptop.id,
  });
  assert.ok(gone.type === 'response' && !gone.ok && gone.code === 'device_offline');
});

test('the quota is the account’s: a new connection is handed what the service holds, and every connection hears each change', async (t) => {
  const f = await fixture(t);
  quotas.clear();
  t.after(() => quotas.clear());
  const first = await f.connect();
  const resetsAt = new Date(Date.now() + 3600_000).toISOString();
  const used = (message: ServerMessage) =>
    message.type === 'quota' ? message.rateLimits?.windows[0]?.utilization : undefined;
  quotas.observeTerminal([{ name: 'five_hour', utilization: 12, resetsAt }]);
  assert.equal(used(await first.wait((message) => message.type === 'quota')), 12);
  const late = new Client(f.url, undefined, { id: randomUUID(), name: '另一台' });
  f.clients.push(late);
  const ready = await late.open();
  assert.ok(ready.type === 'ready');
  assert.equal(ready.quota?.rateLimits?.windows[0]?.utilization, 12);
  quotas.observeTerminal([{ name: 'five_hour', utilization: 13, resetsAt }]);
  for (const client of [first, late])
    assert.equal(used(await client.wait((message) => message.type === 'quota')), 13);
});

test('clients connected before the installer for clients has arrived are told of it once it has', async (t) => {
  const version = serviceVersion();
  const name = `CC-Desk-Tunnel-Setup-${version}-x64.exe`;
  const installer = Buffer.alloc(5000, 7);
  const sha256 = createHash('sha256').update(installer).digest('hex');
  // The release page holds the installer back until the client has connected.
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  const page = createHttpServer((request, response) => {
    const base = `http://127.0.0.1:${(page.address() as AddressInfo).port}`;
    if (request.url === `/repos/owner/name/releases/tags/v${version}`)
      response.end(
        JSON.stringify({
          assets: [
            { name: 'release.json', url: `${base}/assets/1` },
            { name, url: `${base}/assets/2` },
          ],
        }),
      );
    else if (request.url === '/assets/1')
      response.end(JSON.stringify({ version, files: [{ name, size: installer.length, sha256 }] }));
    else if (request.url === '/assets/2') void held.then(() => response.end(installer));
    else response.writeHead(404).end();
  });
  await new Promise<void>((resolve) => page.listen(0, '127.0.0.1', resolve));
  const directory = mkdtempSync(join(tmpdir(), 'cc-desk-tunnel-test-'));
  const server = createProxyServer({
    token,
    dataDir: directory,
    updates: {
      repository: 'owner/name',
      api: `http://127.0.0.1:${(page.address() as AddressInfo).port}`,
      restart: () => undefined,
    },
  });
  const client = new Client(await server.listen(0));
  t.after(async () => {
    client.socket.terminate();
    await server.close();
    page.closeAllConnections();
    page.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const ready = await client.open();
  assert.ok(ready.type === 'ready' && ready.client === undefined);
  release();
  const told = await client.wait(
    (message) => message.type === 'service.update' && !!message.client,
  );
  assert.deepEqual(told.type === 'service.update' && told.client, {
    version,
    size: installer.length,
    sha256,
  });
});

async function queueAtQuestion(t: TestContext) {
  const { server, connect, create } = await fixture(t);
  const client = await connect();
  const sessionId = await create(client);
  const send = async (command: object) => {
    const response = await client.request({ ...command, sessionId });
    assert.ok(response.type === 'response' && response.ok, JSON.stringify(response));
  };
  await send({ type: 'message.send', text: 'first', scenario: 'question' });
  const asked = await client.event('approval.requested');
  assert.ok(asked.type === 'session.event' && asked.event.payload.type === 'approval.requested');
  return {
    client,
    sessionId,
    send,
    connect,
    store: server.store,
    runId: asked.event.runId,
    approvalId: asked.event.payload.approvalId,
  };
}

function completed(client: Client, runId: string) {
  return client.wait(
    (message) =>
      message.type === 'session.event' &&
      message.event.runId === runId &&
      message.event.payload.type === 'run.status' &&
      message.event.payload.status === 'completed',
  );
}

test('queued messages and compaction each start a separate turn in order', async (t) => {
  const { client, sessionId, send, connect, store, runId, approvalId } = await queueAtQuestion(t);
  const ids = [randomUUID(), randomUUID(), randomUUID()];
  const entries = [{ text: 'second' }, { text: 'third' }, { compact: true }];
  for (const [i, entry] of entries.entries())
    await send({ type: 'queue.add', itemId: ids[i], ...entry });
  await send({ type: 'queue.add', itemId: ids[0], ...entries[0] });
  const observer = await connect();
  await observer.request({ type: 'session.subscribe', sessionId });
  const snapshot = observer.messages.findIndex((message) => message.type === 'session.snapshot');
  const shared = observer.messages[snapshot + 1];
  assert.ok(snapshot >= 0 && shared?.type === 'session.queue');
  assert.deepEqual(
    shared.queue.items.map((item) => item.id),
    ids,
  );

  await send({ type: 'approval.reply', runId, approvalId, allowed: false });
  const compact = await client.event('native.compact');
  assert.ok(compact.type === 'session.event');
  await completed(client, compact.event.runId);
  await observer.wait((message) => message.type === 'session.queue' && !message.queue.items.length);
  const turns = store
    .get(sessionId)
    .events.filter(
      ({ payload }) =>
        payload.type === 'message.user' ||
        (payload.type === 'run.status' && payload.status === 'completed'),
    );
  assert.deepEqual(
    turns.map(({ payload }) => (payload.type === 'message.user' ? payload.text : 'end')),
    ['first', 'end', 'second', 'end', 'third', 'end', '/compact', 'end'],
  );
  assert.equal(new Set(turns.map((event) => event.runId)).size, 4);
  assert.deepEqual(store.queue(sessionId), { paused: false, items: [] });
});

test('stopping pauses queued messages until explicitly resumed', async (t) => {
  const { client, sessionId, send, store, runId } = await queueAtQuestion(t);
  const itemId = randomUUID();
  await send({ type: 'queue.add', itemId, text: 'later' });
  const now = await client.request({ type: 'queue.send', sessionId, itemId });
  assert.ok(now.type === 'response' && !now.ok && now.code === 'run_active');
  assert.equal(store.queue(sessionId).paused, false);
  await send({ type: 'run.cancel', runId });
  // Pause at the stop itself. With a pending follow-up the CLI may go on to complete successfully.
  const first = await client.wait(
    (message) =>
      (message.type === 'session.queue' && message.queue.paused) ||
      (message.type === 'session.event' &&
        message.event.payload.type === 'run.status' &&
        message.event.payload.status === 'cancelled'),
  );
  assert.equal(first.type, 'session.queue');
  await send({ type: 'run.continue' });
  const continued = store
    .get(sessionId)
    .events.findLast((event) => event.payload.type === 'message.user')!;
  await completed(client, continued.runId);
  assert.ok(store.queue(sessionId).paused);
  assert.equal(store.userMessage(sessionId, itemId), undefined);
  await send({ type: 'queue.resume' });
  const sent = store.userMessage(sessionId, itemId);
  assert.ok(sent);
  await completed(client, sent.runId);
  assert.deepEqual(store.queue(sessionId), { paused: false, items: [] });
});

test('the service’s identity is kept with its data and told to every window, and can be taken away', async (t) => {
  const f = await fixture(t);
  const one = await f.connect();
  const two = await f.connect();
  const told = (client: Client, identity: unknown) =>
    client.wait(
      (message) =>
        message.type === 'identity.state' &&
        JSON.stringify(message.identity) === JSON.stringify(identity),
    );
  const identity = { name: 'M2-开发', color: 'green', mark: '🌿' };
  one.send({ type: 'identity.update', requestId: randomUUID(), identity });
  await told(two, identity);
  assert.deepEqual(JSON.parse(readFileSync(join(f.directory, 'identity.json'), 'utf8')), identity);
  const late = new Client(f.url);
  f.clients.push(late);
  const ready = await late.open();
  assert.deepEqual(ready.type === 'ready' && ready.identity, identity);
  // A mark of more than two letters is refused, and nothing changes.
  const refused = await one.request({
    type: 'identity.update',
    identity: { ...identity, mark: 'ABC' },
  });
  assert.ok(refused.type === 'response' && !refused.ok);
  one.send({ type: 'identity.update', requestId: randomUUID(), identity: null });
  await told(late, null);
  assert.equal(existsSync(join(f.directory, 'identity.json')), false);
});

test('a computer the user names is called so in every window, its own name beside, and keeps its host name for sessions', async (t) => {
  const f = await fixture(t);
  const ok = (message: ServerMessage) => message.type === 'response' && message.ok;
  const laptop = { id: randomUUID(), name: 'LAPTOP-7Q2' };
  const desk = await f.connect();
  let away = await f.connect(laptop);
  assert.ok(ok(await away.request({ type: 'project.add', path: 'E:\\work' })));
  const listed = async (
    client: Client,
    check: (entry: Extract<ServerMessage, { type: 'devices' }>['devices'][number]) => boolean,
  ) => {
    const message = await client.wait(
      (item) =>
        item.type === 'devices' &&
        item.devices.some((entry) => entry.id === laptop.id && check(entry)),
    );
    assert.ok(message.type === 'devices');
    return message.devices.find((entry) => entry.id === laptop.id)!;
  };
  const { host } = await listed(desk, (entry) => !entry.hostname);
  assert.equal(host, 'device-laptop-7q2');
  // Named from the desk: every window calls it so, with its own name beside; the records keep the computer's.
  assert.ok(
    ok(await desk.request({ type: 'device.rename', deviceId: laptop.id, name: ' 书房笔记本 ' })),
  );
  await listed(
    away,
    (entry) =>
      entry.name === '书房笔记本' && entry.hostname === 'LAPTOP-7Q2' && entry.host === host,
  );
  await desk.wait(
    (item) =>
      item.type === 'projects' &&
      item.projects[0]?.device.name === '书房笔记本' &&
      item.projects[0].device.hostname === 'LAPTOP-7Q2',
  );
  assert.equal(f.server.store.projects()[0].device.name, 'LAPTOP-7Q2');
  // No two computers share a name, and the service's own is named by its identity instead.
  const taken = await away.request({
    type: 'device.rename',
    deviceId: laptop.id,
    name: device.name,
  });
  assert.ok(taken.type === 'response' && !taken.ok && taken.code === 'name_taken');
  const watcher = new Client(f.url);
  f.clients.push(watcher);
  const ready = await watcher.open();
  assert.ok(ready.type === 'ready');
  const server = await desk.request({
    type: 'device.rename',
    deviceId: ready.serverDeviceId,
    name: '云',
  });
  assert.ok(server.type === 'response' && !server.ok);
  // It signs in under another host name: still called so, the new one beside, the same host name for sessions.
  away.send({ type: 'leave' });
  away.socket.terminate();
  away = await f.connect({ ...laptop, name: 'LAPTOP-NEW' });
  await listed(
    desk,
    (entry) =>
      entry.name === '书房笔记本' && entry.hostname === 'LAPTOP-NEW' && entry.host === host,
  );
  await desk.wait(
    (item) =>
      item.type === 'projects' &&
      item.projects[0]?.device.name === '书房笔记本' &&
      item.projects[0].device.hostname === 'LAPTOP-NEW',
  );
  // An empty name gives it back its host name, and a window that signs in is told so.
  assert.ok(ok(await desk.request({ type: 'device.rename', deviceId: laptop.id, name: '' })));
  await listed(away, (entry) => entry.name === 'LAPTOP-NEW' && !entry.hostname);
  const late = new Client(f.url);
  f.clients.push(late);
  const again = await late.open();
  assert.ok(again.type === 'ready');
  assert.deepEqual(
    again.projects.map(({ device }) => [device.name, device.hostname]),
    [['LAPTOP-NEW', undefined]],
  );
});

test('every window is told how many messages wait in a session’s queue and whether it is paused', async (t) => {
  const { sessionId, send, connect, store, runId } = await queueAtQuestion(t);
  // A window that does not show the session: it gets the count with the session, never the messages.
  const other = await connect();
  const told = (queued: object | undefined) =>
    other.wait(
      (message) =>
        message.type === 'session.updated' &&
        message.session.id === sessionId &&
        JSON.stringify(message.session.queued) === JSON.stringify(queued),
    );
  await send({ type: 'queue.add', itemId: randomUUID(), text: 'later' });
  await send({ type: 'queue.add', itemId: randomUUID(), text: 'later still' });
  await told({ count: 2, paused: false });
  await send({ type: 'run.cancel', runId });
  await told({ count: 2, paused: true });
  assert.equal(
    other.messages.some((message) => message.type === 'session.queue'),
    false,
  );
  // The sessions a window is given as it connects have it too.
  assert.deepEqual(store.list().find((session) => session.id === sessionId)?.queued, {
    count: 2,
    paused: true,
  });
  await send({ type: 'queue.resume' });
  await told({ count: 1, paused: false });
  await told(undefined);
});

test('withdrawing a message that already went out reports it gone', async (t) => {
  const f = await fixture(t);
  const client = await f.connect();
  const sessionId = await f.create(client);
  const itemId = randomUUID();
  const command = { type: 'queue.add', sessionId, itemId, text: 'send once' };
  for (let attempt = 0; attempt < 2; attempt++) {
    const response = await client.request(command);
    assert.ok(response.type === 'response' && response.ok);
  }
  const reply = await client.request({ type: 'queue.remove', sessionId, itemId });
  assert.ok(reply.type === 'response' && !reply.ok && reply.code === 'queue_item_gone');
  assert.equal(
    f.server.store.get(sessionId).events.filter((event) => event.payload.type === 'message.user')
      .length,
    1,
  );
});
