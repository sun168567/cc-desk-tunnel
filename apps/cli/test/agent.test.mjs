import './zh.mjs';
import assert from 'node:assert/strict';
import { randomUUID, X509Certificate } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { createServer as createHttpsServer } from 'node:https';
import { tmpdir } from 'node:os';
import { createInterface } from 'node:readline';
import { PassThrough, Readable } from 'node:stream';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { MAX_FRAME_BYTES, MESSAGE_LIMIT, PROTOCOL_VERSION } from '@cc-desk-tunnel/protocol';
import { WebSocketServer } from 'ws';
import { pieces } from '../../desktop/src/attachments.ts';
import { createProxyServer } from '../../server/src/server.ts';
import { SessionStore } from '../../server/src/store.ts';
import { defaultCertificate } from '../../server/test/fixtures/web-certificates.ts';
import { PASTED_LIMIT, promptText, serveAcp } from '../src/acp.mjs';
import { EXIT, Follow, findSession, follow } from '../src/agent.mjs';
import { Service } from '../src/connection.mjs';
import { clock } from '../src/i18n.mjs';
import { commandFor, main, printing } from '../src/main.mjs';
import {
  answer,
  approve,
  deny,
  logs,
  mute,
  next,
  printTask,
  status,
  stop,
  streamer,
  tell,
  unmute,
  wait,
} from '../src/tasks.mjs';

// The commands for programs and agents against a service of the offline simulation: its scripted runs ask for a
// tool, ask questions and plan, as Claude does, without a model or a command on this computer.
const token = 'agent-test-' + randomUUID();
const here = process.platform === 'win32' ? 'D:\\工作\\agent' : '/work/agent';

async function fixture(t, stepMs = 2, seed = () => {}) {
  const directory = mkdtempSync(join(tmpdir(), 'ccdt-agent-test-'));
  const pastedDir = join(directory, 'pasted');
  const store = new SessionStore(directory);
  const seeded = seed(store);
  store.close();
  const server = createProxyServer({ token, dataDir: directory, stepMs });
  const url = (await server.listen(0)).replace('http', 'ws') + '/ws';
  const deviceId = randomUUID();
  const services = [];
  t.after(async () => {
    for (const service of services) service.end(false);
    await server.close();
    rmSync(directory, { recursive: true, force: true });
  });
  // A connection of this computer as ccdt makes it, straight to the service: no execution channel is needed for a
  // simulated run.
  async function connect() {
    const service = new Service();
    service.tunnel = false;
    service.bridge = { url, close: async () => {} };
    await service.open(token, deviceId);
    services.push(service);
    return service;
  }
  // What the commands print, and the context main.mjs gives them.
  function run() {
    const out = [];
    const err = [];
    const context = {
      here,
      pastedDir,
      out: (text) => out.push(text),
      err: (text) => err.push(text),
      newest: (sessions) => sessions.toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
      mine: (session) => session.projectPath === here,
      carried: () => true,
      connect,
      keep: async (service) => service,
      reach: async (service) => service,
      release: (service) => service.close().catch(() => {}),
    };
    return { context, out, err, json: () => JSON.parse(out.at(-1)) };
  }
  // A message sent as the window sends it, with the simulation's scenario.
  async function send(sessionId, scenario, text = '开始') {
    const service = await connect();
    await service.request({ type: 'message.send', sessionId, text, scenario });
    return service;
  }
  return { connect, pastedDir, run, seeded, send, server };
}

test('archive and unarchive through ccdt, list only the selected scope and resume the latest available session', async (t) => {
  const f = await fixture(t);
  const directory = f.server.store.directory;
  const environment = process.env;
  process.env = { ...environment, CCDT_CONFIG_DIR: directory, CCDT_TOKEN: token };
  delete process.env.CC_DESK_TUNNEL_SERVICE;
  t.after(() => {
    process.env = environment;
  });
  writeFileSync(
    join(directory, 'config.json'),
    JSON.stringify({ servers: [{ url: 'https://localhost' }], deviceId: randomUUID() }),
  );
  const out = [],
    err = [],
    opened = [];
  // The in-process server logs connections to the same stdout as the CLI.
  t.mock.method(console, 'log', () => {});
  t.mock.method(process.stdout, 'write', (text) => {
    out.push(text);
    return true;
  });
  t.mock.method(process.stderr, 'write', (text) => {
    err.push(text);
    return true;
  });
  const connect = t.mock.method(Service, 'connect', async () => {
    const service = await f.connect();
    service.tunnel = true;
    service.channel = async () => {};
    const request = service.request.bind(service);
    service.request = (command) => {
      if (command.type === 'terminal.open') opened.push(command.sessionId);
      return request(command);
    };
    return service;
  });
  const create = (title) =>
    f.server.store.create(randomUUID(), title, process.cwd(), { id: randomUUID(), name: 'PC' }).id;
  const first = create('first');
  await new Promise((resolve) => setTimeout(resolve, 2));
  const last = create('last');
  async function json(...args) {
    assert.equal(await main([...args, '--json']), 0, err.at(-1));
    return JSON.parse(out.pop());
  }
  assert.deepEqual(await json('archive', last.slice(0, 8)), { session_id: last, archived: true });
  assert.deepEqual(
    (await json('sessions')).map((s) => s.session_id),
    [first],
  );
  const archived = await json('sessions', '--archived');
  assert.deepEqual(
    archived.map((s) => s.session_id),
    [last],
  );
  assert.equal(archived[0].archived_at, f.server.store.get(last).session.archivedAt);
  assert.ok(!('archivedAt' in archived[0]));
  const tty = new PassThrough();
  tty.isTTY = true;
  tty.write('\r');
  const stdin = t.mock.getter(process, 'stdin', () => tty);
  assert.equal(await main(['--resume', '--archived']), 0);
  stdin.mock.restore();
  assert.equal(connect.mock.calls.at(-1).arguments[0].tunnel, false);
  assert.ok(err.some((line) => line.includes(last.slice(0, 8)) && line.includes('last')));
  assert.ok(err.at(-1).includes(`ccdt unarchive ${last.slice(0, 8)}`));
  assert.deepEqual(opened, []);
  assert.equal(await main(['--archived']), 2);
  // The simulator refuses terminals, after receiving the actual session choice.
  assert.equal(await main([]), 1);
  assert.deepEqual(opened, [first]);
  assert.equal(await main(['open', last]), 1);
  assert.match(err.at(-1), /ccdt unarchive/);
  assert.equal(await main(['archive', first]), 0);
  assert.deepEqual(await json('sessions'), []);
  assert.equal(await main([]), 1);
  assert.equal(opened.length, 3);
  assert.ok(![first, last].includes(opened.at(-1)));
  assert.deepEqual(await json('unarchive', last), { session_id: last, archived: false });
  assert.equal(await main(['unarchive', first]), 0);
  assert.deepEqual(await json('sessions', '--archived'), []);
  assert.equal(await main(['--resume', '--archived']), 1);
});

// The token is read from the system's store while the connection is made: given as a promise, it signs in once it
// comes; one that cannot be read ends the connection with why.
test('a connection signs in with a token that comes later, and fails with one that cannot be read', async (t) => {
  const { connect } = await fixture(t);
  await connect();
  const { url } = (await connect()).bridge;
  const later = new Service();
  later.bridge = { url, close: async () => {} };
  await later.open(new Promise((resolve) => setTimeout(() => resolve(token), 200)), randomUUID());
  assert.ok(later.connectionId);
  later.end(false);
  const unread = new Service();
  unread.bridge = { url, close: async () => {} };
  await assert.rejects(unread.open(Promise.reject(new Error('读不到')), randomUUID()), /读不到/);
});

test('ccdt -p -c skips the newest session when archived', async (t) => {
  const f = await fixture(t);
  const first = f.run();
  assert.equal(await printTask(first.context, { 'output-format': 'json' }, 'first'), EXIT.done);
  const last = f.run();
  assert.equal(await printTask(last.context, { 'output-format': 'json' }, 'last'), EXIT.done);
  f.server.store.archive(last.json().session_id, true);
  const next = f.run();
  assert.equal(
    await printTask(next.context, { continue: true, 'output-format': 'json' }, 'again'),
    EXIT.done,
  );
  assert.equal(next.json().session_id, first.json().session_id);
});

test('ccdt -p starts a session of this directory, waits for the turn and prints the reply', async (t) => {
  const f = await fixture(t);
  const a = f.run();
  assert.equal(await printTask(a.context, { 'output-format': 'json' }, '看一下项目'), EXIT.done);
  const result = a.json();
  assert.equal(result.state, 'completed');
  assert.match(result.result, /离线模拟回复/);
  assert.equal(result.is_error, false);
  const service = await f.connect();
  const session = service.sessions.get(result.session_id);
  assert.equal(session.projectPath, here);
  assert.equal(session.title, '看一下项目');
  // Not named with --title: the start of the task stands in until Claude Code gives the session a title.
  assert.equal(session.autoTitle, true);
  // -c continues it, text output being the reply alone; stream-json says what happens as it happens.
  const b = f.run();
  assert.equal(await printTask(b.context, { continue: true }, '接着做'), EXIT.done);
  assert.match(b.out.join('\n'), /离线模拟回复/);
  assert.equal(service.sessions.size, 1);
  const c = f.run();
  assert.equal(
    await printTask(
      c.context,
      { session: result.session_id.slice(0, 6), 'output-format': 'stream-json' },
      '再来',
    ),
    EXIT.done,
  );
  const lines = c.out.map((line) => JSON.parse(line));
  assert.ok(lines.some((line) => line.type === 'text' && line.text));
  assert.ok(lines.some((line) => line.type === 'status' && line.status === 'completed'));
  assert.equal(lines.at(-1).type, 'result');
  assert.equal(lines.at(-1).state, 'completed');
  // --bg returns at once with the session.
  const d = f.run();
  assert.equal(await printTask(d.context, { bg: true }, '后台做'), EXIT.done);
  assert.match(d.out[0], /^[0-9a-f-]{36}$/);
  assert.match(d.err.join('\n'), /ccdt wait/);
});

test('a tool approval stops the wait for the caller, whose approval goes on to the next stop', async (t) => {
  const f = await fixture(t);
  const a = f.run();
  await printTask(a.context, { 'output-format': 'json' }, '准备');
  const id = a.json().session_id;
  await f.send(id, 'tool');
  const waited = f.run();
  assert.equal(await wait(waited.context, { json: true }, id.slice(0, 8)), EXIT.needsYou);
  const stopped = waited.json();
  assert.equal(stopped.state, 'awaiting_approval');
  assert.deepEqual(
    { kind: stopped.approval.kind, tool: stopped.approval.tool, input: stopped.approval.input },
    { kind: 'tool', tool: 'PowerShell', input: 'Get-Location' },
  );
  // What to do next is said in words.
  assert.match(next(stopped), /批准：ccdt approve \S+；拒绝：ccdt deny/);
  assert.match(next(stopped), /回复后 ccdt 接着等/);
  const seen = f.run();
  assert.equal(await status(seen.context, { json: true }, id), EXIT.needsYou);
  assert.equal(seen.json().state, 'awaiting_approval');
  // Answering a question is refused for an approval.
  await assert.rejects(answer(f.run().context, {}, id, ['是']), /请求批准，不是提问/);
  // The approval is followed as a task is: the request answered is not taken for one still waiting.
  const after = f.run();
  assert.equal(await approve(after.context, { 'output-format': 'json' }, id), EXIT.done);
  assert.equal(after.json().state, 'completed');
  assert.match(after.json().result, /模拟工具已完成/);
  // Nothing waits any more.
  await assert.rejects(approve(f.run().context, {}, id), /没有等待批准或回答的请求/);
});

test('questions are answered in order; a plan is sent back with what to change', async (t) => {
  const f = await fixture(t);
  const a = f.run();
  await printTask(a.context, { 'output-format': 'json' }, '准备');
  const id = a.json().session_id;
  await f.send(id, 'question');
  const asked = f.run();
  assert.equal(await wait(asked.context, { json: true }, id), EXIT.needsYou);
  const question = asked.json();
  assert.equal(question.state, 'awaiting_answer');
  assert.deepEqual(
    question.approval.questions.map((item) => [item.question, item.multiSelect]),
    [
      ['这次改动要包含哪些部分？', true],
      ['什么时候开始？', false],
    ],
  );
  assert.deepEqual(question.approval.questions[1].options, ['现在', '稍后']);
  await assert.rejects(answer(f.run().context, {}, id, ['界面']), /问了 2 个问题/);
  await assert.rejects(approve(f.run().context, {}, id), /在提问/);
  // With --bg the answer is sent alone, and waited for apart.
  const sent = f.run();
  assert.equal(await answer(sent.context, { bg: true }, id, ['界面, 文档', '现在']), EXIT.done);
  assert.match(sent.err[0], /已回复/);
  const answered = f.run();
  assert.equal(await wait(answered.context, { json: true }, id), EXIT.done);
  assert.match(answered.json().result, /收到回答：界面, 文档；现在/);

  await f.send(id, 'plan');
  const planned = f.run();
  assert.equal(await wait(planned.context, { json: true }, id), EXIT.needsYou);
  assert.equal(planned.json().approval.kind, 'plan');
  assert.match(planned.json().approval.plan, /计划：整理设置页/);
  // Approved, the plan's steps are Claude Code's task list, which status shows.
  assert.equal(await approve(f.run().context, { json: true }, id), EXIT.done);
  const seen = f.run();
  await status(seen.context, { json: true }, id);
  assert.deepEqual(seen.json().tasks, [
    { content: '读现有结构', status: 'in_progress' },
    { content: '按计划修改', status: 'pending' },
    { content: '补测试', status: 'pending' },
  ]);
  const told = f.run();
  await status(told.context, {}, id);
  assert.match(told.out.join('\n'), /任务清单：完成 0\/3，正在做：读现有结构/);
  await f.send(id, 'plan');
  assert.equal(await wait(f.run().context, { json: true }, id), EXIT.needsYou);
  const denied = f.run();
  assert.equal(await deny(denied.context, { json: true }, id, '先只改文档'), EXIT.done);
  assert.match(denied.json().result, /按你的意见继续规划/);
});

test('a turn is stopped, a wait gives up at its timeout, and logs tell what happened', async (t) => {
  const f = await fixture(t, 40);
  const a = f.run();
  await printTask(a.context, { 'output-format': 'json' }, '准备');
  const id = a.json().session_id;
  await f.send(id, 'chat');
  const timed = f.run();
  assert.equal(await wait(timed.context, { json: true, timeout: '0.2' }, id), EXIT.running);
  assert.equal(timed.json().state, 'running');
  assert.match(next(timed.json()), /ccdt tell/);
  assert.equal(await stop(f.run().context, {}, id), EXIT.done);
  const stopped = f.run();
  assert.equal(await wait(stopped.context, { json: true }, id), EXIT.cancelled);
  assert.equal(stopped.json().state, 'cancelled');
  // tell starts the next turn of a session at rest.
  const told = f.run();
  assert.equal(await tell(told.context, {}, id, '换个方向'), EXIT.done);
  assert.match(told.err[0], /已发出/);
  const done = f.run();
  assert.equal(await wait(done.context, { json: true }, id), EXIT.done);
  assert.match(done.json().result, /离线模拟回复/);
  const read = f.run();
  assert.equal(await logs(read.context, { json: true, last: '3' }, id), EXIT.done);
  const items = read.json();
  assert.equal(items.length, 3);
  // The simulation replies in two messages after it.
  assert.deepEqual(items[0], { type: 'user', text: '换个方向' });
  assert.equal(items.at(-1).type, 'assistant');
  // Muted for every window and plugin, and heard again.
  const muted = f.run();
  assert.equal(await mute(muted.context, { json: true }, id), EXIT.done);
  assert.deepEqual(muted.json(), { session_id: id, muted: true });
  assert.equal(f.server.store.get(id).session.muted, true);
  const heard = f.run();
  assert.equal(await unmute(heard.context, {}, id.slice(0, 8)), EXIT.done);
  assert.match(heard.err[0], /已取消免打扰/);
  assert.equal(f.server.store.get(id).session.muted, undefined);
});

