import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { WebSocket } from 'ws';
import { PROTOCOL_VERSION, serverMessageSchema } from '@cc-desk-tunnel/protocol';
import type { ServerMessage } from '@cc-desk-tunnel/protocol';
import { nativeDirectory } from '../src/claude.ts';
import { createProxyServer } from '../src/server.ts';
import { scriptedModel, scriptedSubscription } from './fixtures/scripted-model.ts';
import type { ModelRequest, Reply } from './fixtures/scripted-model.ts';
import { take, until } from './fixtures/wait.ts';

// The plan quota used up while Claude works, through the service and the real Claude Code, with a scripted model that
// refuses as the plan's limiter does. `CLAUDE_PATH` names another CLI.
function bundledCli() {
  if (process.env.CLAUDE_PATH) return process.env.CLAUDE_PATH;
  try {
    const manifest = createRequire(import.meta.url).resolve(
      `@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}/package.json`,
    );
    const file = join(dirname(manifest), 'claude');
    return existsSync(file) ? file : null;
  } catch {
    return null;
  }
}
const cli = bundledCli();
const skip =
  process.platform !== 'linux'
    ? 'The native adapter runs on Linux'
    : !cli
      ? 'no Claude Code installed for this system'
      : false;

const strings = (value: unknown): string[] =>
  typeof value === 'string'
    ? [value]
    : Array.isArray(value)
      ? value.flatMap(strings)
      : value && typeof value === 'object'
        ? Object.values(value).flatMap(strings)
        : [];
const said = (request: ModelRequest) => strings(request.messages).join('\n');
const CONTINUED = 'Continue from where the last turn stopped';

