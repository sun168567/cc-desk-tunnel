import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { WebSocket } from 'ws';
import { PROTOCOL_VERSION, serverMessageSchema } from '@cc-desk-tunnel/protocol';
import type { ServerMessage } from '@cc-desk-tunnel/protocol';
import { dropWork } from '../src/claude.ts';
import { createProxyServer } from '../src/server.ts';
import { take, until } from './fixtures/wait.ts';

// What a CLI is asked before it is ended, and that no answer keeps it from being ended.
function stoppable(answer: () => Promise<unknown>) {
  const asked: string[] = [];
  return {
    asked,
    interrupt: (options?: { cancelQueued: boolean }) => {
      asked.push(options?.cancelQueued ? 'interrupt, all dropped' : 'interrupt');
      return answer();
    },
    cancelAsyncMessage: (id: string) => {
      asked.push(`drop ${id}`);
      return answer() as Promise<boolean>;
    },
  };
}

test('a CLI is told to drop the turn and the messages it holds in one request', async () => {
  const cli = stoppable(async () => true);
  await dropWork(cli, ['interrupt_cancel_queued_v1'], ['a', 'b']);
  assert.deepEqual(cli.asked, ['interrupt, all dropped']);
});

test('an older CLI drops each message before the turn stops, or it would start on them', async () => {
  const cli = stoppable(async () => true);
  await dropWork(cli, ['interrupt_receipt_v1'], ['a', 'b']);
  assert.deepEqual(cli.asked, ['drop a', 'drop b', 'interrupt, all dropped']);
});

test('a CLI that refuses or does not answer is waited for no longer than the time allowed', async () => {
  const refusing = stoppable(() => Promise.reject(new Error('unsupported')));
  await dropWork(refusing, [], ['a']);
  assert.equal(refusing.asked.length, 2);
  const silent = stoppable(() => new Promise(() => {}));
  const started = Date.now();
  await dropWork(silent, [], ['a'], 50);
  assert.ok(Date.now() - started < 1000);
  assert.equal(silent.asked.length, 2);
});

// A stand-in for the CLI that works on its first message for as long as it runs and holds the next ones, and writes
// down what reaches it. `silent`, it answers nothing once it works.
function writeCli(directory: string, silent: boolean) {
  const log = join(directory, 'cli.log');
  const executable = join(directory, 'cli.mjs');
  writeFileSync(
    executable,
    `import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
const log = (line) => appendFileSync(${JSON.stringify(log)}, line + '\\n');
const write = (value) => process.stdout.write(JSON.stringify(value) + '\\n');
const answer = (id, response) =>
  write({ type: 'control_response', response: { subtype: 'success', request_id: id, response } });
const lifecycle = (id, state) => write({ type: 'command_lifecycle', command_uuid: id, state });
let working = false;
let held = [];
const input = createInterface({ input: process.stdin });
input.on('line', (line) => {
  const message = JSON.parse(line);
  if (message.type === 'user') {
    log('message');
    if (working) held.push(message.uuid);
    lifecycle(message.uuid, working ? 'queued' : 'started');
    if (!working)
      write({ type: 'system', subtype: 'init', session_id: message.session_id, capabilities: ['interrupt_cancel_queued_v1'], mcp_servers: [] });
    working = true;
  }
  if (message.type !== 'control_request') return;
  const { subtype, cancel_queued: all } = message.request;
  if (subtype === 'initialize')
    return answer(message.request_id, { commands: [], models: [], account: {}, output_style: 'default', available_output_styles: [] });
  if (subtype !== 'interrupt') return;
  log(all ? 'interrupt, all dropped' : 'interrupt');
  if (${silent}) return;
  if (all) for (const id of held) lifecycle(id, 'cancelled');
  answer(message.request_id, { still_queued: all ? [] : held, ...(all ? { cancelled: held } : {}) });
});
input.on('close', () => {
  log('input closed');
  if (!${silent}) process.exit(0);
});
setInterval(() => {}, 1000);
`,
  );
  const heard = () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : []);
  return {
    executable,
    heard,
    messages: () => heard().filter((line) => line === 'message').length,
  };
}