test('with --queue a message waits for the turns before it and goes as its own; one paused or taken out does not go', async (t) => {
  const f = await fixture(t);
  const a = f.run();
  await printTask(a.context, { 'output-format': 'json' }, '准备');
  const id = a.json().session_id;
  const queue = () => f.server.store.queue(id);
  const until = async (done) => {
    while (!done()) await new Promise((resolve) => setTimeout(resolve, 10));
  };
  // A turn that waits on an approval, begun once the one before has ended: a stop pauses the queue before its turn is over.
  const asking = async () => {
    await until(() => !f.server.store.get(id).session.activeRun);
    await f.send(id, 'tool');
    await until(() => f.server.store.get(id).session.activeRun?.status === 'awaiting_approval');
  };
  const texts = () =>
    f.server.store
      .get(id)
      .events.filter((event) => event.payload.type === 'message.user')
      .map((event) => event.payload.text);
  // A session at rest takes it at once.
  const now = f.run();
  assert.equal(await tell(now.context, { queue: true, json: true }, id, '空闲时排'), EXIT.done);
  assert.deepEqual(now.json(), { session_id: id, sent: true });
  await wait(f.run().context, {}, id);
  // While Claude waits on an approval, it waits in line; status says how many do.
  await asking();
  const told = f.run();
  assert.equal(await tell(told.context, { queue: true, json: true }, id, '排第一'), EXIT.done);
  assert.deepEqual(told.json(), {
    session_id: id,
    sent: false,
    queued: { count: 1, paused: false },
  });
  assert.match(told.err[0], /已排进队列，排在第 1 条/);
  const seen = f.run();
  await status(seen.context, { json: true }, id);
  assert.deepEqual(seen.json().queued, { count: 1, paused: false });
  // -p --queue waits for the turn of its own message, after the approved one and the first in line.
  const second = f.run();
  const waited = printTask(
    second.context,
    { session: id, queue: true, 'output-format': 'json' },
    '排第二',
  );
  await until(() => queue().items.length === 2);
  await approve(f.run().context, { bg: true }, id);
  assert.equal(await waited, EXIT.done);
  assert.equal(second.json().state, 'completed');
  assert.equal(second.json().queued, undefined);
  assert.deepEqual(texts().slice(-3), ['开始', '排第一', '排第二']);
  // A stop pauses the queue: the wait for a message still in it ends there.
  await asking();
  const paused = f.run();
  const pausing = printTask(
    paused.context,
    { session: id, queue: true, 'output-format': 'json' },
    '停了不发',
  );
  await until(() => queue().items.length === 1);
  await stop(f.run().context, {}, id);
  assert.equal(await pausing, EXIT.cancelled);
  assert.equal(paused.json().state, 'queue_paused');
  assert.deepEqual(paused.json().queued, { count: 1, paused: true });
  assert.match(next(paused.json()), /队列已暂停/);
  const shown = f.run();
  await status(shown.context, {}, id);
  assert.match(shown.out[0], /排队：1 条，已暂停/);
  const service = await f.connect();
  await service.request({ type: 'queue.remove', sessionId: id, itemId: queue().items[0].id });
  // One taken out of the queue never goes: the wait says so once nothing else could send it.
  await asking();
  const taken = f.run();
  const withdrawing = printTask(
    taken.context,
    { session: id, queue: true, 'output-format': 'json' },
    '撤回',
  );
  await until(() => queue().items.length === 1);
  await service.request({ type: 'queue.remove', sessionId: id, itemId: queue().items[0].id });
  await stop(f.run().context, {}, id);
  assert.equal(await withdrawing, EXIT.cancelled);
  assert.equal(taken.json().state, 'withdrawn');
  assert.equal(texts().includes('撤回'), false);
});

test('stream-json says text and reasoning as they arrive, not again when recorded whole', () => {
  const out = [];
  const say = streamer({ out: (line) => out.push(JSON.parse(line)) });
  say({ type: 'thinking.delta', messageId: 'm1', text: '先看看' }, true);
  say({ type: 'thinking.delta', messageId: 'm1', text: '先看看' }, false);
  say({ type: 'text.delta', messageId: 'm2', text: '好的' }, true);
  say({ type: 'text.delta', messageId: 'm2', text: '好的' }, false);
  assert.deepEqual(out, [
    { type: 'thinking', message_id: 'm1', text: '先看看' },
    { type: 'text', message_id: 'm2', text: '好的' },
  ]);
});

test('a session is named by the start of its ID, once that tells it apart', () => {
  const sessions = [{ id: 'abc12345-0000' }, { id: 'abd12345-0000' }];
  assert.equal(findSession(sessions, 'ABC').id, 'abc12345-0000');
  assert.throws(() => findSession(sessions, 'ab'), /有 2 个会话以 ab 开头/);
  assert.throws(() => findSession(sessions, 'zz'), /没有会话 zz/);
  assert.throws(() => findSession(sessions, ''), /要写会话 ID/);
});

test('what is followed begins at the message sent, and ends where the run stops for someone', () => {
  const event = (sequence, payload) => ({ sessionId: 's', runId: 'r', sequence, payload });
  const followed = new Follow('s', 'mine');
  followed.apply(event(1, { type: 'message.user', messageId: 'earlier', text: '' }));
  followed.apply(event(2, { type: 'text.delta', messageId: 'm0', text: '旧的回复' }));
  assert.equal(followed.stopped({}), undefined);
  followed.apply(event(3, { type: 'message.user', messageId: 'mine', text: '' }));
  followed.apply(event(4, { type: 'run.status', status: 'running', connectionId: 'c' }));
  followed.apply(event(5, { type: 'text.delta', messageId: 'm1', text: '先看看。' }));
  followed.apply(event(6, { type: 'text.delta', messageId: 'm2', text: '后台任务在跑。' }));
  // A repeated event changes nothing.
  assert.equal(followed.apply(event(6, { type: 'text.delta', messageId: 'm2', text: 'x' })), false);
  assert.equal(followed.stopped({}), undefined);
  followed.apply(
    event(7, { type: 'run.status', status: 'running', connectionId: 'c', waiting: 'background' }),
  );
  assert.deepEqual(followed.stopped({}), { state: 'background' });
  assert.equal(followed.reply(), '后台任务在跑。');
  // The run gone with its end not read is a run that ended.
  followed.apply(event(8, { type: 'run.status', status: 'running', connectionId: 'c' }));
  assert.deepEqual(followed.stopped(null), { state: 'completed' });
});

// A removal's approval with a time limit says how long is left, until someone keeps it waiting.
test('a timed approval says when it is denied, and no longer once kept waiting', () => {
  const event = (sequence, payload) => ({ sessionId: 's', runId: 'r', sequence, payload });
  const followed = new Follow('s');
  followed.apply(event(1, { type: 'message.user', messageId: 'm', text: '' }));
  followed.apply(
    event(2, {
      type: 'tool.requested',
      toolId: 't',
      name: 'Bash',
      input: JSON.stringify({ command: 'rm -rf ~' }),
      target: 'Linux',
    }),
  );
  const deadline = new Date(Date.now() + 90_000).toISOString();
  followed.apply(
    event(3, {
      type: 'approval.requested',
      approvalId: 'a',
      toolId: 't',
      reason: 'Dangerous rm operation on critical path: ~',
      safetyCheck: true,
      deadline,
    }),
  );
  followed.apply(
    event(4, {
      type: 'run.status',
      status: 'awaiting_approval',
      connectionId: 'c',
      waiting: 'approval',
    }),
  );
  const timed = followed.result(followed.stopped({}));
  assert.equal(timed.approval.deadline, deadline);
  assert.match(next(timed), /约 (89|90) 秒内没人回答就会自动拒绝/);
  followed.apply(event(5, { type: 'approval.held', approvalId: 'a' }));
  const held = followed.result(followed.stopped({}));
  assert.equal(held.approval.deadline, undefined);
  assert.doesNotMatch(next(held), /自动拒绝/);
});

// As on a real service: the message's events come before the answer to it, and one more before the page of history,
// which holds them all. The page is read first, then what came meanwhile, so the message is found and the end seen.
test('events that come while the page of history is read are applied after it, in order', async () => {
  const event = (sequence, payload) => ({
    type: 'session.event',
    event: { sessionId: 's', runId: 'r', sequence, payload },
  });
  const mine = [
    event(9, { type: 'message.user', messageId: 'mine', text: '' }),
    event(10, { type: 'run.status', status: 'running', connectionId: 'c' }),
    event(11, { type: 'message.delivery', messageId: 'mine', status: 'queued' }),
  ];
  const service = Object.assign(new EventEmitter(), {
    ended: false,
    sessions: new Map([['s', { id: 's', activeRun: { id: 'r' } }]]),
    send(message) {
      if (message.type !== 'session.subscribe') return;
      setImmediate(() => {
        this.emit('message', mine[2]);
        this.emit('message', {
          type: 'session.snapshot',
          requestId: message.requestId,
          session: { id: 's', activeRun: { id: 'r' } },
          events: [
            event(7, { type: 'message.user', messageId: 'earlier', text: '' }).event,
            event(8, { type: 'run.status', status: 'completed', connectionId: 'c' }).event,
            ...mine.map((item) => item.event),
          ],
        });
        this.emit('message', event(12, { type: 'text.delta', messageId: 'm', text: '好了' }));
        this.emit(
          'message',
          event(13, { type: 'run.status', status: 'completed', connectionId: 'c' }),
        );
      });
    },
  });
  const followed = new Follow('s', 'mine');
  assert.deepEqual(await follow(service, followed, { deadline: Date.now() + 5000 }), {
    state: 'completed',
  });
  assert.equal(followed.reply(), '好了');
});

// What the service says of the session anew can come in the same read as the page of history, which was made before it:
// a queue paused then is not lost under the page's older word, and one emptied while the run ends is read again
// before the message is taken for withdrawn.
test('a queued message is followed by the session as last said, not as an older page has it', async () => {
  const fake = (page, after) =>
    Object.assign(new EventEmitter(), {
      ended: false,
      sessions: new Map([['s', page]]),
      send(message) {
        if (message.type !== 'session.subscribe') return;
        setImmediate(() => {
          this.emit('message', {
            type: 'session.snapshot',
            requestId: message.requestId,
            session: page,
            events: [],
          });
          // As a connection does on its own, before the waiting part sees it.
          if (after) {
            this.sessions.set('s', after);
            this.emit('message', { type: 'session.updated', session: after });
            after = undefined;
          }
        });
      },
    });
  const running = { id: 'r', status: 'running', connectionId: 'c' };
  const paused = fake(
    { id: 's', activeRun: running, queued: { count: 1, paused: false } },
    { id: 's', activeRun: null, queued: { count: 1, paused: true } },
  );
  assert.deepEqual(
    await follow(paused, new Follow('s', 'mine'), { deadline: Date.now() + 2000, queued: true }),
    { state: 'queue_paused' },
  );
  const taken = fake({ id: 's', activeRun: null });
  assert.deepEqual(
    await follow(taken, new Follow('s', 'mine'), { deadline: Date.now() + 2000, queued: true }),
    { state: 'withdrawn' },
  );
});

