import './zh.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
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
import { tmpdir } from 'node:os';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import { join } from 'node:path';
import { test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { MESSAGE_LIMIT } from '@cc-desk-tunnel/protocol';
import { pieces } from '../../desktop/src/attachments.ts';
import { createProxyServer } from '../../server/src/server.ts';
import { PASTED_LIMIT, promptText, serveAcp } from '../src/acp.mjs';
import { EXIT, Follow, findSession, follow } from '../src/agent.mjs';
import { Service } from '../src/connection.mjs';
import { printing } from '../src/main.mjs';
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

async function fixture(t, stepMs = 2) {
  const directory = mkdtempSync(join(tmpdir(), 'ccdt-agent-test-'));
  const pastedDir = join(directory, 'pasted');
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
  async function send(sessionId, scenario, text = '开始', change) {
    const service = await connect();
    if (change) {
      const emit = service.emit.bind(service);
      service.emit = (name, message, ...args) => {
        if (name === 'message' && message.type === 'session.event') change(message.event.payload);
        return emit(name, message, ...args);
      };
    }
    await service.request({ type: 'message.send', sessionId, text, scenario });
    return service;
  }
  return { connect, pastedDir, run, send, server };
}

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

// An ACP client of ccdt acp over a pair of pipes: what it is sent, and its answers to requests for permission.
function acpClient(f, choose, extra = {}) {
  const input = new PassThrough();
  const output = new PassThrough();
  const { context } = f.run();
  // The connections ccdt acp makes, to say to it what the service would.
  const made = [];
  const serviceRequests = [];
  const transformServiceMessage = extra.transformServiceMessage;
  delete extra.transformServiceMessage;
  const connect = context.connect;
  context.connect = async () => {
    const service = await connect();
    if (transformServiceMessage) {
      const emit = service.emit.bind(service);
      service.emit = (name, message, ...args) => {
        if (name === 'message' && transformServiceMessage(message) === false) return false;
        return emit(name, message, ...args);
      };
    }
    const request = service.request.bind(service);
    service.request = (message) => {
      serviceRequests.push(message);
      return request(message);
    };
    made.push(service);
    return service;
  };
  const messages = [];
  const waiting = new Map();
  const elicit = extra.elicit;
  const elicitError = extra.elicitError;
  delete extra.elicit;
  delete extra.elicitError;
  let next = 1;
  const lines = createInterface({ input: output });
  lines.on('line', (line) => {
    const message = JSON.parse(line);
    messages.push(message);
    if (message.method === 'session/request_permission')
      input.write(
        `${JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { outcome: choose(message.params) } })}\n`,
      );
    else if (message.method === 'elicitation/create') {
      Promise.resolve()
        .then(() => {
          if (elicitError) throw new Error('failed');
          return elicit(message.params);
        })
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
  const served = serveAcp({ ...context, ...extra, version: '0.0.0-test' }, { input, output });
  return {
    messages,
    serviceRequests,
    made,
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

async function waitUntil(predicate, timeout = 2000) {
  const deadline = Date.now() + timeout;
  while (!predicate()) {
    if (Date.now() >= deadline) assert.fail(`Condition was not met within ${timeout}ms`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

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
  assert.equal(
    (await loader.request('session/load', { sessionId: 'nope', cwd: here })).error.message,
    '没有会话 nope：ccdt sessions --all --json 列出全部会话。',
  );
  client.end();
  loader.end();
  await Promise.all([client.served, loader.served]);
});

test('ccdt acp: question forms preserve metadata and map accepted choices to answers', async (t) => {
  const f = await fixture(t);
  let schema;
  const client = acpClient(f, () => ({}), {
    elicit: (params) => {
      schema = params;
      return { action: 'accept', content: { q0: ['界面', '文档'], q1: '现在' } };
    },
  });
  await client.request('initialize', {
    protocolVersion: 1,
    clientCapabilities: { elicitation: { form: true } },
  });
  const { result } = await client.request('session/new', { cwd: here, mcpServers: [] });
  const sessionId = result.sessionId;
  const service = await f.send(sessionId, 'question');
  await waitUntil(() => !service.sessions.get(sessionId)?.activeRun);
  const request = client.messages.find((message) => message.method === 'elicitation/create');
  assert.equal(request.params.mode, 'form');
  assert.ok(request.params.toolCallId);
  assert.equal(schema.message, '这次改动要包含哪些部分？');
  assert.deepEqual(schema.requestedSchema.properties.q0, {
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
  });
  assert.equal('type' in schema.requestedSchema.properties.q0.items, false);
  assert.deepEqual(schema.requestedSchema.required, ['q0', 'q1']);
  const reply = client.serviceRequests.find((message) => message.type === 'approval.reply');
  assert.deepEqual(reply?.answers, {
    '这次改动要包含哪些部分？': '界面, 文档',
    '什么时候开始？': '现在',
  });
  assert.equal(reply?.allowed, true);
  client.end();
  await client.served;
});

test('ccdt acp: single-choice and free-text question schemas retain titles and descriptions', async (t) => {
  const f = await fixture(t);
  const client = acpClient(f, () => ({}), {
    elicit: (params) => {
      assert.deepEqual(params.requestedSchema.properties.q1, {
        type: 'string',
        title: '时间',
        description: '什么时候开始？',
        oneOf: [
          { const: '现在', title: '现在', description: '立即开始' },
          { const: '稍后', title: '稍后', description: '先不动，等进一步确认' },
        ],
      });
      assert.equal(params._meta['cognition.ai/allowOther'], true);
      return { action: 'decline' };
    },
  });
  await client.request('initialize', { clientCapabilities: { elicitation: { form: true } } });
  const { result } = await client.request('session/new', { cwd: here, mcpServers: [] });
  const service = await f.send(result.sessionId, 'question');
  await waitUntil(() => !service.sessions.get(result.sessionId)?.activeRun);
  assert.equal(
    client.serviceRequests.find((message) => message.type === 'approval.reply')?.allowed,
    false,
  );
  client.end();
  await client.served;

  const free = await fixture(t);
  const freeClient = acpClient(free, () => ({}), {
    transformServiceMessage: (message) => {
      if (message.type === 'session.event' && message.event.payload.type === 'tool.requested')
        message.event.payload.input = JSON.stringify({
          questions: [{ question: '自由回答', options: [] }],
        });
    },
    elicit: (params) => {
      assert.deepEqual(params.requestedSchema.properties.q0, {
        type: 'string',
        title: 'Question 1',
        description: '自由回答',
        minLength: 1,
        maxLength: 4000,
      });
      return { action: 'accept', content: { q0: '说明' } };
    },
  });
  await freeClient.request('initialize', { clientCapabilities: { elicitation: { form: true } } });
  const { result: freeSession } = await freeClient.request('session/new', {
    cwd: here,
    mcpServers: [],
  });
  const freeService = await free.send(freeSession.sessionId, 'question');
  await waitUntil(
    () =>
      freeClient.serviceRequests.some((message) => message.type === 'approval.reply') ||
      !freeService.sessions.get(freeSession.sessionId)?.activeRun,
  );
  assert.equal(
    freeClient.serviceRequests.find((message) => message.type === 'approval.reply').answers[
      '自由回答'
    ],
    '说明',
  );
  freeClient.end();
  await freeClient.served;
});

test('ccdt acp: cancelling an elicitation denies the approval', async (t) => {
  const f = await fixture(t);
  const client = acpClient(f, () => ({}), { elicit: () => ({ action: 'cancel' }) });
  await client.request('initialize', { clientCapabilities: { elicitation: { form: true } } });
  const { result } = await client.request('session/new', { cwd: here, mcpServers: [] });
  const service = await f.send(result.sessionId, 'question');
  await waitUntil(() => !service.sessions.get(result.sessionId)?.activeRun);
  assert.equal(
    client.serviceRequests.find((message) => message.type === 'approval.reply')?.allowed,
    false,
  );
  client.end();
  await client.served;
});

test('ccdt acp: an approval resolved externally while the form is open gets no duplicate reply', async (t) => {
  const f = await fixture(t);
  let resolveElicitation;
  const client = acpClient(f, () => ({}), {
    elicit: () => new Promise((resolve) => (resolveElicitation = resolve)),
  });
  await client.request('initialize', { clientCapabilities: { elicitation: { form: true } } });
  const { result } = await client.request('session/new', { cwd: here, mcpServers: [] });
  const service = await f.send(result.sessionId, 'question');
  await waitUntil(() => client.messages.some((message) => message.method === 'elicitation/create'));
  const approvalEvent = f.server.store
    .get(result.sessionId)
    .events.findLast((event) => event.payload.type === 'approval.requested');
  assert.ok(approvalEvent);
  await service.request({
    type: 'approval.reply',
    sessionId: result.sessionId,
    runId: approvalEvent.runId,
    approvalId: approvalEvent.payload.approvalId,
    allowed: false,
  });
  resolveElicitation({ action: 'accept', content: { q0: '回答', q1: '现在' } });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(
    client.serviceRequests.filter((message) => message.type === 'approval.reply').length,
    0,
  );
  client.end();
  await client.served;
});

test('ccdt acp: duplicate question texts use the text fallback', async (t) => {
  const f = await fixture(t);
  const client = acpClient(f, () => ({}), {
    transformServiceMessage: (message) => {
      if (message.type === 'session.event' && message.event.payload.type === 'tool.requested')
        message.event.payload.input = JSON.stringify({
          questions: [
            { question: '相同问题', options: [] },
            { question: '相同问题', options: [] },
          ],
        });
    },
    elicit: () => assert.fail('Duplicate question texts must not be elicited'),
  });
  await client.request('initialize', { clientCapabilities: { elicitation: { form: true } } });
  const { result } = await client.request('session/new', { cwd: here, mcpServers: [] });
  await f.send(result.sessionId, 'question');
  await waitUntil(() =>
    client
      .updates(result.sessionId)
      .some(
        (update) =>
          update.sessionUpdate === 'agent_message_chunk' &&
          update.content.text.includes('相同问题'),
      ),
  );
  assert.equal(
    client.messages.some((message) => message.method === 'elicitation/create'),
    false,
  );
  const questionUpdates = client
    .updates(result.sessionId)
    .filter(
      (update) =>
        update.sessionUpdate === 'agent_message_chunk' && update.content.text.includes('相同问题'),
    );
  assert.equal(questionUpdates.length, 1);
  assert.equal((questionUpdates[0].content.text.match(/相同问题/g) ?? []).length, 2);
  client.end();
  await client.served;
});

test('ccdt acp: unsafe or blank question texts use the text fallback', async (t) => {
  for (const question of ['__proto__', '   ']) {
    const f = await fixture(t);
    const client = acpClient(f, () => ({}), {
      transformServiceMessage: (message) => {
        if (message.type === 'session.event' && message.event.payload.type === 'tool.requested')
          message.event.payload.input = JSON.stringify({ questions: [{ question, options: [] }] });
      },
      elicit: () => assert.fail('Unsafe or blank question text must not be elicited'),
    });
    await client.request('initialize', { clientCapabilities: { elicitation: { form: true } } });
    const { result } = await client.request('session/new', { cwd: here, mcpServers: [] });
    await f.send(result.sessionId, 'question');
    await waitUntil(() =>
      client
        .updates(result.sessionId)
        .some((update) => update.sessionUpdate === 'agent_message_chunk'),
    );
    assert.equal(
      client.messages.some((message) => message.method === 'elicitation/create'),
      false,
    );
    client.end();
    await client.served;
  }
});

test('ccdt acp: accepted answers longer than the protocol limit are denied', async (t) => {
  const f = await fixture(t);
  const client = acpClient(f, () => ({}), {
    elicit: () => ({ action: 'accept', content: { q0: 'x'.repeat(4001), q1: '现在' } }),
  });
  await client.request('initialize', { clientCapabilities: { elicitation: { form: true } } });
  const { result } = await client.request('session/new', { cwd: here, mcpServers: [] });
  const service = await f.send(result.sessionId, 'question');
  await waitUntil(() =>
    client.serviceRequests.some((message) => message.type === 'approval.reply'),
  );
  const reply = client.serviceRequests.find((message) => message.type === 'approval.reply');
  assert.equal(reply.allowed, false);
  assert.equal('answers' in reply, false);
  await waitUntil(() => !service.sessions.get(result.sessionId)?.activeRun);
  client.end();
  await client.served;
});

test('ccdt acp: elicitation errors after cancellation do not fall back or reply', async (t) => {
  const f = await fixture(t);
  let rejectElicitation;
  const client = acpClient(f, () => ({}), {
    transformServiceMessage: (message) =>
      message.type === 'session.event' && message.event.payload.type === 'approval.resolved'
        ? false
        : undefined,
    elicit: () => new Promise((resolve, reject) => (rejectElicitation = reject)),
  });
  await client.request('initialize', { clientCapabilities: { elicitation: { form: true } } });
  const { result } = await client.request('session/new', { cwd: here, mcpServers: [] });
  await f.send(result.sessionId, 'question');
  await waitUntil(() => client.messages.some((message) => message.method === 'elicitation/create'));
  client.notify('session/cancel', { sessionId: result.sessionId });
  await waitUntil(() => client.serviceRequests.some((message) => message.type === 'run.cancel'));
  rejectElicitation(new Error('elicitation failed'));
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(
    client
      .updates(result.sessionId)
      .some(
        (update) =>
          update.sessionUpdate === 'agent_message_chunk' &&
          update.content.text.includes('这次改动要包含哪些部分？'),
      ),
    false,
  );
  assert.equal(
    client.serviceRequests.some((message) => message.type === 'approval.reply'),
    false,
  );
  client.end();
  await client.served;
});

test('ccdt acp: malformed accepted form content denies the entire answer', async (t) => {
  for (const content of [
    { q0: ['界面'] },
    { q0: ['界面'], q1: true },
    { q0: ['界面'], q1: 3 },
    { q0: ['界面'], q1: '   ' },
  ]) {
    const f = await fixture(t);
    const client = acpClient(f, () => ({}), {
      elicit: () => ({ action: 'accept', content }),
    });
    await client.request('initialize', { clientCapabilities: { elicitation: { form: true } } });
    const { result } = await client.request('session/new', { cwd: here, mcpServers: [] });
    const service = await f.send(result.sessionId, 'question');
    await waitUntil(() =>
      client.serviceRequests.some((message) => message.type === 'approval.reply'),
    );
    const reply = client.serviceRequests.find((message) => message.type === 'approval.reply');
    assert.equal(reply.allowed, false);
    assert.equal('answers' in reply, false);
    await waitUntil(() => !service.sessions.get(result.sessionId)?.activeRun);
    client.end();
    await client.served;
  }
});

test('ccdt acp: cancelling a run while its form is open sends no late approval reply', async (t) => {
  const f = await fixture(t);
  let resolveElicitation;
  const client = acpClient(f, () => ({}), {
    elicit: () => new Promise((resolve) => (resolveElicitation = resolve)),
  });
  await client.request('initialize', { clientCapabilities: { elicitation: { form: true } } });
  const { result } = await client.request('session/new', { cwd: here, mcpServers: [] });
  const service = await f.send(result.sessionId, 'question');
  await waitUntil(() => client.messages.some((message) => message.method === 'elicitation/create'));
  client.notify('session/cancel', { sessionId: result.sessionId });
  await waitUntil(() => client.serviceRequests.some((message) => message.type === 'run.cancel'));
  resolveElicitation({ action: 'accept', content: { q0: ['界面'], q1: '现在' } });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(
    client.serviceRequests.some((message) => message.type === 'approval.reply'),
    false,
  );
  await waitUntil(() => !service.sessions.get(result.sessionId)?.activeRun);
  client.end();
  await client.served;
});

test('ccdt acp: missing form capability and elicitation errors retain the text question fallback', async (t) => {
  for (const options of [{}, { elicitError: true, form: true }]) {
    const f = await fixture(t);
    const client = acpClient(f, () => ({}), {
      ...options,
      elicit: () => ({ action: 'cancel' }),
    });
    await client.request('initialize', {
      clientCapabilities: options.form ? { elicitation: { form: true } } : {},
    });
    const { result } = await client.request('session/new', { cwd: here, mcpServers: [] });
    await f.send(result.sessionId, 'question');
    await waitUntil(() =>
      client
        .updates(result.sessionId)
        .some(
          (update) =>
            update.sessionUpdate === 'agent_message_chunk' &&
            update.content.text.includes('这次改动要包含哪些部分？'),
        ),
    );
    assert.equal(
      client.messages.some((message) => message.method === 'elicitation/create'),
      Boolean(options.elicitError),
    );
    assert.ok(
      client
        .updates(result.sessionId)
        .some(
          (update) =>
            update.sessionUpdate === 'agent_message_chunk' &&
            update.content.text.includes('这次改动要包含哪些部分？'),
        ),
    );
    client.end();
    await client.served;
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
  client.made[0].emit('message', {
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
  client.made[0].emit('message', {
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
  const service = client.made.at(-1);
  service.sessions.get(sessionId).device = { id: randomUUID(), name: '笔记本' };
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
  const service = client.made.at(-1);
  service.sessions.get(sessionId).device = { id: randomUUID(), name: '笔记本' };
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
    client.made[0].emit('message', {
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