// A run on a computer's session with a second message the CLI holds.
async function working(t: TestContext, silent = false) {
  const directory = mkdtempSync(join(tmpdir(), 'end-run-'));
  const cli = writeCli(directory, silent);
  const token = `test-end-run-${randomUUID()}`;
  const server = createProxyServer({
    token,
    dataDir: join(directory, 'data'),
    reverseProxy: true,
    tunnel: { probe: async () => {} },
    claude: { executable: cli.executable },
  });
  let socket: WebSocket | undefined;
  let closed: Promise<void> | undefined;
  const close = () => (closed ??= server.close());
  t.after(async () => {
    socket?.terminate();
    await close();
    rmSync(directory, { recursive: true, force: true });
  });
  const connection = new WebSocket((await server.listen(0)).replace('http', 'ws') + '/ws');
  socket = connection;
  const messages: ServerMessage[] = [];
  connection.on('message', (raw) =>
    messages.push(serverMessageSchema.parse(JSON.parse(raw.toString()))),
  );
  await once(connection, 'open');
  const send = (value: object) => connection.send(JSON.stringify(value));
  const next = <Type extends ServerMessage['type']>(type: Type) =>
    take(
      messages,
      (message): message is Extract<ServerMessage, { type: Type }> => message.type === type,
      type,
    );
  const request = async (command: object) => {
    const requestId = randomUUID();
    send({ ...command, requestId });
    const reply = await next('response');
    assert.ok(reply.ok, reply.message);
    return { requestId, sessionId: reply.sessionId! };
  };
  send({ type: 'auth', token, protocolVersion: PROTOCOL_VERSION, deviceName: 'PC', tunnel: true });
  send({ type: 'device', id: randomUUID(), platform: 'linux' });
  const { connectionId } = await next('ready');
  await next('tunnel.offer');
  send({
    type: 'tunnel.credentials',
    connectionId,
    username: 'test',
    privateKey: 'unused',
    hostPublicKey: 'ssh-ed25519 AAAA',
    shells: ['bash'],
  });
  await next('tunnel.ready');
  const { sessionId } = await request({
    type: 'session.create',
    title: 'Test',
    projectPath: directory,
  });
  const say = (text: string) =>
    request({ type: 'message.send', sessionId, text, scenario: 'chat' });
  await say('run the tests');
  await until(() => cli.messages() === 1, 'the CLI to start');
  const { requestId: joined } = await say('look at the log first');
  await until(() => cli.messages() === 2, 'the CLI to hold the second message');
  const events = () => server.store.snapshot(sessionId).events.map((event) => event.payload);
  return {
    cli,
    send,
    socket: connection,
    close,
    request,
    sessionId,
    run: () => server.store.get(sessionId).session.activeRun,
    ended: () => until(() => !server.store.get(sessionId).session.activeRun, 'the run to end'),
    status: () => events().findLast((event) => event.type === 'run.status')?.status,
    delivery: () =>
      events().flatMap((event) =>
        event.type === 'message.delivery' && event.messageId === joined ? [event.status] : [],
      ),
  };
}
const skip = process.platform === 'win32' && 'The native adapter runs on Linux';

test(
  'a run whose computer leaves drops its work before its input closes, and says what was not sent',
  { skip },
  async (t) => {
    const f = await working(t);
    f.send({ type: 'leave' });
    f.socket.close();
    await f.ended();
    assert.deepEqual(f.cli.heard(), [
      'message',
      'message',
      'interrupt, all dropped',
      'input closed',
    ]);
    assert.equal(f.status(), 'cancelled');
    assert.deepEqual(f.delivery(), ['submitted', 'queued', 'not_sent']);
  },
);

test(
  'a run the user stopped is ended all the same when its computer leaves meanwhile',
  { skip },
  async (t) => {
    // The CLI does not answer: the stop is still on its way when the run is ended.
    const f = await working(t, true);
    await f.request({ type: 'run.cancel', sessionId: f.sessionId, runId: f.run()!.id });
    f.send({ type: 'leave' });
    f.socket.close();
    await f.ended();
    assert.deepEqual(f.cli.heard().slice(2, 5), [
      'interrupt',
      'interrupt, all dropped',
      'input closed',
    ]);
    assert.equal(f.status(), 'cancelled');
  },
);

test('a CLI that does not answer does not hold up a service that stops', { skip }, async (t) => {
  const f = await working(t, true);
  const started = Date.now();
  await f.close();
  // The time to answer, and what the SDK leaves the CLI to exit.
  assert.ok(Date.now() - started < 8000);
  assert.deepEqual(f.cli.heard().slice(2, 4), ['interrupt, all dropped', 'input closed']);
});