// An ACP client of ccdt acp over a pair of pipes: what it is sent, and its answers to requests for permission.
function acpClient(f, choose, { connect: suppliedConnect, ...extra } = {}) {
  const input = new PassThrough();
  const output = new PassThrough();
  const context = f?.run().context ?? {};
  // The connections ccdt acp makes, to say to it what the service would: this computer's, and one for each session.
  const made = [];
  const links = [];
  const serviceRequests = [];
  const { said, elicit, ...rest } = extra;
  const connect = suppliedConnect ?? context.connect;
  context.connect = async (tunnel) => {
    const service = await connect(tunnel);
    // `said` sees what the service says first, and may change it or, returning false, keep it back.
    if (said) {
      const emit = service.emit.bind(service);
      service.emit = (name, message, ...args) =>
        name === 'message' && said(message) === false ? false : emit(name, message, ...args);
    }
    const request = service.request.bind(service);
    service.request = (message) => {
      serviceRequests.push(message);
      return request(message);
    };
    (tunnel === false ? links : made).push(service);
    return service;
  };
  const messages = [];
  const waiting = new Map();
  let next = 1;
  const lines = createInterface({ input: output });
  lines.on('line', (line) => {
    const message = JSON.parse(line);
    messages.push(message);
    if (message.method === 'session/request_permission')
      void Promise.resolve(choose(message.params)).then((outcome) =>
        input.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { outcome } })}\n`),
      );
    else if (message.method === 'elicitation/create') {
      Promise.resolve()
        .then(() => elicit(message.params))
        .then(
          (result) =>
            input.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, result })}\n`),
          (error) =>
            input.write(
              `${JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32603, message: error.message } })}\n`,
            ),
        );
    } else if (message.id !== undefined && waiting.has(message.id)) {
      waiting.get(message.id)(message);
      waiting.delete(message.id);
    }
  });
  const served = serveAcp(
    { err: () => {}, ...context, ...rest, version: '0.0.0-test' },
    { input, output },
  );
  return {
    messages,
    serviceRequests,
    made,
    links,
    served,
    request: (method, params) =>
      new Promise((resolve) => {
        const id = next++;
        waiting.set(id, resolve);
        input.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
      }),
    notify: (method, params) =>
      input.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`),
    updates: (sessionId) =>
      messages
        .filter(
          (message) =>
            message.method === 'session/update' && message.params.sessionId === sessionId,
        )
        .map((message) => message.params.update),
    end: () => input.end(),
  };
}

// A connection of its own to a service made up by a test, which answers on each and says to all what `emit` says.
function connection(service) {
  const made = Object.create(service);
  EventEmitter.call(made);
  const pass = (message) => made.emit('message', message);
  service.on('message', pass);
  made.close = async () => {
    service.off('message', pass);
    if (made.ended) return;
    made.ended = true;
    made.emit('end');
  };
  return made;
}

async function waitUntil(predicate, timeout = 2000) {
  const deadline = Date.now() + timeout;
  while (!predicate()) {
    if (Date.now() >= deadline) assert.fail(`Condition was not met within ${timeout}ms`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

// A service as ccdt acp sees it, for what the simulation does not do: `sessions` with the page of history each has, to
// which `past` adds and `event` adds as it happens. `answer` sees each request and may answer it.
function scripted(sessions, answer = () => {}) {
  const pages = new Map();
  let sequence = 0;
  const past = (sessionId, payload, runId = 'run') => {
    const event = { sessionId, runId, sequence: ++sequence, payload };
    pages.set(sessionId, [...(pages.get(sessionId) ?? []), event]);
    return event;
  };
  const service = Object.assign(new EventEmitter(), {
    deviceId: 'here',
    devices: [],
    sessions: new Map(sessions.map((session) => [session.id, session])),
    async request(command) {
      return (await answer(command)) ?? { ok: true };
    },
    send({ sessionId, requestId }) {
      service.emit('message', {
        type: 'session.snapshot',
        requestId,
        session: service.sessions.get(sessionId),
        events: pages.get(sessionId) ?? [],
      });
    },
  }).setMaxListeners(0);
  const said = (message) => service.emit('message', message);
  const client = (choose = () => ({ outcome: 'cancelled' }), extra = {}) =>
    acpClient(null, choose, {
      here,
      connect: async () => connection(service),
      keep: async (made) => made,
      reach: async (made) => made,
      ...extra,
    });
  return {
    service,
    past,
    event: (...given) => said({ type: 'session.event', event: past(...given) }),
    // The session as changed in a window.
    updated(sessionId, change) {
      const session = { ...service.sessions.get(sessionId), ...change };
      service.sessions.set(sessionId, session);
      said({ type: 'session.updated', session });
    },
    client,
  };
}
// Everything written before the answer to this has been read once it comes.
const flushed = (client) => client.request('session/none', {});
const kindsOf = (updates) => updates.map((update) => update.sessionUpdate);

test('ccdt acp: a session of this directory, its reply streamed, and a tool put to the client and allowed', async (t) => {
  const f = await fixture(t);
  const asked = [];
  const client = acpClient(f, (params) => {
    asked.push(params);
    return params.options.some((option) => option.optionId === 'allow')
      ? { outcome: 'selected', optionId: 'allow' }
      : { outcome: 'selected', optionId: 'reject' };
  });
  const init = await client.request('initialize', { protocolVersion: 1, clientCapabilities: {} });
  assert.equal(init.result.protocolVersion, 1);
  assert.equal(init.result.agentCapabilities.loadSession, true);
  assert.equal(init.result.agentCapabilities.promptCapabilities.image, true);
  const created = await client.request('session/new', { cwd: here, mcpServers: [] });
  const sessionId = created.result.sessionId;
  assert.equal(created.result.modes.currentModeId, 'auto');
  const replied = await client.request('session/prompt', {
    sessionId,
    prompt: [
      { type: 'text', text: '看一下' },
      { type: 'resource_link', uri: 'file:///a.txt', name: 'a.txt' },
    ],
  });
  assert.equal(replied.result.stopReason, 'end_turn');
  const said = client
    .updates(sessionId)
    .filter((update) => update.sessionUpdate === 'agent_message_chunk')
    .map((update) => update.content.text)
    .join('');
  assert.match(said, /已收到：看一下\n@file:\/\/\/a\.txt/);
  assert.match(said, /离线模拟回复/);

  // A tool the window's message asks for is put to the client, which allows it.
  const service = await f.send(sessionId, 'tool');
  const done = await new Promise((resolve) => {
    const check = () => {
      const run = service.sessions.get(sessionId)?.activeRun;
      if (asked.length && run === null) resolve();
      else setTimeout(check, 20);
    };
    check();
  });
  void done;
  assert.equal(asked[0].toolCall.title, 'PowerShell');
  assert.equal(asked[0].toolCall.kind, 'execute');
  const updates = client.updates(sessionId);
  assert.ok(
    updates.some((update) => update.sessionUpdate === 'tool_call' && update.status === 'pending'),
  );
  assert.ok(
    updates.some(
      (update) => update.sessionUpdate === 'tool_call_update' && update.status === 'completed',
    ),
  );

  // set_mode configures the session.
  assert.deepEqual(
    (await client.request('session/set_mode', { sessionId, modeId: 'acceptEdits' })).result,
    {},
  );
  assert.equal((await f.connect()).sessions.get(sessionId).permissionMode, 'acceptEdits');
  // Unknown methods are refused.
  assert.equal((await client.request('session/fly', {})).error.code, -32601);
  client.end();
  assert.equal(await client.served, 0);
});

test('ccdt acp: a loaded session replays the newest page of its history', async (t) => {
  const f = await fixture(t);
  const client = acpClient(f, () => ({ outcome: 'cancelled' }));
  await client.request('initialize', { protocolVersion: 1 });
  const { result } = await client.request('session/new', { cwd: here, mcpServers: [] });
  const sessionId = result.sessionId;
  // The window sends a message that has Claude ask a question; once it waits, another client loads the session.
  const service = await f.send(sessionId, 'question');
  while (service.sessions.get(sessionId)?.activeRun?.status !== 'awaiting_approval')
    await new Promise((resolve) => setTimeout(resolve, 10));
  const loader = acpClient(f, () => ({ outcome: 'cancelled' }));
  await loader.request('initialize', { protocolVersion: 1 });
  const loaded = await loader.request('session/load', { sessionId, cwd: here, mcpServers: [] });
  assert.equal(loaded.result.modes.currentModeId, 'auto');
  const replayed = loader.updates(sessionId);
  assert.ok(
    replayed.some(
      (update) => update.sessionUpdate === 'user_message_chunk' && update.content.text === '开始',
    ),
  );
  assert.ok(replayed.some((update) => update.sessionUpdate === 'agent_message_chunk'));
  assert.ok(
    replayed.some(
      (update) => update.sessionUpdate === 'tool_call' && update.title === 'AskUserQuestion',
    ),
  );
  assert.match(
    (await loader.request('session/load', { sessionId: 'nope', cwd: here })).error.message,
    /nope.*ccdt sessions --all --json.*--archived/,
  );
  client.end();
  loader.end();
  await Promise.all([client.served, loader.served]);
});

// An ACP client that fills in forms with `elicit`, in a session where the window has Claude ask its questions, or
// those of `input` in their place.
async function asking(t, elicit, { input, form = true, ...extra } = {}) {
  const f = await fixture(t);
  const client = acpClient(f, () => ({}), {
    elicit,
    said: (message) => {
      if (
        input &&
        message.type === 'session.event' &&
        message.event.payload.type === 'tool.requested'
      )
        message.event.payload.input = JSON.stringify(input);
    },
    ...extra,
  });
  await client.request('initialize', {
    protocolVersion: 1,
    clientCapabilities: form ? { elicitation: { form: {} } } : {},
  });
  const { result } = await client.request('session/new', { cwd: here, mcpServers: [] });
  const service = await f.send(result.sessionId, 'question');
  const replies = () =>
    client.serviceRequests.filter((message) => message.type === 'approval.reply');
  const said = () =>
    client
      .updates(result.sessionId)
      .filter((update) => update.sessionUpdate === 'agent_message_chunk')
      .map((update) => update.content.text)
      .join('');
  const forms = () => client.messages.filter((message) => message.method === 'elicitation/create');
  t.after(async () => {
    client.end();
    await client.served;
  });
  return { f, client, service, sessionId: result.sessionId, replies, said, forms };
}

test('ccdt acp: Claude’s questions are a form the client fills in, and the answers go back to Claude', async (t) => {
  const { said, forms, replies } = await asking(t, () => ({
    action: 'accept',
    content: { q0: ['界面', '文档'], q1: '现在' },
  }));
  // Claude, simulated, says the answers it got.
  await waitUntil(() => said().includes('收到回答：界面, 文档；现在'));
  const [{ params }] = forms();
  assert.equal(params.mode, 'form');
  assert.ok(params.toolCallId);
  assert.equal(params.message, 'Claude 有 2 个问题');
  assert.equal(params._meta['cognition.ai/allowOther'], true);
  assert.deepEqual(params.requestedSchema, {
    type: 'object',
    properties: {
      q0: {
        type: 'array',
        title: '范围',
        description: '这次改动要包含哪些部分？',
        minItems: 1,
        items: {
          anyOf: [
            { const: '界面', title: '界面', description: '页面布局与样式' },
            { const: '服务端', title: '服务端', description: '协议与服务端逻辑' },
            { const: '文档', title: '文档', description: '说明与变更记录' },
          ],
        },
      },
      q1: {
        type: 'string',
        title: '时间',
        description: '什么时候开始？',
        oneOf: [
          { const: '现在', title: '现在', description: '立即开始' },
          { const: '稍后', title: '稍后', description: '先不动，等进一步确认' },
        ],
      },
    },
    required: ['q0', 'q1'],
  });
  assert.deepEqual(replies()[0].answers, {
    '这次改动要包含哪些部分？': '界面, 文档',
    '什么时候开始？': '现在',
  });
});

test('ccdt acp: one question with no options is asked as itself, for words of the user’s own', async (t) => {
  const { said, forms } = await asking(
    t,
    () => ({ action: 'accept', content: { q0: '下周再说' } }),
    {
      input: { questions: [{ question: '还有什么要求？', options: [] }] },
    },
  );
  await waitUntil(() => said().includes('收到回答：下周再说'));
  assert.equal(forms()[0].params.message, '还有什么要求？');
  assert.deepEqual(forms()[0].params.requestedSchema.properties, {
    q0: { type: 'string', title: '问题 1', minLength: 1, maxLength: 4000 },
  });
});

test('ccdt acp: a form declined is a question not answered; one that can’t be used falls back to asking in text', async (t) => {
  const declined = await asking(t, () => ({ action: 'decline' }));
  await waitUntil(() => declined.said().includes('没有得到回答'));
  assert.equal(declined.replies()[0].allowed, false);

  const text =
    '1. 这次改动要包含哪些部分？（界面 / 服务端 / 文档）\n2. 什么时候开始？（现在 / 稍后）';
  for (const [elicit, options] of [
    // No form from a client that didn't say it can fill one in.
    [() => assert.fail('no form'), { form: false }],
    // Answers that leave a question out, or are longer than the service takes.
    [() => ({ action: 'accept', content: { q0: ['界面'] } })],
    [() => ({ action: 'accept', content: { q0: ['界面'], q1: 'x'.repeat(4001) } })],
    // The client failed to show it.
    [
      () => {
        throw new Error('failed');
      },
    ],
    // Two questions alike, whose answers couldn't be told apart.
    [
      () => assert.fail('no form'),
      { input: { questions: [{ question: '同一个？' }, { question: '同一个？' }] } },
    ],
  ]) {
    const asked = await asking(t, elicit, options);
    await waitUntil(() => asked.said().includes('直接回复即可回答'));
    if (!options?.input) assert.ok(asked.said().includes(text));
    assert.equal(asked.replies().length, 0);
  }
});

test('ccdt acp: a form answered meanwhile in a window, or open when the turn is cancelled, sends nothing', async (t) => {
  let fill;
  const answered = await asking(t, () => new Promise((resolve) => (fill = resolve)));
  await waitUntil(() => answered.forms().length);
  const asked = answered.f.server.store
    .get(answered.sessionId)
    .events.findLast((event) => event.payload.type === 'approval.requested');
  await answered.service.request({
    type: 'approval.reply',
    sessionId: answered.sessionId,
    runId: asked.runId,
    approvalId: asked.payload.approvalId,
    allowed: false,
  });
  await waitUntil(() => answered.said().includes('没有得到回答'));
  fill({ action: 'accept', content: { q0: ['界面'], q1: '现在' } });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(answered.replies().length, 0);

  // Cancelled, and the client gives up its form at once, before the service has said the turn is over: that is not
  // taken for a form that failed to show, to ask in text instead, and nothing is said.
  let fail;
  let cancelling = false;
  const cancelled = await asking(t, () => new Promise((resolve, reject) => (fail = reject)), {
    said: (message) =>
      !(
        cancelling &&
        message.type === 'session.event' &&
        ['approval.resolved', 'run.status'].includes(message.event.payload.type)
      ),
  });
  await waitUntil(() => cancelled.forms().length);
  cancelling = true;
  cancelled.client.notify('session/cancel', { sessionId: cancelled.sessionId });
  await waitUntil(() =>
    cancelled.client.serviceRequests.some((message) => message.type === 'run.cancel'),
  );
  fail(new Error('cancelled'));
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(cancelled.said().includes('直接回复即可回答'), false);
  assert.equal(cancelled.replies().length, 0);
});

test('ccdt acp: editor MCP servers are registered locally per session, replaced on load, and removed on close and EOF', async (t) => {
  const commands = [];
  const errors = [];
  const registrations = [];
  const service = Object.assign(new EventEmitter(), {
    protocolVersion: PROTOCOL_VERSION,
    deviceId: randomUUID(),
    serverDeviceId: randomUUID(),
    sessions: new Map(),
    async request(command) {
      if (command.type === 'session.create') {
        // The folder's name stands in for a title.
        assert.equal(command.autoTitle, true);
        const id = randomUUID();
        this.sessions.set(id, { id, device: { id: this.deviceId }, projectPath: here });
        return { sessionId: id };
      }
      if (command.type === 'session.mcp') commands.push(command);
      else assert.equal(command.type, 'session.status');
      return { ok: true };
    },
    send({ type, sessionId, requestId }) {
      assert.equal(type, 'session.subscribe');
      this.emit('message', {
        type: 'session.snapshot',
        requestId,
        session: this.sessions.get(sessionId),
        events: [],
      });
    },
  });
  const client = acpClient(null, () => ({ outcome: 'cancelled' }), {
    connect: async () => connection(service),
    keep: async (made) => made,
    reach: async (made) => made,
    err: (error) => errors.push(error),
    async openSessionMcp(registrationId, configs) {
      const registered = { registrationId, configs, closed: false };
      registrations.push(registered);
      return {
        async close() {
          registered.closed = true;
        },
      };
    },
  });
  t.after(() => client.end());

  const initialized = await client.request('initialize', { protocolVersion: 1 });
  assert.deepEqual(initialized.result.agentCapabilities.mcpCapabilities, { http: true, sse: true });

  const bearer = randomUUID();
  const env = randomUUID();
  const query = randomUUID();
  const url = `http://127.0.0.1:3773/mcp?token=${query}`;
  const httpServer = {
    name: 'orchestrator',
    type: 'http',
    url,
    headers: [{ name: 'Authorization', value: `Bearer ${bearer}` }],
  };
  const stdioServer = {
    name: 'worker',
    command: process.execPath,
    args: ['tool.mjs'],
    env: [{ name: 'TOOL_TOKEN', value: env }],
  };
  const sseServer = { ...httpServer, name: 'legacy', type: 'sse' };
  const first = await client.request('session/new', {
    cwd: here,
    mcpServers: [httpServer, stdioServer, sseServer],
  });
  assert.equal(first.error, undefined);
  const firstId = first.result.sessionId;
  const second = await client.request('session/new', { cwd: here, mcpServers: [httpServer] });
  assert.equal(second.error, undefined);
  const secondId = second.result.sessionId;

  assert.deepEqual(commands, [
    {
      type: 'session.mcp',
      sessionId: firstId,
      registrationId: registrations[0].registrationId,
      servers: ['orchestrator', 'worker', 'legacy'],
    },
    {
      type: 'session.mcp',
      sessionId: secondId,
      registrationId: registrations[1].registrationId,
      servers: ['orchestrator'],
    },
  ]);
  assert.notEqual(registrations[0].registrationId, registrations[1].registrationId);
  const localConfig = JSON.stringify(registrations[0].configs);
  for (const secret of [bearer, env, query]) assert.ok(localConfig.includes(secret));

  // The editor's MCPs still come from this computer when the loaded session belongs to another one.
  service.sessions.get(firstId).device = { id: randomUUID(), name: 'Laptop' };
  const loaded = await client.request('session/load', {
    sessionId: firstId,
    cwd: here,
    mcpServers: [stdioServer],
  });
  assert.equal(loaded.error, undefined);
  assert.equal(commands.at(-1).sessionId, firstId);
  assert.deepEqual(commands.at(-1).servers, ['worker']);
  assert.equal(registrations[0].closed, true);
  assert.equal(registrations[1].closed, false);
  assert.equal(registrations[2].closed, false);

  assert.deepEqual((await client.request('session/close', { sessionId: firstId })).result, {});
  assert.equal(registrations[1].closed, false);
  assert.equal(registrations[2].closed, true);
  assert.equal(commands.at(-1).sessionId, firstId);
  assert.deepEqual(commands.at(-1).servers, []);
  client.end();
  assert.equal(await client.served, 0);
  assert.equal(registrations[1].closed, true);
  assert.equal(client.made[0].ended, true);
  assert.deepEqual(errors, []);
  for (const secret of [bearer, env, query]) {
    assert.equal(JSON.stringify(commands).includes(secret), false);
    assert.equal(JSON.stringify(client.messages).includes(secret), false);
  }
});

