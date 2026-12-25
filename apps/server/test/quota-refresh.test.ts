import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { WebSocket } from 'ws';
import { PROTOCOL_VERSION, serverMessageSchema } from '@cc-desk-tunnel/protocol';
import type { ServerMessage } from '@cc-desk-tunnel/protocol';
import { quotas } from '../src/claude.ts';
import { createProxyServer } from '../src/server.ts';
import { take, until } from './fixtures/wait.ts';

// A stand-in for Claude Code that takes a run without ever answering it, and answers `/usage` as the file named
// `usage` says: with that, with an error when it holds none, or never when it is empty. No account is involved.
function writeFakeClaudeCli(dir: string) {
  const executable = join(dir, 'fake-claude.mjs');
  const usagePath = join(dir, 'usage.json');
  writeFileSync(
    executable,
    `import { readFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const { type, request, request_id } = JSON.parse(line);
  if (type !== 'control_request') return;
  let response;
  if (request.subtype === 'initialize')
    response = {
      commands: [], output_style: 'default', available_output_styles: ['default'], models: [], account: {},
    };
  if (request.subtype === 'get_context_usage')
    response = { model: 'opus', totalTokens: 1000, rawMaxTokens: 200000, percentage: 0.5, categories: [] };
  if (request.subtype === 'get_usage') {
    const usage = readFileSync(${JSON.stringify(usagePath)}, 'utf8');
    if (!usage) return;
    response = JSON.parse(usage);
  }
  process.stdout.write(JSON.stringify({
    type: 'control_response',
    response: response
      ? { subtype: 'success', request_id, response }
      : { subtype: 'error', request_id, error: 'unsupported' },
  }) + '\\n');
});
rl.on('close', () => process.exit(0));
`,
  );
  return { executable, usageIs: (text: string) => writeFileSync(usagePath, text) };
}

async function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'quota-refresh-'));
  const fake = writeFakeClaudeCli(dir);
  const token = `test-quota-refresh-${randomUUID()}`;
  const server = createProxyServer({
    token,
    dataDir: join(dir, 'data'),
    reverseProxy: true,
    tunnel: { probe: async () => {} },
    claude: { executable: fake.executable },
    graceMs: 0,
  });
  let socket: WebSocket | undefined;
  t.after(async () => {
    socket?.terminate();
    await server.close();
    quotas.clear();
    rmSync(dir, { recursive: true, force: true });
  });
  socket = new WebSocket((await server.listen(0)).replace('http', 'ws') + '/ws');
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
  send({
    type: 'auth',
    token,
    protocolVersion: PROTOCOL_VERSION,
    deviceName: 'Work',
    tunnel: true,
  });
  send({ type: 'device', id: randomUUID(), platform: 'linux' });
  const ready = await next('ready');
  await next('tunnel.offer');
  send({
    type: 'tunnel.credentials',
    connectionId: ready.connectionId,
    username: 'test',
    privateKey: 'unused',
    hostPublicKey: 'ssh-ed25519 AAAA',
    shells: ['bash'],
  });
  await next('tunnel.ready');
  async function request(command: object) {
    const requestId = randomUUID();
    send({ ...command, requestId });
    return take(
      messages,
      (message): message is Extract<ServerMessage, { type: 'response' }> =>
        message.type === 'response' && message.requestId === requestId,
      'the answer',
    );
  }
  const made = await request({ type: 'session.create', title: '额度', projectPath: dir });
  assert.ok(made.ok && made.sessionId, made.message);
  const sessionId = made.sessionId;
  return { fake, server, request, sessionId };
}

const later = () => new Date(Date.now() + 3600_000).toISOString();
const holds = (utilization: number) =>
  JSON.stringify({
    rate_limits_available: true,
    rate_limits: { five_hour: { utilization, resets_at: later() } },
  });
const notApplicable = JSON.stringify({ rate_limits_available: false, rate_limits: null });

// The user's refresh, as the client asks for it, against each answer the CLI can give.
async function refreshes({
  fake,
  server,
  request,
  sessionId,
}: Awaited<ReturnType<typeof fixture>>) {
  const figures = () =>
    server.store
      .snapshot(sessionId)
      .events.filter((event) => event.payload.type === 'native.metrics').length;
  const refused: [string, string][] = [
    [notApplicable, 'service:status.quotaNotApplicable'],
    ['null', 'service:status.readFailed'],
    ['', 'service:status.readTimeout'],
  ];
  fake.usageIs(holds(7));
  const status = { type: 'session.status', sessionId };
  assert.equal((await request({ ...status, quota: true })).ok, true);
  assert.equal(quotas.current().rateLimits?.windows[0]?.utilization, 7);
  for (const [usage, reason] of refused) {
    fake.usageIs(usage);
    const before = figures();
    const reply = await request({ ...status, quota: true });
    assert.equal(reply.ok, false, reason);
    assert.equal(reply.phrase?.key, reason);
    assert.ok(reply.message);
    assert.equal(figures(), before + 1, 'the session’s own figures are kept all the same');
    // One that did not ask for the quota is not told of it.
    assert.equal((await request(status)).ok, true);
  }
  fake.usageIs(holds(9));
  assert.equal((await request({ ...status, quota: true })).ok, true);
  assert.equal(quotas.current().rateLimits?.windows[0]?.utilization, 9);
}

test('a refresh that brings no quota is answered as failed, with why', async (t) => {
  quotas.clear();
  const f = await fixture(t);
  await refreshes(f);
  assert.deepEqual(
    f.server.store.database
      .prepare('SELECT source, error FROM quota_readings ORDER BY id')
      .all()
      .map((row) => [row.source, row.error]),
    [
      ['query', null],
      ['query', 'service:status.quotaNotApplicable'],
      ['query', 'service:status.readFailed'],
      ['query', 'service:status.readTimeout'],
      ['query', null],
    ],
  );
});

test(
  'a refresh during a run is answered through its CLI, and fails the same way',
  { skip: process.platform !== 'linux' && 'The native adapter runs on Linux' },
  async (t) => {
    quotas.clear();
    const f = await fixture(t);
    f.fake.usageIs(holds(1));
    const { sessionId } = f;
    const sent = await f.request({
      type: 'message.send',
      sessionId,
      text: 'Run',
      scenario: 'chat',
    });
    assert.ok(sent.ok, sent.message);
    const active = () => f.server.store.get(sessionId).session.activeRun;
    await until(
      () =>
        f.server.store
          .snapshot(sessionId)
          .events.some((event) => event.payload.type === 'native.capabilities'),
      'the CLI to start',
    );
    await refreshes(f);
    const run = active();
    assert.ok(run, 'the run goes on');
    await f.request({ type: 'run.cancel', sessionId, runId: run.id });
    await until(() => !active(), 'the run to stop');
  },
);