async function serve(
  t: TestContext,
  reply: (request: ModelRequest, directory: string) => Reply,
  permissionMode = 'acceptEdits',
) {
  const home = mkdtempSync(join(tmpdir(), 'usage-limit-cli-'));
  let directory = '';
  const model = await scriptedModel((request) => reply(request, directory));
  const environment = process.env;
  process.env = {
    PATH: environment.PATH,
    ...scriptedSubscription(model.url, home),
    CLAUDE_CODE_MAX_RETRIES: '0',
  };
  // A terminal's CLI asks nobody here to choose a theme.
  mkdirSync(join(home, '.claude'), { recursive: true });
  writeFileSync(
    join(home, '.claude', '.claude.json'),
    JSON.stringify({ hasCompletedOnboarding: true, theme: 'dark' }),
  );
  const token = `test-usage-limit-${randomUUID()}`;
  const server = createProxyServer({
    token,
    dataDir: join(home, 'data'),
    reverseProxy: true,
    tunnel: { probe: async () => {} },
    claude: { executable: cli!, model: 'claude-sonnet-5-5' },
    limitTimes: { afterMs: 0, againMs: 500, apartMs: 0 },
    maxRuns: 2,
  });
  const socket = new WebSocket((await server.listen(0)).replace('http', 'ws') + '/ws');
  t.after(async () => {
    socket.terminate();
    await server.close();
    await model.close();
    process.env = environment;
    rmSync(home, { recursive: true, force: true, maxRetries: 3 });
  });
  const messages: ServerMessage[] = [];
  socket.on('message', (raw) =>
    messages.push(serverMessageSchema.parse(JSON.parse(raw.toString()))),
  );
  await once(socket, 'open');
  const send = (value: object) => socket.send(JSON.stringify(value));
  const next = <Type extends ServerMessage['type']>(type: Type) =>
    take(
      messages,
      (message): message is Extract<ServerMessage, { type: Type }> => message.type === type,
      type,
    );
  const ask = async (command: object) => {
    const requestId = randomUUID();
    send({ ...command, requestId });
    const answer = await take(
      messages,
      (message): message is Extract<ServerMessage, { type: 'response' }> =>
        message.type === 'response' && message.requestId === requestId,
      'its answer',
    );
    assert.ok(answer.ok, answer.message);
    return answer.sessionId!;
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
  const sessionId = await ask({ type: 'session.create', title: 'Test', projectPath: home });
  await ask({ type: 'session.configure', sessionId, permissionMode });
  const session = () => server.store.get(sessionId).session;
  directory = nativeDirectory(join(home, 'data'), session().nativeRoot ?? sessionId);
  return {
    ask,
    send,
    model,
    directory,
    messages,
    session,
    sessionId,
    payloads: () => server.store.snapshot(sessionId).events.map((event) => event.payload),
    say: (text: string) => ask({ type: 'message.send', sessionId, text, scenario: 'chat' }),
  };
}
const inSeconds = (seconds: number) => Math.ceil(Date.now() / 1000) + seconds;

test(
  'a task the quota cut off goes on by itself after the reset, with what was done and not doing it again',
  { skip },
  async (t) => {
    let resetsAt = 0;
    const f = await serve(
      t,
      (request) => {
        const text = said(request);
        if (text.includes(CONTINUED)) return [{ text: 'all done' }];
        if (text.includes('step-one-output')) return { resetsAt: (resetsAt ||= inSeconds(3)) };
        return [
          {
            tool: 'Bash',
            input: { command: 'echo step-one-output | tee -a steps', description: 'x' },
          },
        ];
      },
      'bypassPermissions',
    );
    await f.say('work through the steps');
    // Queued while Claude works, a message waits for the whole of the task, the wait included.
    await f.ask({ type: 'queue.add', sessionId: f.sessionId, itemId: randomUUID(), text: 'next' });
    await until(() => f.session().usageLimit, 'the wait to begin');
    assert.deepEqual(f.session().usageLimit, {
      resetsAt: new Date(resetsAt * 1000).toISOString(),
      continues: true,
    });
    await until(() => !f.session().activeRun, 'the refused run to end');
    await until(
      () =>
        f.payloads().filter((event) => event.type === 'run.status' && event.status === 'completed')
          .length === 2,
      'the task and the queued message to be done',
    );
    assert.ok(Date.now() >= resetsAt * 1000);
    assert.equal(f.session().usageLimit, undefined);
    assert.deepEqual(
      f
        .payloads()
        .flatMap((event) =>
          event.type === 'message.user' ? [event.continued ? 'continue' : event.text] : [],
        ),
      ['work through the steps', 'continue', 'next'],
    );
    const continued = f.model.requests.find((request) => said(request).includes(CONTINUED));
    assert.ok(continued && said(continued).includes('step-one-output'));
    assert.equal(readFileSync(join(f.directory, 'steps'), 'utf8'), 'step-one-output\n');
  },
);

test('a rate limit that is not the plan’s starts no wait', { skip }, async (t) => {
  const f = await serve(t, () => ({ status: 429 }));
  await f.say('work');
  await until(
    () => f.payloads().some((event) => event.type === 'run.status' && event.status === 'failed'),
    'the run to fail',
  );
  assert.equal(f.session().usageLimit, undefined);
});

test(
  'a terminal opened on a session that waits is told to continue; one refused itself is left alone',
  { skip },
  async (t) => {
    let refuse: number | undefined = inSeconds(4);
    const waits = refuse * 1000;
    const f = await serve(t, () =>
      refuse ? { resetsAt: refuse } : [{ text: 'answered in the terminal' }],
    );
    await f.say('work');
    await until(() => f.session().usageLimit && !f.session().activeRun, 'the wait to begin');
    refuse = undefined;
    await f.ask({ type: 'terminal.open', sessionId: f.sessionId, cols: 100, rows: 30 });
    const opened = await take(
      f.messages,
      (message): message is Extract<ServerMessage, { type: 'terminal.opened' }> =>
        message.type === 'terminal.opened',
      'the terminal',
    );
    let screen = '';
    const shown = setInterval(() => {
      for (const message of f.messages) {
        if (message.type !== 'terminal.data') continue;
        screen += message.data;
        f.send({
          type: 'terminal.ack',
          sessionId: f.sessionId,
          terminalId: opened.terminalId,
          bytes: message.bytes,
        });
        f.messages.splice(f.messages.indexOf(message), 1);
      }
    }, 20);
    t.after(() => clearInterval(shown));
    const type = (data: string) =>
      f.send({
        type: 'terminal.input',
        sessionId: f.sessionId,
        terminalId: opened.terminalId,
        data,
      });
    // The CLI asks whether the folder is trusted first, which the message must not answer: the wait goes on past the
    // reset until the user did.
    await until(() => screen.includes('confirm'), 'the question of trust');
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, waits - Date.now()) + 1500));
    assert.equal(
      f.model.requests.some((request) => said(request).includes(CONTINUED)),
      false,
    );
    type('\x1b[B');
    await new Promise((resolve) => setTimeout(resolve, 200));
    type('\r');
    assert.ok(f.session().usageLimit?.continues);
    await until(
      () => f.model.requests.some((request) => said(request).includes(CONTINUED)),
      () => `the terminal to be told; it shows ${JSON.stringify(screen.slice(-2000))}`,
      25_000,
    );
    assert.equal(f.session().activeRun?.surface, 'terminal');
    await until(() => !f.session().usageLimit, 'the wait to be over');
    // Recorded as the button's “continue” is, not as words of the user's.
    await until(
      () => f.payloads().some((event) => event.type === 'message.user' && event.continued),
      'the message to be recorded',
    );
    // Refused in the terminal, its own CLI waits: the session shows the reset only.
    refuse = inSeconds(7);
    await until(() => f.session().activeRun?.activity === 'idle', 'the turn to end');
    const before = f.model.requests.length;
    await f.ask({
      type: 'terminal.send',
      sessionId: f.sessionId,
      terminalId: opened.terminalId,
      text: 'and now this',
    });
    await until(() => f.session().usageLimit, 'the reset to be shown');
    assert.deepEqual(f.session().usageLimit, { resetsAt: new Date(refuse * 1000).toISOString() });
    assert.ok(f.model.requests.length > before);
    await until(() => !f.session().usageLimit, 'the reset to pass');
    await new Promise((resolve) => setTimeout(resolve, 1500));
    assert.equal(
      f.model.requests.filter((request) => said(request).split(CONTINUED).length > 2).length,
      0,
    );
  },
);