test('ccdt acp: a new session offers the models Claude Code last gave in any session, with no run of its own', async (t) => {
  const f = await fixture(t);
  const earlier = await f.connect();
  const made = await earlier.request({ type: 'session.create', title: '先前', projectPath: here });
  f.server.store.append(made.sessionId, randomUUID(), {
    type: 'native.capabilities',
    models: [
      { value: 'default', displayName: 'Default', description: '', supportedEffortLevels: [] },
      { value: 'haiku', displayName: 'Haiku', description: '', supportedEffortLevels: [] },
    ],
    commands: [],
    account: {},
  });
  const client = acpClient(f, () => ({ outcome: 'cancelled' }));
  await client.request('initialize', { protocolVersion: 1, clientCapabilities: {} });
  const created = await client.request('session/new', { cwd: here, mcpServers: [] });
  assert.deepEqual(
    created.result.configOptions[0].options.map((option) => option.value),
    ['default', 'haiku'],
  );
  client.end();
  await client.served;
});

// What Claude said in a session as the client was told it, and as the service recorded it.
const heard = (client, sessionId) =>
  client
    .updates(sessionId)
    .filter((update) => update.sessionUpdate === 'agent_message_chunk')
    .map((update) => update.content.text)
    .join('');
const recorded = (f, sessionId) =>
  f.server.store
    .get(sessionId)
    .events.filter((event) => event.payload.type === 'text.delta')
    .map((event) => event.payload.text)
    .join('');
// A prompt that is never answered fails its test at once, rather than by the time limit.
const answered = (request, ms = 8000) => {
  let timer;
  return Promise.race([
    request,
    new Promise((resolve, reject) => {
      timer = setTimeout(reject, ms, new Error('The client got no answer'));
    }),
  ]).finally(() => clearTimeout(timer));
};
// A client let go of as its test ends, however it does.
const ended = (t, client) => {
  t.after(async () => {
    client.end();
    await client.served;
  });
  return client;
};
// How many connections the service has, as it says of each that it opened and closed.
const connections = (t) => {
  let open = 0;
  t.mock.method(console, 'log', (line) => {
    if (/^Connection \w+ opened/.test(line)) open++;
    else if (/^Connection \w+ closed/.test(line)) open--;
  });
  return () => open;
};
const say = (client, sessionId, text) =>
  client.request('session/prompt', { sessionId, prompt: [{ type: 'text', text }] });
const make = async (client) =>
  (await client.request('session/new', { cwd: here, mcpServers: [] })).result.sessionId;

test('ccdt acp: a turn goes on in full while other sessions are made, loaded, resumed and prompted', async (t) => {
  const f = await fixture(t, 15);
  const earlier = await f.connect();
  const [loaded, resumed] = await Promise.all(
    ['先前一', '先前二'].map(
      async (title) =>
        (await earlier.request({ type: 'session.create', title, projectPath: here })).sessionId,
    ),
  );
  const client = ended(
    t,
    acpClient(f, () => ({ outcome: 'cancelled' })),
  );
  await client.request('initialize', { protocolVersion: 1 });
  const first = await make(client);
  const one = say(client, first, '第一个会话的话。'.repeat(30));
  await waitUntil(() => heard(client, first));
  const second = await make(client);
  const two = say(client, second, '第二个会话的事。'.repeat(20));
  for (const [method, sessionId] of [
    ['session/load', loaded],
    ['session/resume', resumed],
  ])
    assert.equal((await client.request(method, { sessionId, cwd: here })).error, undefined);
  assert.ok(f.server.store.get(first).session.activeRun);
  for (const [turn, sessionId, own, other] of [
    [one, first, '第一个', '第二个'],
    [two, second, '第二个', '第一个'],
  ]) {
    assert.equal((await answered(turn)).result.stopReason, 'end_turn');
    assert.equal(heard(client, sessionId), recorded(f, sessionId));
    assert.ok(heard(client, sessionId).includes(own));
    assert.equal(heard(client, sessionId).includes(other), false);
  }
});

test('ccdt acp: an approval asked for after another session was made still reaches the client', async (t) => {
  const f = await fixture(t, 30);
  const asked = [];
  const client = ended(
    t,
    acpClient(
      f,
      (params) => {
        asked.push(params.sessionId);
        return { outcome: 'selected', optionId: 'allow' };
      },
      {
        connect: async () => {
          const service = await f.connect();
          const request = service.request.bind(service);
          service.request = (command) =>
            request(command.type === 'message.send' ? { ...command, scenario: 'tool' } : command);
          return service;
        },
      },
    ),
  );
  await client.request('initialize', { protocolVersion: 1 });
  const first = await make(client);
  const turn = say(client, first, '先说几句再用工具。'.repeat(10));
  await waitUntil(() => heard(client, first));
  await make(client);
  assert.deepEqual(asked, []);
  assert.equal((await answered(turn)).result.stopReason, 'end_turn');
  assert.deepEqual(asked, [first]);
  assert.ok(
    client
      .updates(first)
      .some(
        (update) => update.sessionUpdate === 'tool_call_update' && update.status === 'completed',
      ),
  );
});

// Longer than the service sends at a time, so that the history comes in parts.
const LONG = '很长的历史。'.repeat(50_000);
const seeded = (texts) => (store) =>
  texts.map((text, index) => {
    const { id } = store.create(randomUUID(), `会话 ${index}`, here, {
      id: randomUUID(),
      name: 'PC',
    });
    store.append(id, randomUUID(), { type: 'text.delta', messageId: randomUUID(), text });
    return id;
  });

test('ccdt acp: two sessions with a long history are loaded at the same time', async (t) => {
  const f = await fixture(t, 2, seeded([`一${LONG}`, `二${LONG}`]));
  const client = ended(
    t,
    acpClient(f, () => ({ outcome: 'cancelled' })),
  );
  await client.request('initialize', { protocolVersion: 1 });
  const loads = await answered(
    Promise.all(
      f.seeded.map((sessionId) => client.request('session/load', { sessionId, cwd: here })),
    ),
  );
  assert.deepEqual(
    loads.map((load) => load.error),
    [undefined, undefined],
  );
  assert.deepEqual(
    f.seeded.map((sessionId) => heard(client, sessionId)[0]),
    ['一', '二'],
  );
});

// Each session's own connection lost in the middle of a message, and made again: one at once, with a history that comes in
// parts, the other only after the service was away for a while.
test('ccdt acp: turns whose connections are lost go on over new ones, with nothing said twice or left out', async (t) => {
  const f = await fixture(t, 10);
  let refused = 0;
  const client = ended(
    t,
    acpClient(f, () => ({ outcome: 'cancelled' }), {
      connect: async () => {
        if (refused && refused--) throw new Error('offline');
        return await f.connect();
      },
    }),
  );
  await client.request('initialize', { protocolVersion: 1 });
  const first = await make(client);
  f.server.store.append(first, randomUUID(), {
    type: 'text.delta',
    messageId: randomUUID(),
    // As much as one page holds, with the turn that follows it.
    text: LONG.slice(0, 100_000),
  });
  const second = await make(client);
  await client.request('session/load', { sessionId: first, cwd: here });
  const turns = [first, second].map((id) => say(client, id, `说给 ${id}。`.repeat(80)));
  const begun = (id) => heard(client, id).includes(`说给 ${id}`);
  await waitUntil(() => begun(first) && begun(second));
  client.links.at(-1).socket.terminate();
  await waitUntil(() => client.links.length === 4);
  const before = heard(client, second);
  refused = 1;
  client.links[1].socket.terminate();
  for (const turn of await answered(Promise.all(turns), 20000))
    assert.equal(turn.result.stopReason, 'end_turn');
  assert.equal(client.links.length, 5);
  assert.equal(heard(client, first), recorded(f, first));
  assert.equal(heard(client, second), recorded(f, second));
  // Lost in the middle of it, not as it was over.
  assert.ok(heard(client, second).length > before.length + 100, `${before.length}`);
  // This computer's own was not lost, and is still the one.
  assert.equal(client.made.length, 1);
});

test('ccdt acp: this computer’s connection lost during a turn is made again with its MCP servers, and holds up no turn', async (t) => {
  const f = await fixture(t, 15);
  let reach;
  const kept = [];
  const client = ended(
    t,
    acpClient(f, () => ({ outcome: 'cancelled' }), {
      keep: async (service, session) => {
        kept.push([service, session.id]);
        // The channel of the second one takes until after the turn.
        if (service === client.made[1]) await new Promise((resolve) => (reach = resolve));
        return service;
      },
      openSessionMcp: async () => ({ close: async () => {} }),
    }),
  );
  await client.request('initialize', { protocolVersion: 1 });
  const { sessionId } = (
    await client.request('session/new', {
      cwd: here,
      mcpServers: [{ name: 'tools', command: 'node', args: [], env: [] }],
    })
  ).result;
  const registered = () => client.serviceRequests.filter((item) => item.type === 'session.mcp');
  assert.equal(registered().length, 1);
  const turn = say(client, sessionId, '一句话。'.repeat(60));
  await waitUntil(() => heard(client, sessionId));
  client.made[0].socket.terminate();
  assert.equal((await answered(turn)).result.stopReason, 'end_turn');
  assert.equal(heard(client, sessionId), recorded(f, sessionId));
  assert.equal(client.links.length, 1);
  assert.equal(client.made.length, 2);
  assert.deepEqual(kept.at(-1), [client.made[1], sessionId]);
  assert.deepEqual(registered()[1], registered()[0]);
  // Nor does a session closed while its prompt waits for that channel: the prompt is answered, and never sent.
  const waiting = say(client, sessionId, '等通道');
  await flushed(client);
  await client.request('session/close', { sessionId });
  assert.deepEqual((await answered(waiting, 500)).result, { stopReason: 'cancelled' });
  reach();
  await flushed(client);
  assert.equal(client.serviceRequests.filter((item) => item.type === 'message.send').length, 1);
  // With no turn under way it is left until something needs it.
  client.made[1].socket.terminate();
  await waitUntil(() => client.made[1].ended);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(client.made.length, 2);
  assert.equal((await client.request('session/list', {})).result.sessions.length, 1);
  assert.equal(client.made.length, 3);
});

test('ccdt acp: a channel several sessions ask for at once is opened once, over one connection', async (t) => {
  const count = connections(t);
  const f = await fixture(t);
  let opened = 0;
  let between;
  let carrying;
  const client = ended(
    t,
    acpClient(f, () => ({ outcome: 'cancelled' }), {
      // As main.mjs does where the first connection has no channel: closed, and another made that has.
      keep: async (service) => {
        if (service === carrying) return service;
        opened++;
        await new Promise((resolve) => setTimeout(resolve, 20));
        await service.close();
        between = true;
        await new Promise((resolve) => setTimeout(resolve, 50));
        return (carrying = await f.connect());
      },
    }),
  );
  await client.request('initialize', { protocolVersion: 1 });
  const made = Promise.all([make(client), make(client), make(client)]);
  // One that needs no channel waits for that connection too.
  await waitUntil(() => between);
  assert.equal((await client.request('session/list', {})).error, undefined);
  const ids = await answered(made);
  const turns = await answered(Promise.all(ids.map((id) => say(client, id, '好'))));
  assert.deepEqual(
    turns.map((turn) => turn.result.stopReason),
    ['end_turn', 'end_turn', 'end_turn'],
  );
  assert.equal(opened, 1);
  assert.equal(client.made.length, 1);
  await waitUntil(() => count() === 4);
});

test('ccdt acp: a session closed or loaded again during its turn answers the prompt as cancelled, and is told of once', async (t) => {
  const f = await fixture(t, 15);
  const client = ended(
    t,
    acpClient(f, () => ({ outcome: 'cancelled' })),
  );
  await client.request('initialize', { protocolVersion: 1 });
  const [closed, loaded] = [await make(client), await make(client)];
  const over = (id) => !f.server.store.get(id).session.activeRun;
  const one = say(client, closed, '一句话。'.repeat(40));
  const two = say(client, loaded, '一句话。'.repeat(40));
  await waitUntil(() => heard(client, closed) && heard(client, loaded));
  assert.deepEqual((await client.request('session/close', { sessionId: closed })).result, {});
  assert.deepEqual((await answered(one, 500)).result, { stopReason: 'cancelled' });
  const said = client.updates(closed).length;

  const again = await client.request('session/load', { sessionId: loaded, cwd: here });
  assert.equal(again.error, undefined);
  const answer = await answered(two, 500);
  assert.deepEqual(answer.result, { stopReason: 'cancelled' });
  // Both turns go on; what the client is told after that is the one session, whole.
  assert.ok(!over(closed) && !over(loaded));
  await waitUntil(() => over(closed) && over(loaded), 8000);
  const since = () =>
    client.messages
      .slice(client.messages.findIndex((message) => message.id === answer.id))
      .filter((message) => message.params?.sessionId === loaded)
      .map((message) => message.params.update)
      .filter((update) => update.sessionUpdate === 'agent_message_chunk')
      .map((update) => update.content.text)
      .join('');
  await waitUntil(() => since().length >= recorded(f, loaded).length);
  assert.equal(since(), recorded(f, loaded));
  assert.equal(client.updates(closed).length, said);
  assert.equal((await say(client, closed, '还在吗')).error.code, -32602);
  assert.equal((await answered(say(client, loaded, '继续'))).result.stopReason, 'end_turn');
});

test('ccdt acp: an approval is answered over the session’s connection as it is by then, lost or loaded again meanwhile', async (t) => {
  const f = await fixture(t);
  let choose;
  let away = 0;
  const client = ended(
    t,
    acpClient(f, () => new Promise((resolve) => (choose = resolve)), {
      connect: async () => {
        if (away) await new Promise((resolve) => setTimeout(resolve, away));
        const service = await f.connect();
        const request = service.request.bind(service);
        service.request = (command) =>
          request(command.type === 'message.send' ? { ...command, scenario: 'tool' } : command);
        return service;
      },
    }),
  );
  await client.request('initialize', { protocolVersion: 1 });
  const id = await make(client);
  const allow = { outcome: 'selected', optionId: 'allow' };
  const lost = say(client, id, '用工具');
  await waitUntil(() => choose);
  client.links[0].socket.terminate();
  await waitUntil(() => client.links[0].ended);
  choose(allow);
  assert.equal((await answered(lost)).result.stopReason, 'end_turn');

  choose = undefined;
  const reloaded = say(client, id, '再用一次');
  await waitUntil(() => choose);
  await client.request('session/load', { sessionId: id, cwd: here });
  assert.equal((await answered(reloaded)).result.stopReason, 'cancelled');
  choose(allow);
  await waitUntil(() => !f.server.store.get(id).session.activeRun);
  assert.deepEqual(
    f.server.store
      .get(id)
      .events.filter((event) => event.payload.type === 'approval.resolved')
      .map((event) => event.payload.allowed),
    [true, true],
  );

  // A turn stopped while the connection is away is stopped over the next.
  choose = undefined;
  const stopped = say(client, id, '第三次');
  await waitUntil(() => choose);
  away = 200;
  const link = client.links.at(-1);
  link.socket.terminate();
  await waitUntil(() => link.ended);
  client.notify('session/cancel', { sessionId: id });
  assert.equal((await answered(stopped)).result.stopReason, 'cancelled');
  assert.equal(f.server.store.get(id).session.activeRun, null);
});

test('ccdt acp: a session at rest whose connection was lost is read again as it is next used', async (t) => {
  const f = await fixture(t);
  const client = ended(
    t,
    acpClient(f, () => assert.fail('answered already')),
  );
  await client.request('initialize', { protocolVersion: 1 });
  const id = await make(client);
  await say(client, id, '第一句');
  client.links[0].socket.terminate();
  await waitUntil(() => client.links[0].ended);
  // Meanwhile a window goes on with it, and allows the tool Claude asks for.
  const window = await f.send(id, 'tool', '窗口里的话');
  const asks = () =>
    f.server.store.get(id).events.find((event) => event.payload.type === 'approval.requested');
  await waitUntil(asks);
  await window.request({
    type: 'approval.reply',
    sessionId: id,
    runId: asks().runId,
    approvalId: asks().payload.approvalId,
    allowed: true,
  });
  await waitUntil(() => !f.server.store.get(id).session.activeRun);
  assert.equal(client.links.length, 1);
  assert.equal((await answered(say(client, id, '第二句'))).result.stopReason, 'end_turn');
  assert.equal(client.links.length, 2);
  assert.ok(heard(client, id).includes('窗口里的话'));
  assert.equal(heard(client, id), recorded(f, id));
  assert.equal(
    client.messages.some((message) => message.method === 'session/request_permission'),
    false,
  );
});

test('ccdt acp: a lost connection is not made again for ever: not for a session deleted meanwhile, nor once refused', async (t) => {
  const f = await fixture(t);
  let refuse;
  let tried = 0;
  const client = ended(
    t,
    acpClient(f, () => new Promise(() => {}), {
      connect: async () => {
        tried++;
        if (refuse) throw refuse;
        const service = await f.connect();
        const request = service.request.bind(service);
        service.request = (command) =>
          request(command.type === 'message.send' ? { ...command, scenario: 'tool' } : command);
        return service;
      },
    }),
  );
  await client.request('initialize', { protocolVersion: 1 });
  const waits = (id) => () =>
    client.messages.some(
      (message) =>
        message.method === 'session/request_permission' && message.params.sessionId === id,
    );
  const settled = async (ms) => {
    const before = tried;
    await new Promise((resolve) => setTimeout(resolve, ms));
    assert.equal(tried, before);
  };
  const window = await f.connect();
  const deleted = await make(client);
  const gone = say(client, deleted, '用工具');
  await waitUntil(waits(deleted));
  refuse = new Error('offline');
  for (const service of [client.made[0], client.links[0]]) service.socket.terminate();
  await waitUntil(() => tried === 4);
  await window.request({
    type: 'run.cancel',
    sessionId: deleted,
    runId: f.server.store.get(deleted).session.activeRun.id,
  });
  await waitUntil(() => !f.server.store.get(deleted).session.activeRun);
  await window.request({ type: 'session.delete', sessionId: deleted });
  refuse = undefined;
  assert.deepEqual((await answered(gone)).result, { stopReason: 'cancelled' });
  await settled(2500);

  const id = await make(client);
  const turn = say(client, id, '用工具');
  await waitUntil(waits(id));
  refuse = Object.assign(new Error('凭据无效'), { code: 'unauthorized' });
  for (const service of [client.made.at(-1), client.links.at(-1)]) service.socket.terminate();
  assert.equal((await answered(turn)).error.message, '凭据无效');
  await settled(1500);
});

test('ccdt acp: every connection is let go of: with its session, by one loaded again, and all as the input ends', async (t) => {
  const count = connections(t);
  const f = await fixture(t, 20);
  const client = acpClient(f, () => ({ outcome: 'cancelled' }));
  await client.request('initialize', { protocolVersion: 1 });
  const [one, two] = [await make(client), await make(client)];
  assert.equal(count(), 3);
  // Two at once take one place between them, whichever is last.
  await Promise.all(
    [1, 2].map(() => client.request('session/load', { sessionId: one, cwd: here })),
  );
  assert.ok((await client.request('session/load', { sessionId: 'none', cwd: here })).error);
  await waitUntil(() => count() === 3);
  await client.request('session/close', { sessionId: one });
  await waitUntil(() => count() === 2);
  // In the middle of a turn, and with a session still being made.
  void say(client, two, '一句话。'.repeat(40));
  await waitUntil(() => heard(client, two));
  void client.request('session/new', { cwd: here, mcpServers: [] });
  client.end();
  assert.equal(await answered(client.served), 0);
  await new Promise((resolve) => setTimeout(resolve, 100));
  await waitUntil(() => count() === 0);
});

test('ccdt acp: a session’s commands are offered once the client has it, and again only when they change', async () => {
  const offers = (...commandDetails) => ({
    type: 'native.capabilities',
    models: [{ value: 'default', displayName: 'Default', description: '' }],
    commands: commandDetails.map((command) => command.name),
    commandDetails,
    account: {},
  });
  const release = { name: 'release', description: '发布', argumentHint: '' };
  const asked = [];
  const f = scripted(
    [
      { id: 'made', title: 'agent', projectPath: here },
      { id: 'terminal', title: '终端里用过', projectPath: here },
    ],
    (command) => {
      asked.push(command.type);
      if (command.type === 'session.create') return { sessionId: 'made' };
    },
  );
  const client = f.client();
  const commands = (sessionId) =>
    client
      .updates(sessionId)
      .filter((update) => update.sessionUpdate === 'available_commands_update')
      .map((update) => update.availableCommands);
  await client.request('initialize', { protocolVersion: 1 });
  // Nothing was ever read of what Claude Code offers: nothing is said of it.
  const bare = await client.request('session/load', { sessionId: 'terminal', cwd: here });
  await flushed(client);
  assert.equal(bare.error, undefined);
  assert.deepEqual(commands('terminal'), []);

  f.past('made', offers(release, { name: 'clear', description: '', argumentHint: '' }));
  const created = await client.request('session/new', { cwd: here, mcpServers: [] });
  await flushed(client);
  assert.deepEqual(commands('made'), [[{ name: 'release', description: '发布' }]]);
  const place = (found) => client.messages.findIndex(found);
  assert.ok(
    place((message) => message.id === created.id) <
      place((message) => message.params?.sessionId === 'made'),
  );
  // What the service holds for the new session is enough: Claude Code is not asked, and the client does not wait.
  assert.equal(asked.includes('session.status'), false);

  // The same again as a run starts, then with an argument.
  f.event('made', offers(release));
  f.event('made', offers({ ...release, argumentHint: '<版本>' }));
  await flushed(client);
  assert.deepEqual(commands('made').slice(1), [
    [{ name: 'release', description: '发布', input: { hint: '<版本>' } }],
  ]);

  // A session whose history has no reading, such as one used in a terminal only, has those last read of any.
  const loaded = await client.request('session/load', { sessionId: 'terminal', cwd: here });
  await flushed(client);
  assert.deepEqual(commands('terminal'), [commands('made').at(-1)]);
  assert.ok(
    place((message) => message.id === loaded.id) <
      place(
        (message) =>
          message.params?.sessionId === 'terminal' &&
          message.params.update.sessionUpdate === 'available_commands_update',
      ),
  );
  client.end();
  await client.served;
});

test('ccdt acp: a command longer than a message is refused and leaves no file; other words with a slash first are saved', async (t) => {
  const f = await fixture(t);
  const earlier = await f.connect();
  const made = await earlier.request({ type: 'session.create', title: '先前', projectPath: here });
  f.server.store.append(made.sessionId, randomUUID(), {
    type: 'native.capabilities',
    models: [{ value: 'default', displayName: 'Default', description: '' }],
    commands: ['release', 'clear'],
    commandDetails: [
      { name: 'release', description: '', argumentHint: '', aliases: ['ship'] },
      { name: 'clear', description: '', argumentHint: '' },
    ],
    account: {},
  });
  const client = acpClient(f, () => ({ outcome: 'cancelled' }));
  await client.request('initialize', { protocolVersion: 1 });
  const { sessionId } = (await client.request('session/new', { cwd: here, mcpServers: [] })).result;
  const long = '长'.repeat(MESSAGE_LIMIT);
  const files = () => (existsSync(f.pastedDir) ? readdirSync(f.pastedDir) : []);
  const embedded = {
    type: 'resource',
    resource: { uri: 'file:///a.txt', mimeType: 'text/plain', text: long },
  };
  for (const name of ['release', 'ship', 'clear']) {
    const refused = await client.request('session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text: `/${name} ${long}` }, embedded],
    });
    assert.equal(refused.error.code, -32602);
    assert.equal(refused.error.message, '命令太长：连同参数不能超过 16000 字。');
    assert.deepEqual(files(), []);
  }
  // With the file apart the command has room, and goes as it is.
  const sent = () =>
    f.server.store
      .get(sessionId)
      .events.filter((event) => event.payload.type === 'message.user')
      .at(-1).payload.text;
  await client.request('session/prompt', {
    sessionId,
    prompt: [{ type: 'text', text: '/release 1.2' }, embedded],
  });
  assert.match(sent(), /^\/release 1\.2\nfile:\/\/\/a\.txt 的内容保存在 "/);
  assert.equal(files().length, 1);
  const { result } = await client.request('session/prompt', {
    sessionId,
    prompt: [{ type: 'text', text: `/tmp 满了：${long}` }],
  });
  assert.equal(result.stopReason, 'end_turn');
  assert.match(sent(), /^完整提示保存在 "/);
  assert.equal(files().length, 2);
  client.end();
  await client.served;
});

test('ccdt acp: this computer’s sessions are listed newest first, those of one folder where it is given', async () => {
  const other = join(here, 'other');
  const session = (id, updatedAt, more) => ({
    id,
    title: `会话 ${id}`,
    projectPath: here,
    updatedAt,
    device: { id: 'here', name: '台式机' },
    ...more,
  });
  const f = scripted([
    session('old', '2026-09-01T00:00:00.000Z', { device: undefined }),
    session('new', '2026-09-03T00:00:00.000Z'),
    session('archived', '2026-09-05T00:00:00.000Z', { archivedAt: '2026-09-06T00:00:00.000Z' }),
    session('apart', '2026-09-02T00:00:00.000Z', { projectPath: other }),
    session('away', '2026-09-04T00:00:00.000Z', { device: { id: 'laptop', name: '笔记本' } }),
    session('odd', '2026-09-04T00:00:00.000Z', { projectPath: 'agent' }),
  ]);
  const client = f.client();
  const init = await client.request('initialize', { protocolVersion: 1 });
  assert.deepEqual(init.result.agentCapabilities.sessionCapabilities, {
    close: {},
    list: {},
    resume: {},
  });
  const ids = async (params) =>
    (await client.request('session/list', params)).result.sessions.map((item) => item.sessionId);
  assert.deepEqual((await client.request('session/list', {})).result, {
    sessions: [
      { sessionId: 'new', cwd: here, title: '会话 new', updatedAt: '2026-09-03T00:00:00.000Z' },
      {
        sessionId: 'apart',
        cwd: other,
        title: '会话 apart',
        updatedAt: '2026-09-02T00:00:00.000Z',
      },
      { sessionId: 'old', cwd: here, title: '会话 old', updatedAt: '2026-09-01T00:00:00.000Z' },
    ],
  });
  assert.deepEqual(await ids({ cwd: here, cursor: null }), ['new', 'old']);
  assert.deepEqual(await ids({ cwd: join(other, '/') }), ['apart']);
  const refused = async (method, params) =>
    assert.equal((await client.request(method, params)).error.code, -32602);
  await refused('session/list', { cwd: 'agent' });
  await refused('session/list', { cursor: '100' });
  await refused('session/new', { cwd: 'agent', mcpServers: [] });
  await refused('session/new', { mcpServers: [] });
  await client.request('session/load', { sessionId: 'new', cwd: here });
  await refused('session/set_mode', { sessionId: 'new', modeId: 'yolo' });
  client.end();
  await client.served;
});

test('ccdt acp: a session resumed says how it stands with nothing of its history, and goes on in full', async () => {
  const updatedAt = '2026-09-01T00:00:00.000Z';
  const f = scripted(
    [{ id: 'work', title: '重构', projectPath: here, updatedAt, permissionMode: 'plan' }],
    (command) => {
      if (command.type === 'session.stats') return { type: 'session.stats', costUsd: 1.5 };
      if (command.type !== 'message.send') return;
      f.event('work', { type: 'message.user', messageId: command.requestId, text: command.text });
      f.event('work', { type: 'thinking.delta', messageId: 'b', text: '想' });
      f.event('work', { type: 'text.delta', messageId: 'c', text: '好了' });
      f.event('work', { type: 'tool.requested', toolId: 'y', name: 'Read', input: '{}' });
      f.event('work', { type: 'tool.result', toolId: 'y', status: 'completed', output: '内容' });
      f.event('work', { type: 'run.status', status: 'completed' });
    },
  );
  f.service.adapter = 'claude-code';
  const call = (toolId, name, input, output) => {
    f.past('work', { type: 'tool.requested', toolId, name, input: JSON.stringify(input) });
    f.past('work', { type: 'tool.result', toolId, status: 'completed', output });
  };
  const past = (payload) => f.past('work', payload);
  past({ type: 'native.capabilities', models: [], commands: ['release'], account: {} });
  past({ type: 'message.user', messageId: 'a', text: '先前的话' });
  past({ type: 'native.mode', permissionMode: 'acceptEdits' });
  past({ type: 'thinking.delta', messageId: 'b0', text: '先前的思考' });
  past({ type: 'text.delta', messageId: 'c0', text: '先前的回复' });
  call('t1', 'TaskCreate', { subject: '读代码' }, 'Task #1 created successfully: 读代码');
  call('t2', 'TaskCreate', { subject: '改代码' }, 'Task #2 created successfully: 改代码');
  call('t3', 'TaskUpdate', { taskId: '1', status: 'completed' }, 'Updated task #1 status');
  past({
    type: 'native.metrics',
    context: { usedTokens: 100, windowTokens: 1000 },
    usage: null,
  });
  past({ type: 'run.error', message: '先前的错误' });
  past({ type: 'run.status', status: 'failed' });

  const client = f.client();
  await client.request('initialize', { protocolVersion: 1 });
  const resumed = await client.request('session/resume', { sessionId: 'work', cwd: here });
  assert.deepEqual(Object.keys(resumed.result), ['modes', 'configOptions']);
  assert.equal(resumed.result.modes.currentModeId, 'plan');
  await flushed(client);
  const state = client.updates('work');
  assert.deepEqual(state, [
    { sessionUpdate: 'session_info_update', title: '重构', updatedAt },
    {
      sessionUpdate: 'available_commands_update',
      availableCommands: [{ name: 'release', description: '' }],
    },
    {
      sessionUpdate: 'plan',
      entries: [
        { content: '读代码', priority: 'medium', status: 'completed' },
        { content: '改代码', priority: 'medium', status: 'pending' },
      ],
    },
    { sessionUpdate: 'usage_update', used: 100, size: 1000 },
    {
      sessionUpdate: 'usage_update',
      used: 100,
      size: 1000,
      cost: { amount: 1.5, currency: 'USD' },
    },
  ]);
  assert.ok(
    client.messages.findIndex((message) => message.id === resumed.id) <
      client.messages.findIndex((message) => message.method === 'session/update'),
  );

  const turn = await client.request('session/prompt', {
    sessionId: 'work',
    prompt: [{ type: 'text', text: '继续' }],
  });
  assert.equal(turn.result.stopReason, 'end_turn');
  assert.deepEqual(kindsOf(client.updates('work').slice(state.length)), [
    'agent_thought_chunk',
    'agent_message_chunk',
    'tool_call',
    'tool_call_update',
  ]);

  // Loaded, the same session has its history told.
  const loader = f.client();
  await loader.request('initialize', { protocolVersion: 1 });
  await loader.request('session/load', { sessionId: 'work', cwd: here });
  await flushed(loader);
  const loaded = loader.updates('work');
  assert.equal(loaded[0].content.text, '先前的话');
  const replayed = kindsOf(loaded);
  for (const kind of ['agent_thought_chunk', 'agent_message_chunk', 'tool_call', 'usage_update'])
    assert.ok(replayed.includes(kind));
  assert.deepEqual(
    replayed.filter((kind) => /session_info|available/.test(kind)),
    ['session_info_update', 'available_commands_update'],
  );
  client.end();
  loader.end();
  await Promise.all([client.served, loader.served]);
});

test('ccdt acp: what happens while the history of a session resumed is read is told', async () => {
  const f = scripted([{ id: 'work', title: '重构', projectPath: here }]);
  f.past('work', { type: 'text.delta', messageId: 'a', text: '先前的回复' });
  const send = f.service.send.bind(f.service);
  f.service.send = (message) => {
    f.event('work', { type: 'text.delta', messageId: 'b', text: '正在说' });
    f.service.send = send;
    // The page as it was before that.
    f.service.emit('message', {
      type: 'session.snapshot',
      requestId: message.requestId,
      session: f.service.sessions.get('work'),
      events: [
        {
          sessionId: 'work',
          sequence: 1,
          payload: { type: 'text.delta', messageId: 'a', text: '先前的回复' },
        },
      ],
    });
  };
  const client = f.client();
  await client.request('initialize', { protocolVersion: 1 });
  await client.request('session/resume', { sessionId: 'work', cwd: here });
  await flushed(client);
  assert.deepEqual(
    client
      .updates('work')
      .filter((update) => update.sessionUpdate === 'agent_message_chunk')
      .map((update) => update.content.text),
    ['正在说'],
  );
  client.end();
  await client.served;
});

test('ccdt acp: a session’s title is told once each time it changes, not the folder’s name it begins with', async () => {
  const f = scripted([{ id: 'made', title: 'agent', projectPath: here }], (command) =>
    command.type === 'session.create' ? { sessionId: 'made' } : undefined,
  );
  const client = f.client();
  await client.request('initialize', { protocolVersion: 1 });
  await client.request('session/new', { cwd: here, mcpServers: [] });
  const titles = async () => {
    await flushed(client);
    return client.updates('made').filter((item) => item.sessionUpdate === 'session_info_update');
  };
  f.updated('made', { updatedAt: '2026-09-01T00:00:00.000Z' });
  assert.deepEqual(await titles(), []);
  const renamed = { title: '修登录', updatedAt: '2026-09-01T00:01:00.000Z' };
  f.updated('made', renamed);
  f.updated('made', { updatedAt: '2026-09-01T00:02:00.000Z' });
  // Claude Code's own title does not take the place of the user's: the service says which one stands.
  f.event('made', { type: 'native.title', title: 'Fix the login' });
  assert.deepEqual(await titles(), [{ sessionUpdate: 'session_info_update', ...renamed }]);
  client.end();
  await client.served;
});

test('ccdt acp: an answer to a permission request that is none of its options approves nothing', async () => {
  const f = scripted([{ id: 'work', title: '重构', projectPath: here }]);
  const asked = [];
  let optionId = 'yes';
  const client = f.client((params) => {
    asked.push(params);
    return { outcome: 'selected', optionId };
  });
  await client.request('initialize', { protocolVersion: 1 });
  await client.request('session/load', { sessionId: 'work', cwd: here });
  const replies = () =>
    client.serviceRequests.filter((message) => message.type === 'approval.reply');
  const ask = async (toolId, name, input) => {
    const before = asked.length;
    f.event('work', { type: 'tool.requested', toolId, name, input: JSON.stringify(input) });
    f.event('work', { type: 'approval.requested', approvalId: toolId, toolId });
    await waitUntil(() => asked.length > before);
    await flushed(client);
  };
  await ask('a', 'Bash', { command: 'ls' });
  await ask('b', 'ExitPlanMode', { plan: '一、改' });
  assert.deepEqual(replies(), []);
  optionId = 'reject';
  await ask('c', 'Bash', { command: 'ls' });
  optionId = 'allow';
  await ask('d', 'Bash', { command: 'ls' });
  optionId = 'acceptEdits';
  await ask('e', 'ExitPlanMode', { plan: '一、改' });
  assert.deepEqual(
    replies().map(({ approvalId, allowed, plan }) => [approvalId, allowed, plan?.mode]),
    [
      ['c', false, undefined],
      ['d', true, undefined],
      ['e', true, 'acceptEdits'],
    ],
  );
  client.end();
  await client.served;
});

test('ccdt acp: notices and compactions go to a client that takes them, and to no other', async () => {
  const f = scripted([{ id: 'work', title: '重构', projectPath: here }]);
  const open = async (method, session) => {
    const client = f.client();
    await client.request('initialize', {
      protocolVersion: 1,
      clientCapabilities: session ? { session } : {},
    });
    await client.request(method, { sessionId: 'work', cwd: here });
    return {
      ...client,
      said: async () => {
        await flushed(client);
        return client
          .updates('work')
          .filter((update) => ['notice', 'compaction_update'].includes(update.sessionUpdate));
      },
    };
  };
  const plain = await open('session/load');
  const declined = await open('session/load', { notices: null, compaction: null });
  const full = await open('session/load', { notices: {}, compaction: {} });
  const event = (payload) => f.event('work', payload);
  event({ type: 'native.notice', text: '额度快用完了\n明天 9:00 重置' });
  event({ type: 'native.notice', text: 'compacting' });
  event({ type: 'native.notice', text: 'compacting' });
  event({ type: 'native.compact', trigger: 'auto', previousTokens: 4000 });
  event({ type: 'native.notice', text: 'compacting' });
  event({ type: 'run.status', status: 'cancelled' });
  const live = await full.said();
  const compactions = [
    { sessionUpdate: 'compaction_update', compactionId: 'compact-2', status: 'in_progress' },
    { sessionUpdate: 'compaction_update', compactionId: 'compact-2', status: 'completed' },
    { sessionUpdate: 'compaction_update', compactionId: 'compact-5', status: 'in_progress' },
    { sessionUpdate: 'compaction_update', compactionId: 'compact-5', status: 'cancelled' },
  ];
  assert.deepEqual(live, [
    {
      sessionUpdate: 'notice',
      severity: 'info',
      title: '额度快用完了',
      description: '明天 9:00 重置',
    },
    ...compactions,
  ]);
  assert.deepEqual(await plain.said(), []);
  assert.deepEqual(await declined.said(), []);
  // The history holds the compactions where they were, by the same IDs, and no notice; a session resumed neither.
  const loaded = await open('session/load', { notices: {}, compaction: {} });
  assert.deepEqual(await loaded.said(), compactions);
  const resumed = await open('session/resume', { notices: {}, compaction: {} });
  assert.deepEqual(await resumed.said(), []);
  for (const client of [plain, declined, full, loaded, resumed]) client.end();
  await Promise.all([plain, declined, full, loaded, resumed].map((client) => client.served));
});

test('ccdt acp: a tool is told by its name and what it was asked; a command that only reads is still one to run', async () => {
  const f = scripted([{ id: 'work', title: '重构', projectPath: here }]);
  const asked = [];
  const client = f.client((params) => {
    asked.push(params);
    return { outcome: 'selected', optionId: 'reject' };
  });
  await client.request('initialize', { protocolVersion: 1 });
  await client.request('session/load', { sessionId: 'work', cwd: here });
  const commands = [
    'cat a.txt',
    'rg TODO src',
    'ls -la',
    "ssh device 'cat /work/agent/a.txt'",
    "sed -n '1,20p' a.txt",
  ];
  for (const [index, command] of commands.entries()) {
    const toolId = `t${index}`;
    f.event('work', { type: 'tool.requested', toolId, name: 'Bash', input: '' });
    f.event('work', { type: 'tool.input', toolId, input: JSON.stringify({ command }) });
    f.event('work', { type: 'approval.requested', approvalId: toolId, toolId });
    f.event('work', { type: 'tool.result', toolId, status: 'denied', output: '' });
  }
  await waitUntil(() => asked.length === commands.length);
  assert.deepEqual(
    asked.map(({ toolCall }) => toolCall),
    commands.map((command, index) => ({
      toolCallId: `t${index}`,
      name: 'Bash',
      title: `Bash: ${command}`,
      kind: 'execute',
      rawInput: { command },
      status: 'pending',
    })),
  );
  f.event('work', {
    type: 'tool.requested',
    toolId: 'read',
    name: 'Read',
    input: JSON.stringify({ file_path: join(here, 'a.txt') }),
  });
  await flushed(client);
  const calls = client.updates('work').filter((update) => update.toolCallId);
  const described = calls.filter((update) => 'title' in update);
  assert.equal(described.length, commands.length * 2 + 1);
  for (const update of described) assert.equal(update.name, update.title.split(':')[0]);
  assert.deepEqual(
    [...new Set(described.map(({ name, kind }) => `${name} ${kind}`))],
    ['Bash execute', 'Read read'],
  );
  // No place in a file is claimed, not even for a tool that names one.
  assert.equal(JSON.stringify(client.messages).includes('"locations"'), false);
  client.end();
  await client.served;
});

test('ccdt acp: a tool result of text blocks alone is their words; other JSON stays as it is', async () => {
  const f = scripted([{ id: 'work', title: '重构', projectPath: here }]);
  const client = f.client();
  await client.request('initialize', { protocolVersion: 1 });
  await client.request('session/load', { sessionId: 'work', cwd: here });
  const outputs = [
    [
      JSON.stringify([
        { type: 'text', text: '查到了' },
        { type: 'text', text: '两处' },
      ]),
      '查到了\n两处',
    ],
    ...['[]', '[1, 2]', '[{"type":"text"}]', '{"type":"text","text":"a"}', '[未完'].map((raw) => [
      raw,
      raw,
    ]),
  ];
  for (const [index, [output]] of outputs.entries())
    f.event('work', { type: 'tool.result', toolId: `t${index}`, status: 'completed', output });
  await flushed(client);
  assert.deepEqual(
    client
      .updates('work')
      .filter((update) => update.toolCallId)
      .map((update) => update.content),
    outputs.map(([, words]) => [{ type: 'content', content: { type: 'text', text: words } }]),
  );
  client.end();
  await client.served;
});

test('ccdt acp: the models Claude Code offers are chosen in the client, with how hard the one chosen reasons', async (t) => {
  const f = await fixture(t);
  const client = acpClient(f, () => ({ outcome: 'cancelled' }));
  await client.request('initialize', { protocolVersion: 1, clientCapabilities: {} });
  const created = await client.request('session/new', { cwd: here, mcpServers: [] });
  const sessionId = created.result.sessionId;
  const shown = (options) =>
    options.map((option) => [option.id, option.category, option.currentValue]);
  // Before Claude Code has said which models there are, the session's own is the one offered.
  assert.deepEqual(shown(created.result.configOptions), [
    ['model', 'model', 'default'],
    ['mode', 'mode', 'auto'],
  ]);
  const options = () =>
    client
      .updates(sessionId)
      .filter((update) => update.sessionUpdate === 'config_option_update')
      .at(-1)?.configOptions;
  const until = async (check) => {
    while (!check()) await new Promise((resolve) => setTimeout(resolve, 10));
  };
  // Claude Code says what it offers, as it does when a run starts: the client is offered its models.
  client.links[0].emit('message', {
    type: 'session.event',
    event: {
      sessionId,
      sequence: 1000,
      payload: {
        type: 'native.capabilities',
        models: [
          {
            value: 'default',
            displayName: 'Default',
            description: '推荐',
            resolvedModel: 'claude-opus-5-5',
            source: 'native',
            supportedEffortLevels: ['low', 'high'],
          },
          {
            value: 'haiku',
            displayName: 'Haiku',
            description: '最快',
            source: 'native',
            supportedEffortLevels: [],
          },
        ],
        account: {},
        commands: [],
      },
    },
  });
  await until(() => options());
  assert.deepEqual(
    options()[0].options.map((option) => option.value),
    ['default', 'haiku'],
  );
  assert.deepEqual(
    options()[1].options.map((option) => option.value),
    ['default', 'low', 'high'],
  );
  assert.equal(options()[1].category, 'thought_level');
  // Effort, then a model, chosen in the client are the session's; a model starts at its own default effort.
  const effort = await client.request('session/set_config_option', {
    sessionId,
    configId: 'effort',
    value: 'high',
  });
  assert.equal(effort.result.configOptions[1].currentValue, 'high');
  assert.equal((await f.connect()).sessions.get(sessionId).effort, 'high');
  const model = await client.request('session/set_config_option', {
    sessionId,
    configId: 'model',
    value: 'haiku',
  });
  assert.deepEqual(shown(model.result.configOptions), [
    ['model', 'model', 'haiku'],
    ['mode', 'mode', 'auto'],
  ]);
  const session = (await f.connect()).sessions.get(sessionId);
  assert.equal(session.model, 'haiku');
  assert.equal(session.effort, null);
  assert.equal(
    (
      await client.request('session/set_config_option', {
        sessionId,
        configId: 'model',
        value: 'gpt',
      })
    ).error.code,
    -32602,
  );
  // The mode is an option too, and still told as a mode.
  await client.request('session/set_config_option', { sessionId, configId: 'mode', value: 'plan' });
  assert.ok(
    client
      .updates(sessionId)
      .some(
        (update) =>
          update.sessionUpdate === 'current_mode_update' && update.currentModeId === 'plan',
      ),
  );
  // A model chosen in a window shows in the client.
  await (
    await f.connect()
  ).request({ type: 'session.configure', sessionId, permissionMode: 'plan', model: null });
  await until(() => options()?.[0].currentValue === 'default');
  client.end();
  await client.served;
});

test('a prompt is the text of its blocks: files referred to by address, embedded ones with their text, pictures as quoted paths', () => {
  const sample = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const saved = [];
  const saveImage = (bytes, extension) => {
    saved.push({ bytes: Buffer.from(bytes), extension });
    return `/tmp/pasted/img-${saved.length}.${extension}`;
  };
  const localFile = process.platform === 'win32' ? 'C:\\tmp\\shot.png' : '/tmp/shot.png';
  assert.equal(
    promptText(
      [
        { type: 'text', text: '看看' },
        { type: 'resource_link', uri: 'file:///a.ts', name: 'a.ts' },
        { type: 'resource', resource: { uri: 'file:///b.ts', text: 'x = 1' } },
        { type: 'image', data: sample.toString('base64'), mimeType: 'image/png' },
        {
          type: 'image',
          data: '',
          mimeType: 'image/png',
          uri: pathToFileURL(localFile).href,
        },
        {
          type: 'resource',
          resource: {
            uri: 'file:///c.jpg',
            mimeType: 'image/jpeg; charset=binary',
            blob: sample.toString('base64'),
          },
        },
        { type: 'audio', data: 'AAAA', mimeType: 'audio/wav' },
      ],
      { saveImage },
    ),
    `看看\n@file:///a.ts\n@file:///b.ts\n\`\`\`\nx = 1\n\`\`\`\n"/tmp/pasted/img-1.png"\n"${localFile}"\n"/tmp/pasted/img-2.jpg"`,
  );
  assert.deepEqual(saved, [
    { bytes: sample, extension: 'png' },
    { bytes: sample, extension: 'jpg' },
  ]);

  // Every image block is validated before any file is written.
  let writes = 0;
  assert.throws(
    () =>
      promptText(
        [
          { type: 'image', data: sample.toString('base64'), mimeType: 'image/png' },
          { type: 'image', data: sample.toString('base64'), mimeType: 'image/svg+xml' },
        ],
        {
          saveImage: () => {
            writes++;
            return '/tmp/never.png';
          },
        },
      ),
    (error) => error.code === -32602 && /不支持的图片格式/.test(error.message),
  );
  assert.equal(writes, 0);
  // Claude Code's Read does not take a BMP for a picture.
  assert.throws(
    () =>
      promptText([{ type: 'image', data: sample.toString('base64'), mimeType: 'image/bmp' }], {
        saveImage,
      }),
    (error) => error.code === -32602 && /不支持的图片格式/.test(error.message),
  );
  assert.throws(
    () => promptText([{ type: 'image', data: '', mimeType: 'image/png' }], { saveImage }),
    (error) => error.code === -32602 && /图片内容为空/.test(error.message),
  );
  assert.throws(
    () => promptText([{ type: 'image', data: 'not!base64', mimeType: 'image/png' }], { saveImage }),
    (error) => error.code === -32602 && /图片数据无效/.test(error.message),
  );
  assert.throws(
    () =>
      promptText(
        [
          {
            type: 'image',
            data: 'A'.repeat(Math.ceil(PASTED_LIMIT / 3) * 4 + 4),
            mimeType: 'image/png',
          },
        ],
        { saveImage },
      ),
    (error) => error.code === -32602 && /20 MB/.test(error.message),
  );
});

test('ccdt acp: image prompts are saved locally as quoted paths, expired files are cleared, and image tool results pass back as ACP images', async (t) => {
  const f = await fixture(t);
  const client = acpClient(f, () => ({ outcome: 'cancelled' }));
  await client.request('initialize', { protocolVersion: 1, clientCapabilities: {} });
  const created = await client.request('session/new', { cwd: here, mcpServers: [] });
  const sessionId = created.result.sessionId;
  const pngBase64 =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const png = Buffer.from(pngBase64, 'base64');

  // An invalid image prompt fails with -32602 and creates no file.
  const bad = await client.request('session/prompt', {
    sessionId,
    prompt: [{ type: 'image', data: 'bad!data', mimeType: 'image/png' }],
  });
  assert.equal(bad.error.code, -32602);
  assert.equal(existsSync(f.pastedDir), false);

  // Seed a stale (>7d) and a fresh file in pastedDir before the first valid image prompt.
  mkdirSync(f.pastedDir, { recursive: true });
  const stale = join(f.pastedDir, 'stale.png');
  const fresh = join(f.pastedDir, 'fresh.png');
  writeFileSync(stale, png);
  writeFileSync(fresh, png);
  const eightDaysAgo = new Date(Date.now() - 8 * 24 * 3600 * 1000);
  utimesSync(stale, eightDaysAgo, eightDaysAgo);

  // Image-only prompt (no text block) succeeds, saves the bytes privately, clears stale files, and formats as a
  // quoted path that the desktop client renders as a picture chip.
  const replied = await client.request('session/prompt', {
    sessionId,
    prompt: [{ type: 'image', data: pngBase64, mimeType: 'image/png' }],
  });
  assert.equal(replied.result.stopReason, 'end_turn');
  assert.equal(existsSync(stale), false);
  assert.equal(existsSync(fresh), true);
  const savedName = readdirSync(f.pastedDir).find((name) => name !== 'fresh.png');
  assert.ok(savedName && /\.png$/.test(savedName));
  const savedPath = join(f.pastedDir, savedName);
  assert.deepEqual(readFileSync(savedPath), png);
  if (process.platform !== 'win32') assert.equal(statSync(savedPath).mode & 0o777, 0o600);
  const sentUser = f.server.store
    .get(sessionId)
    .events.filter((event) => event.payload.type === 'message.user')
    .at(-1).payload.text;
  assert.equal(sentUser, `"${savedPath}"`);
  assert.deepEqual(pieces(sentUser, process.platform === 'win32'), [{ path: savedPath }]);

  // Tool results with Claude/MCP image blocks become ACP image content instead of truncated JSON text.
  const output = JSON.stringify([
    { type: 'text', text: '截图' },
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: pngBase64 } },
  ]);
  f.server.store.append(sessionId, randomUUID(), {
    type: 'tool.requested',
    toolId: 'img-read',
    name: 'Read',
    input: JSON.stringify({ file_path: '/tmp/shot.png' }),
    target: 'Linux',
  });
  f.server.store.append(sessionId, randomUUID(), {
    type: 'tool.result',
    toolId: 'img-read',
    status: 'completed',
    output,
    exitCode: null,
  });
  client.links[0].emit('message', {
    type: 'session.event',
    event: {
      sessionId,
      sequence: 3000,
      payload: {
        type: 'tool.result',
        toolId: 'img-read',
        status: 'completed',
        output,
        exitCode: null,
      },
    },
  });
  const imageUpdate = () =>
    client
      .updates(sessionId)
      .find(
        (update) => update.sessionUpdate === 'tool_call_update' && update.toolCallId === 'img-read',
      );
  while (!imageUpdate()) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(imageUpdate().content, [
    { type: 'content', content: { type: 'text', text: '截图' } },
    { type: 'content', content: { type: 'image', mimeType: 'image/png', data: pngBase64 } },
  ]);

  // Replaying the session via session/load delivers the same structured image block too.
  const loader = acpClient(f, () => ({ outcome: 'cancelled' }));
  await loader.request('initialize', { protocolVersion: 1, clientCapabilities: {} });
  await loader.request('session/load', { sessionId, cwd: here, mcpServers: [] });
  const replayedImage = loader
    .updates(sessionId)
    .find(
      (update) => update.sessionUpdate === 'tool_call_update' && update.toolCallId === 'img-read',
    );
  assert.deepEqual(replayedImage?.content, [
    { type: 'content', content: { type: 'text', text: '截图' } },
    { type: 'content', content: { type: 'image', mimeType: 'image/png', data: pngBase64 } },
  ]);

  client.end();
  loader.end();
  await Promise.all([client.served, loader.served]);
});

// A picture is a file on the computer ccdt acp runs on. For a session on another computer the message says which
// computer it is on, and this one is brought online for Claude to reach it there; for one on this computer, nothing.
test('ccdt acp: for a session on another computer, a picture says which computer it is on, and this one is reached', async (t) => {
  const f = await fixture(t);
  const reached = [];
  const client = acpClient(f, () => ({ outcome: 'cancelled' }), {
    reach: async (service) => {
      reached.push(service);
      return service;
    },
  });
  await client.request('initialize', { protocolVersion: 1, clientCapabilities: {} });
  const sessionId = (await client.request('session/new', { cwd: here, mcpServers: [] })).result
    .sessionId;
  const png =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  const sent = () =>
    f.server.store
      .get(sessionId)
      .events.filter((event) => event.payload.type === 'message.user')
      .at(-1).payload.text;
  // On this computer: the path alone.
  await client.request('session/prompt', {
    sessionId,
    prompt: [{ type: 'image', data: png, mimeType: 'image/png' }],
  });
  assert.match(sent(), /^"[^"]+\.png"$/);
  assert.equal(reached.length, 0);
  // As the session is on another computer: which computer the file is on, by this one's name.
  const [service] = client.made;
  client.links[0].sessions.get(sessionId).device = { id: randomUUID(), name: '笔记本' };
  service.devices = [{ id: service.deviceId, name: '台式机', ready: true }];
  await client.request('session/prompt', {
    sessionId,
    prompt: [
      { type: 'text', text: '看图' },
      { type: 'image', data: png, mimeType: 'image/png' },
    ],
  });
  assert.match(sent(), /^看图\n"[^"]+\.png"（在电脑“台式机”上）$/);
  assert.equal(reached.length, 1);
  // Words alone need nothing of this computer.
  await client.request('session/prompt', { sessionId, prompt: [{ type: 'text', text: '好' }] });
  assert.equal(sent(), '好');
  assert.equal(reached.length, 1);
  client.end();
  await client.served;
});

// What a message has no room for becomes files as pictures do: the files the editor embedded first, each apart under
// its own name, so that what the user wrote stays in the message; only what is still too long is written whole.
test('ccdt acp: a prompt longer than a message writes the files the editor embedded apart, and the rest whole if still too long', async (t) => {
  const f = await fixture(t);
  const reached = [];
  const client = acpClient(f, () => ({ outcome: 'cancelled' }), {
    reach: async (service) => {
      reached.push(service);
      return service;
    },
  });
  await client.request('initialize', { protocolVersion: 1, clientCapabilities: {} });
  const sessionId = (await client.request('session/new', { cwd: here, mcpServers: [] })).result
    .sessionId;
  const ask = async (prompt) =>
    assert.equal(
      (await client.request('session/prompt', { sessionId, prompt })).result.stopReason,
      'end_turn',
    );
  const sent = () =>
    f.server.store
      .get(sessionId)
      .events.filter((event) => event.payload.type === 'message.user')
      .at(-1).payload.text;
  const uri = pathToFileURL(join(here, '主程序.ts')).href;
  const embedded = (text) => ({
    type: 'resource',
    resource: { uri, mimeType: 'text/plain', text },
  });

  // What fits stays in the message, an embedded file too.
  await ask([{ type: 'text', text: '解释一下' }, embedded('const a = 1;')]);
  assert.equal(sent(), `解释一下\n@${uri}\n\`\`\`\nconst a = 1;\n\`\`\``);
  assert.equal(existsSync(f.pastedDir), false);

  const code = 'x'.repeat(MESSAGE_LIMIT);
  await ask([{ type: 'text', text: '解释一下' }, embedded(code)]);
  const [copy] = readdirSync(f.pastedDir);
  assert.match(copy, /-主程序\.ts$/);
  const copyPath = join(f.pastedDir, copy);
  assert.equal(readFileSync(copyPath, 'utf8'), code);
  if (process.platform !== 'win32') assert.equal(statSync(copyPath).mode & 0o777, 0o600);
  assert.equal(sent(), `解释一下\n${uri} 的内容保存在 "${copyPath}"`);
  assert.equal(reached.length, 0);

  // What the user wrote is itself too long, for a session on another computer: the whole is written, the message
  // says where and on which computer.
  const [service] = client.made;
  client.links[0].sessions.get(sessionId).device = { id: randomUUID(), name: '笔记本' };
  service.devices = [{ id: service.deviceId, name: '台式机', ready: true }];
  const long = '长'.repeat(MESSAGE_LIMIT + 1);
  await ask([{ type: 'text', text: long }]);
  assert.equal(reached.length, 1);
  const whole = join(
    f.pastedDir,
    readdirSync(f.pastedDir).find((name) => name !== copy),
  );
  assert.equal(readFileSync(whole, 'utf8'), long);
  assert.equal(
    sent(),
    `完整提示保存在 "${whole}"（在电脑“台式机”上），请完整读取后按其中内容回复。`,
  );
  client.end();
  await client.served;
});

test('with -p, -r takes the session it continues, as claude -p’s does; alone it still opens the list', () => {
  assert.deepEqual(printing(['-p', '-r', 'abc', '继续']), ['-p', '--session', 'abc', '继续']);
  assert.deepEqual(printing(['--resume', 'abc', '--print', 'x']), [
    '--session',
    'abc',
    '--print',
    'x',
  ]);
  assert.deepEqual(printing(['-r']), ['-r']);
  assert.deepEqual(printing(['-r', '--all']), ['-r', '--all']);
});

test('ccdt acp: Claude Code’s task list is the session’s plan, given whole each time it changes; how full the context is, a usage update', async (t) => {
  const f = await fixture(t);
  const client = acpClient(f, () => ({ outcome: 'cancelled' }));
  await client.request('initialize', { protocolVersion: 1, clientCapabilities: {} });
  const created = await client.request('session/new', { cwd: here, mcpServers: [] });
  const sessionId = created.result.sessionId;
  let sequence = 2000;
  const event = (payload) =>
    client.links[0].emit('message', {
      type: 'session.event',
      event: { sessionId, sequence: sequence++, payload },
    });
  const call = (toolId, name, input, output) => {
    event({ type: 'tool.requested', toolId, name, input: JSON.stringify(input), target: 'Linux' });
    event({ type: 'tool.result', toolId, status: 'completed', output, exitCode: null });
  };
  call('a', 'TaskCreate', { subject: '读代码' }, 'Task #1 created successfully: 读代码');
  call('b', 'TaskCreate', { subject: '改代码' }, 'Task #2 created successfully: 改代码');
  call('c', 'TaskUpdate', { taskId: '1', status: 'in_progress' }, 'Updated task #1 status');
  const plans = () => client.updates(sessionId).filter((update) => update.sessionUpdate === 'plan');
  while (plans().length < 3) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(plans().at(-1).entries, [
    { content: '读代码', priority: 'medium', status: 'in_progress' },
    { content: '改代码', priority: 'medium', status: 'pending' },
  ]);
  const context = {
    model: 'claude-opus-5-5',
    usedTokens: 29799.4,
    windowTokens: 1_000_000,
    percentage: 3,
  };
  event({ type: 'native.metrics', context: null, usage: null });
  event({
    type: 'native.metrics',
    context: { ...context, measuredAt: new Date().toISOString(), categories: [] },
    usage: null,
  });
  const usage = () =>
    client.updates(sessionId).filter((update) => update.sessionUpdate === 'usage_update');
  while (!usage().length) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(usage(), [{ sessionUpdate: 'usage_update', used: 29799, size: 1_000_000 }]);
  client.end();
  await client.served;
});

// A service running Claude Code, as ccdt acp sees it: `count` says what the service counts once a prompt's turn ends.
function counting(f, count, extra = {}) {
  let client;
  let sessionId;
  client = acpClient(f, () => ({ outcome: 'cancelled' }), {
    ...extra,
    said: (message) => {
      const payload = message.event?.payload;
      if (
        message.type !== 'session.event' ||
        message.event.sessionId !== sessionId ||
        payload?.type !== 'run.status' ||
        payload.status !== 'completed'
      )
        return;
      const messageId = client.serviceRequests
        .filter((item) => item.type === 'message.send')
        .at(-1)?.requestId;
      // Between the service's own numbers, so that what it says next is not taken for said already.
      let sequence = message.event.sequence;
      setTimeout(() => {
        for (const counted of count(messageId))
          client.links[0].emit('message', {
            type: 'session.event',
            event: { sessionId, sequence: (sequence += 0.01), payload: counted },
          });
      }, 50);
    },
  });
  return {
    client,
    async open() {
      await client.request('initialize', { protocolVersion: 1, clientCapabilities: {} });
      sessionId = (await client.request('session/new', { cwd: here, mcpServers: [] })).result
        .sessionId;
      const service = client.links[0];
      service.adapter = 'claude-code';
      const request = service.request.bind(service);
      service.request = (message) =>
        message.type === 'session.stats'
          ? Promise.resolve({ type: 'session.stats', sessionId, costUsd: 1.25 })
          : request(message);
      return sessionId;
    },
  };
}
const stats = (messageId, figures) => ({
  type: 'turn.stats',
  messageId,
  requests: 2,
  inputTokens: 12.4,
  outputTokens: 340,
  cacheReadTokens: 20000,
  cacheCreationTokens: 1500,
  modelMs: 4200,
  ttftMs: 800,
  outputPerSecond: 60,
  partial: false,
  ...figures,
});

test('ccdt acp: the tokens a prompt took come with its answer, and the session’s cost with how full the context is', async (t) => {
  const f = await fixture(t);
  const metrics = {
    type: 'native.metrics',
    context: {
      model: 'claude-opus-5-5',
      usedTokens: 21000,
      windowTokens: 1_000_000,
      percentage: 2,
      measuredAt: new Date().toISOString(),
      categories: [],
    },
    usage: null,
  };
  const { client, open } = counting(f, (messageId) => [
    // The service measures a turn more than once; the same measure is told once.
    metrics,
    metrics,
    // Another message's figures are not this prompt's.
    stats(randomUUID(), { inputTokens: 1 }),
    stats(messageId, { partial: true, outputTokens: 100 }),
    stats(messageId),
  ]);
  const sessionId = await open();
  const replied = await client.request('session/prompt', {
    sessionId,
    prompt: [{ type: 'text', text: '看一下' }],
  });
  assert.deepEqual(replied.result, {
    stopReason: 'end_turn',
    usage: {
      inputTokens: 12,
      outputTokens: 340,
      cachedReadTokens: 20000,
      cachedWriteTokens: 1500,
      totalTokens: 21852,
    },
  });
  const usage = () =>
    client.updates(sessionId).filter((update) => update.sessionUpdate === 'usage_update');
  await waitUntil(() => usage().some((update) => update.cost));
  assert.deepEqual(usage(), [
    { sessionUpdate: 'usage_update', used: 21000, size: 1_000_000 },
    {
      sessionUpdate: 'usage_update',
      used: 21000,
      size: 1_000_000,
      cost: { amount: 1.25, currency: 'USD' },
    },
  ]);
  client.end();
  await client.served;
});

test('ccdt acp: a prompt whose figures do not come in time is answered without them', async (t) => {
  const f = await fixture(t);
  const { client, open } = counting(f, () => [], { statsWaitMs: 200 });
  const sessionId = await open();
  const started = Date.now();
  const replied = await client.request('session/prompt', {
    sessionId,
    prompt: [{ type: 'text', text: '看一下' }],
  });
  assert.deepEqual(replied.result, { stopReason: 'end_turn' });
  assert.ok(Date.now() - started >= 200);
  client.end();
  await client.served;
});

test('ccdt acp: a turn after which the session has cost no more, as after /cost, is answered at once', async (t) => {
  const f = await fixture(t);
  const spent = {
    type: 'native.metrics',
    context: null,
    usage: {
      costUsd: 0.5,
      inputTokens: 100,
      outputTokens: 20,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      measuredAt: new Date().toISOString(),
    },
  };
  // The first prompt costs 0.5 and is counted; the second leaves the cost as it was, and nothing is counted for it.
  let prompts = 0;
  const { client, open } = counting(
    f,
    (messageId) => (++prompts === 1 ? [spent, stats(messageId)] : [spent]),
    { statsWaitMs: 4000 },
  );
  const sessionId = await open();
  const first = await client.request('session/prompt', {
    sessionId,
    prompt: [{ type: 'text', text: '看一下' }],
  });
  assert.ok(first.result.usage);
  const started = Date.now();
  const second = await client.request('session/prompt', {
    sessionId,
    prompt: [{ type: 'text', text: '/cost' }],
  });
  assert.deepEqual(second.result, { stopReason: 'end_turn' });
  assert.ok(Date.now() - started < 3000);
  client.end();
  await client.served;
});

// Sessions the plan quota refused, which the service takes up again after the reset, as it finds them when it starts.
const refused = (count) => (store) =>
  Array.from({ length: count }, () => {
    const { id } = store.create(randomUUID(), '额度用尽', here, {
      id: randomUUID(),
      name: 'PC',
    });
    const runId = randomUUID();
    const said = [
      { type: 'message.user', messageId: randomUUID(), text: '做完它' },
      { type: 'run.error', code: 'claude_failed', message: 'You’ve hit your 5-hour limit' },
      { type: 'run.status', status: 'failed', connectionId: randomUUID() },
    ];
    for (const payload of said) store.append(id, runId, payload);
    store.saveLimit(id, Date.now() + 3600_000, 0);
    return id;
  });

test('a run the quota refused still fails, and says when it goes on by itself; status tells, a queued message waits, stop cancels', async (t) => {
  const f = await fixture(t, 2, refused(1));
  const [id] = f.seeded;
  const { resetsAt } = f.server.store.get(id).session.usageLimit;
  const at = clock(resetsAt);
  const a = f.run();
  assert.equal(await wait(a.context, { json: true }, id), EXIT.failed);
  assert.equal(a.json().state, 'failed');
  assert.equal(a.json().continues_at, resetsAt);
  assert.ok(a.err.length === 0 && next(a.json()).includes(`额度 ${at} 重置后会自动继续`));
  // On this computer it goes on only with something else that keeps it online: without, nothing is promised.
  const b = f.run();
  assert.equal(await wait({ ...b.context, carried: () => false }, {}, id), EXIT.failed);
  assert.doesNotMatch(b.err.join('\n'), /自动继续/);
  const seen = f.run();
  await status(seen.context, { json: true }, id);
  assert.deepEqual(seen.json().usage_limit, { resets_at: resetsAt, continues: true });
  await status(seen.context, {}, id);
  assert.ok(seen.out.at(-1).includes(`额度已用尽，${at} 重置后自动继续`));
  const told = f.run();
  await tell(told.context, { queue: true, json: true }, id, '之后做这个');
  assert.deepEqual(told.json(), {
    session_id: id,
    sent: false,
    queued: { count: 1, paused: false },
  });
  const stopped = f.run();
  assert.equal(await stop(stopped.context, {}, id), EXIT.done);
  assert.deepEqual(stopped.err, ['已取消自动继续。']);
  assert.equal(f.server.store.get(id).session.usageLimit, undefined);
  assert.equal(await stop(stopped.context, {}, id), EXIT.done);
  assert.equal(stopped.err.at(-1), '这个会话没有在运行。');
});

test('a time ahead is the clock’s alone today, with its date on another day', () => {
  const now = new Date(2026, 11, 24, 20, 0);
  assert.equal(clock(new Date(2026, 11, 24, 23, 5), now), '23:05');
  assert.equal(clock(new Date(2026, 11, 25, 0, 30), now), '12月25日 00:30');
});

test('ccdt acp: a prompt the quota refused fails and says when it goes on; cancelling then cancels that', async (t) => {
  const f = await fixture(t);
  const resetsAt = new Date(Date.now() + 3600_000).toISOString();
  const client = acpClient(f, () => ({ outcome: 'cancelled' }), {
    // The simulation's failed run, which the service says is to be taken up again.
    connect: async () => {
      const service = await f.connect();
      const request = service.request.bind(service);
      service.request = (command) =>
        request(command.type === 'message.send' ? { ...command, scenario: 'error' } : command);
      return service;
    },
    said: (message) => {
      if (message.type === 'session.updated')
        message.session.usageLimit = { resetsAt, continues: true };
    },
  });
  await client.request('initialize', { protocolVersion: 1, clientCapabilities: {} });
  const created = await client.request('session/new', { cwd: here, mcpServers: [] });
  const { sessionId } = created.result;
  const answer = await client.request('session/prompt', {
    sessionId,
    prompt: [{ type: 'text', text: '做完它' }],
  });
  assert.ok(answer.error.message.endsWith(`；额度 ${clock(resetsAt)} 重置后会自动继续。`));
  await waitUntil(() => !f.server.store.get(sessionId).session.activeRun);
  client.notify('session/cancel', { sessionId });
  await waitUntil(() =>
    client.serviceRequests.some((command) => command.type === 'run.continue.cancel'),
  );
  client.end();
  assert.equal(await client.served, 0);
});

test('ccdt stop closes the terminal of ccdt a session is open in', async () => {
  const sessionId = randomUUID();
  const terminalId = randomUUID();
  const requests = [];
  const service = {
    sessions: new Map([
      [
        sessionId,
        {
          id: sessionId,
          title: '终端里',
          projectPath: here,
          updatedAt: new Date().toISOString(),
          activeRun: {
            id: terminalId,
            status: 'running',
            connectionId: randomUUID(),
            surface: 'terminal',
            activity: 'working',
            holder: '办公室电脑',
          },
        },
      ],
    ]),
    request: async (command) => {
      requests.push(command);
      return { type: 'response', ok: true };
    },
  };
  const err = [];
  const context = {
    here,
    out: () => {},
    err: (text) => err.push(text),
    connect: async () => service,
    release: async () => {},
  };
  assert.equal(await stop(context, {}, sessionId.slice(0, 8)), EXIT.done);
  assert.deepEqual(requests, [{ type: 'terminal.close', sessionId, terminalId }]);
  assert.deepEqual(err, ['已停止。']);
});

test('a terminal is followed to where Claude has said what it had to, or it waits for a choice made there', () => {
  const event = (sequence, payload) => ({ sessionId: 's', runId: 'r', sequence, payload });
  const status = (activity) => ({
    type: 'run.status',
    status: 'running',
    connectionId: 'c',
    surface: 'terminal',
    activity,
  });
  const followed = new Follow('s');
  followed.apply(event(1, status('working')));
  assert.equal(followed.stopped({}), undefined);
  followed.apply(event(2, status('waiting')));
  assert.deepEqual(followed.stopped({}), { state: 'awaiting_terminal' });
  assert.equal(next(followed.result(followed.stopped({}))).includes('到终端里处理'), true);
  assert.equal(followed.result(followed.stopped({})).result, '');
  followed.apply(event(3, status('working')));
  // The CLI records the turn as it ends.
  followed.apply(event(4, { type: 'message.user', messageId: 'b', text: '写个文件' }));
  followed.apply(event(5, { type: 'text.delta', messageId: 'm1', text: '写好了。' }));
  followed.apply(event(6, status('idle')));
  assert.deepEqual(followed.stopped({}), { state: 'completed' });
  assert.equal(followed.reply(), '写好了。');
});

test('ccdt tell types into the terminal a session is open in, and at rest returns once its CLI took it up', async () => {
  const sessionId = randomUUID();
  const terminalId = randomUUID();
  const requests = [];
  const run = (activity) => ({
    id: terminalId,
    status: 'running',
    connectionId: randomUUID(),
    surface: 'terminal',
    activity,
    holder: '办公室电脑',
  });
  const session = { id: sessionId, title: '终端里', projectPath: here, activeRun: run('idle') };
  const service = Object.assign(new EventEmitter(), {
    sessions: new Map([[sessionId, session]]),
    request: async (command) => {
      requests.push(command);
      // The CLI takes it up a moment later.
      setTimeout(() => {
        session.activeRun = run('working');
        service.emit('message', { type: 'session.updated', session });
      }, 50);
      return { type: 'response', ok: true };
    },
  });
  const out = [];
  const err = [];
  const context = {
    here,
    out: (text) => out.push(text),
    err: (text) => err.push(text),
    connect: async () => service,
    release: async () => {},
    keep: async () => assert.fail('a terminal needs no execution channel kept'),
  };
  assert.equal(await tell(context, { json: true }, sessionId.slice(0, 8), ' 改一下 '), EXIT.done);
  assert.deepEqual(requests, [{ type: 'terminal.send', sessionId, terminalId, text: '改一下' }]);
  assert.equal(session.activeRun.activity, 'working');
  assert.deepEqual(JSON.parse(out[0]), {
    session_id: sessionId,
    sent: true,
    joined: false,
    terminal: true,
  });
  assert.match(err[0], /已发到终端/);
  // At work, its CLI takes it up in the turn under way.
  out.length = err.length = 0;
  assert.equal(await tell(context, {}, sessionId.slice(0, 8), '再改'), EXIT.done);
  assert.match(err[0], /已追加到正在进行的这一轮/);
});

test('ccdt tell, tell --queue and -p accept multi-line UTF-8 split across pipe chunks', async () => {
  const sessionId = randomUUID();
  const ref = sessionId.slice(0, 8);
  const terminalId = randomUUID();
  const activeRun = { id: terminalId, surface: 'terminal', activity: 'working' };
  const requests = [];
  const service = {
    sessions: new Map([[sessionId, { id: sessionId, activeRun }]]),
    async request(command) {
      requests.push(command);
      return { requestId: randomUUID() };
    },
  };
  const context = {
    out() {},
    err() {},
    connect: async () => service,
    release: async () => {},
    keep: async () => service,
    carried: () => true,
  };
  const multi = '第一行任务\n第二行细节\n第三行要求';
  const raw = Buffer.from(multi + '\n');
  // Cut inside the first Chinese character.
  const split = () => Readable.from([raw.subarray(0, 2), raw.subarray(2)]);
  assert.equal(await commandFor(context, {}, 'tell', [ref], split()), EXIT.done);
  assert.deepEqual(requests.pop(), { type: 'terminal.send', sessionId, terminalId, text: multi });
  assert.equal(await commandFor(context, { queue: true }, 'tell', [ref, '  '], split()), EXIT.done);
  const { itemId, ...queued } = requests.pop();
  assert.ok(itemId);
  assert.deepEqual(queued, { type: 'queue.add', sessionId, text: multi });

  service.sessions.set(sessionId, { id: sessionId });
  const print = { print: true, bg: true, session: ref };
  assert.equal(await commandFor(context, print, undefined, [], split()), EXIT.done);
  assert.deepEqual(requests.pop(), { type: 'message.send', sessionId, text: multi });
  const limit = '字'.repeat(MESSAGE_LIMIT);
  await commandFor(context, {}, 'tell', [ref], Readable.from([limit, '\r\n']));
  assert.deepEqual(requests.pop(), { type: 'message.send', sessionId, text: limit });

  // Inline text never waits for an open pipe.
  await commandFor(context, {}, 'tell', [ref, '单行内容'], new PassThrough());
  assert.deepEqual(requests.pop(), { type: 'message.send', sessionId, text: '单行内容' });
});

test('ccdt tell rejects missing, empty or oversized input before connecting', async () => {
  const run = (input, args = ['abcd']) => commandFor({}, {}, 'tell', args, input);
  const tty = new PassThrough();
  tty.isTTY = true;
  await assert.rejects(run(tty), /或从标准输入传入/);
  await assert.rejects(run(new PassThrough(), []), /要写会话 ID/);
  await assert.rejects(run(Readable.from([])), /或从标准输入传入/);
  await assert.rejects(run(Readable.from([' \r\n'])), /或从标准输入传入/);
  const tooLong = new RegExp(String(MESSAGE_LIMIT));
  await assert.rejects(run(Readable.from(['字'.repeat(MESSAGE_LIMIT + 1)])), tooLong);
  // The byte cap applies even to whitespace, before EOF.
  const open = new PassThrough();
  open.write(Buffer.alloc(MAX_FRAME_BYTES + 1, 32));
  await assert.rejects(run(open), tooLong);
});
