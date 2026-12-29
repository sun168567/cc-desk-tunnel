import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import {
  MAX_BG_COMMAND_LENGTH,
  MAX_BG_COMMAND_PREVIEW_LENGTH,
  MAX_BG_CWD_LENGTH,
  MAX_BG_LOG_BYTES,
  MAX_BG_LOG_LINES,
  MAX_BG_OFFER_BYTES,
  MAX_BG_RUNNING,
  MAX_BG_SERVICES,
  MAX_FRAME_BYTES,
  MAX_MCP_ERROR_LENGTH,
  MAX_MCP_SERVERS,
  PROTOCOL_HISTORY,
  PROTOCOL_VERSION,
  TUNNEL_TARGETS,
  authSchema,
  bgAnswerSchema,
  bgOfferSchema,
  bgRequestSchema,
  bgServiceNameSchema,
  jsonByteLength,
  truncateBgCommandPreview,
  truncateBgLogTail,
  runWorking,
  commandSchema,
  eventSchema,
  hostPath,
  mcpOfferSchema,
  nativeSettingsSchema,
  serverMessageSchema,
  sessionMcpSchema,
  terminalControlSchema,
  tunnelCredentialsSchema,
} from '../src/index.ts';

test('archive commands are strict and session updates retain the archive time', () => {
  const sessionId = randomUUID();
  const command = { type: 'session.archive', requestId: randomUUID(), sessionId, archived: true };
  assert.deepEqual(commandSchema.parse(command), command);
  assert.ok(!commandSchema.safeParse({ ...command, archived: 1 }).success);
  assert.ok(!commandSchema.safeParse({ ...command, muted: true }).success);
  const at = new Date().toISOString();
  const session = {
    id: sessionId,
    title: 'test',
    projectPath: '/test',
    createdAt: at,
    updatedAt: at,
    activeRun: null,
    archivedAt: at,
  };
  const message = serverMessageSchema.parse({ type: 'session.updated', session });
  assert.ok(message.type === 'session.updated' && message.session.archivedAt === at);
});

test('tunnel credentials accept spaces in usernames without allowing config delimiters', () => {
  const credentials = {
    type: 'tunnel.credentials',
    connectionId: randomUUID(),
    username: 'local user',
    privateKey: 'test-key',
    hostPublicKey: 'ssh-ed25519 AAAATEST',
    shells: ['pwsh'],
  };
  for (const username of ['local user', 'domain\\local user', 'user@example.com', 'user-name']) {
    assert.ok(tunnelCredentialsSchema.safeParse({ ...credentials, username }).success, username);
  }
  for (const username of [
    '',
    'user\nForwardAgent yes',
    'user\rname',
    'user\tname',
    'user"name',
    'user\0name',
    'user*',
  ]) {
    assert.equal(
      tunnelCredentialsSchema.safeParse({ ...credentials, username }).success,
      false,
      username,
    );
  }
});

test('setup tokens are bounded single-line credentials and never part of account state', () => {
  const message = {
    type: 'account.token',
    requestId: randomUUID(),
    token: ' setup-token-fixture ',
  };
  const command = commandSchema.parse(message);
  assert.equal(command.type, 'account.token');
  if (command.type === 'account.token') assert.equal(command.token, 'setup-token-fixture');
  for (const token of ['', 'one\ntwo', 'one two', 'x'.repeat(8193)])
    assert.equal(commandSchema.safeParse({ ...message, token }).success, false);
  const state = serverMessageSchema.parse({
    type: 'account.state',
    loggedIn: true,
    authMethod: 'oauth_token',
    login: null,
    token: message.token,
  });
  assert.equal('token' in state, false);
});

test('protocol validates UTF-8 text, IDs and bounded input', () => {
  const command = {
    type: 'message.send',
    requestId: randomUUID(),
    sessionId: randomUUID(),
    text: ' 检查 D:\\工作\\测试 ',
  };
  const parsed = commandSchema.parse(command);
  assert.equal(parsed.type, 'message.send');
  if (parsed.type === 'message.send') assert.equal(parsed.text, '检查 D:\\工作\\测试');
  assert.equal(commandSchema.safeParse({ ...command, text: ' ' }).success, false);
  assert.equal(commandSchema.safeParse({ ...command, text: 'a'.repeat(16001) }).success, false);
  assert.equal(commandSchema.safeParse({ ...command, sessionId: 'not-an-id' }).success, false);
  assert.equal(commandSchema.safeParse({ ...command, token: 'unexpected' }).success, false);
});

test('the protocol history ends with the current version', () => {
  assert.equal(Object.values(PROTOCOL_HISTORY).at(-1), PROTOCOL_VERSION);
});
test('authentication version and event ordering are explicit', () => {
  const auth = {
    type: 'auth',
    protocolVersion: PROTOCOL_VERSION,
    token: 'x'.repeat(32),
    deviceName: '开发机',
  };
  assert.equal(authSchema.safeParse(auth).success, true);
  // Another version still authenticates, so that the service can answer with how to upgrade.
  assert.equal(authSchema.safeParse({ ...auth, protocolVersion: 9999 }).success, true);
  assert.equal(authSchema.safeParse({ ...auth, protocolVersion: 0 }).success, false);
  const event = {
    sessionId: randomUUID(),
    runId: randomUUID(),
    sequence: 1,
    createdAt: new Date().toISOString(),
    payload: { type: 'run.status', status: 'running', connectionId: randomUUID() },
  };
  assert.equal(eventSchema.safeParse(event).success, true);
  assert.equal(eventSchema.safeParse({ ...event, sequence: 0 }).success, false);
});

test('terminal control frames are explicitly scoped and bounded without request caches', () => {
  const frame = {
    type: 'terminal.input',
    sessionId: randomUUID(),
    terminalId: randomUUID(),
    data: '中文\r',
  };
  assert.equal(terminalControlSchema.safeParse(frame).success, true);
  assert.equal(
    terminalControlSchema.safeParse({ ...frame, data: 'x'.repeat(8193) }).success,
    false,
  );
  assert.equal(
    terminalControlSchema.safeParse({ ...frame, requestId: randomUUID() }).success,
    false,
  );
  assert.equal(
    terminalControlSchema.safeParse({
      type: 'terminal.ack',
      sessionId: frame.sessionId,
      terminalId: frame.terminalId,
      bytes: -1,
    }).success,
    false,
  );
  assert.equal(
    terminalControlSchema.safeParse({
      type: 'terminal.resize',
      sessionId: frame.sessionId,
      terminalId: frame.terminalId,
      cols: 0,
      rows: 30,
    }).success,
    false,
  );
});

test('a run waiting only for background tasks, its task list and the request to end one are valid', () => {
  const event = {
    sessionId: randomUUID(),
    runId: randomUUID(),
    sequence: 1,
    createdAt: new Date().toISOString(),
  };
  const status = { type: 'run.status', status: 'running', connectionId: randomUUID() };
  assert.ok(
    eventSchema.safeParse({ ...event, payload: { ...status, waiting: 'background' } }).success,
  );
  assert.ok(
    eventSchema.safeParse({
      ...event,
      payload: {
        type: 'native.tasks',
        tasks: [{ id: 'b1', kind: 'local_bash', description: '渲染' }],
      },
    }).success,
  );
  const stop = {
    type: 'run.task.stop',
    requestId: randomUUID(),
    sessionId: event.sessionId,
    runId: event.runId,
    taskId: 'b1',
  };
  assert.ok(commandSchema.safeParse(stop).success);
  assert.equal(commandSchema.safeParse({ ...stop, taskId: '' }).success, false);
  const background = {
    type: 'run.task.background',
    requestId: randomUUID(),
    sessionId: event.sessionId,
    runId: event.runId,
    toolId: 'call-1',
  };
  assert.ok(commandSchema.safeParse(background).success);
  assert.equal(commandSchema.safeParse({ ...background, toolId: '' }).success, false);
  assert.ok(
    eventSchema.safeParse({
      ...event,
      payload: { type: 'tool.task', toolId: 'call-1', taskId: 'b1' },
    }).success,
  );
});

test('a session report is asked for by session and answers with its figures', () => {
  const requestId = randomUUID();
  const sessionId = randomUUID();
  assert.ok(commandSchema.safeParse({ type: 'session.stats', requestId, sessionId }).success);
  assert.equal(commandSchema.safeParse({ type: 'session.stats', requestId }).success, false);
  const stats = {
    type: 'session.stats',
    requestId,
    sessionId,
    turns: 2,
    requests: 4,
    inputTokens: 40,
    outputTokens: 1000,
    cacheReadTokens: 4000,
    cacheCreationTokens: 200,
    modelMs: 11500,
    ttftMs: null,
    outputPerSecond: null,
    costUsd: 0,
    firstRecordAt: null,
  };
  assert.equal(serverMessageSchema.safeParse(stats).success, true);
  assert.equal(serverMessageSchema.safeParse({ ...stats, turns: -1 }).success, false);
  assert.equal(
    serverMessageSchema.safeParse({ ...stats, firstRecordAt: 'yesterday' }).success,
    false,
  );
});

test('a turn report names the message it answered, or none for a turn a background task started', () => {
  const stats = {
    type: 'turn.stats',
    requests: 3,
    inputTokens: 10,
    outputTokens: 200,
    cacheReadTokens: 1000,
    cacheCreationTokens: 50,
    modelMs: 5500,
    ttftMs: null,
    outputPerSecond: null,
    partial: false,
  };
  const event = (payload: object) => ({
    sessionId: randomUUID(),
    runId: randomUUID(),
    sequence: 1,
    createdAt: new Date().toISOString(),
    payload,
  });
  assert.equal(eventSchema.safeParse(event({ ...stats, messageId: randomUUID() })).success, true);
  assert.equal(eventSchema.safeParse(event(stats)).success, true);
  assert.equal(eventSchema.safeParse(event({ ...stats, requests: -1 })).success, false);
  assert.equal(eventSchema.safeParse(event({ ...stats, partial: undefined })).success, false);
});

test('a run is at work while a turn goes or waits on the user, or the CLI of a terminal works or waits', () => {
  const run = { id: randomUUID(), connectionId: randomUUID(), status: 'running' as const };
  assert.equal(runWorking(null), false);
  assert.equal(runWorking(run), true);
  assert.equal(runWorking({ ...run, status: 'awaiting_approval', waiting: 'question' }), true);
  assert.equal(runWorking({ ...run, waiting: 'background' }), false);
  assert.equal(runWorking({ ...run, surface: 'terminal', activity: 'working' }), true);
  assert.equal(runWorking({ ...run, surface: 'terminal', activity: 'waiting' }), true);
  assert.equal(runWorking({ ...run, surface: 'terminal', activity: 'idle' }), false);
  assert.equal(runWorking({ ...run, surface: 'terminal' }), false);
  const install = { type: 'service.update.install', requestId: randomUUID(), version: '0.3.15' };
  assert.equal(commandSchema.safeParse(install).success, true);
  assert.equal(commandSchema.safeParse({ ...install, force: true }).success, true);
  assert.equal(commandSchema.safeParse({ ...install, force: 'yes' }).success, false);
});

test("an answer to Claude's plan carries a mode it may be carried out in, the plan changed or feedback", () => {
  const reply = {
    type: 'approval.reply',
    requestId: randomUUID(),
    sessionId: randomUUID(),
    runId: randomUUID(),
    approvalId: randomUUID(),
    allowed: true,
  };
  const parsed = commandSchema.parse({
    ...reply,
    plan: { mode: 'acceptEdits', edited: '# 计划\n\n1. 改\n' },
  });
  assert.ok(parsed.type === 'approval.reply' && parsed.plan?.mode === 'acceptEdits');
  assert.ok(
    commandSchema.safeParse({ ...reply, allowed: false, plan: { feedback: '再想想' } }).success,
  );
  // The mode that asks about nothing needs a run started in it; plan mode is what is being left.
  for (const mode of ['bypassPermissions', 'plan'])
    assert.equal(commandSchema.safeParse({ ...reply, plan: { mode } }).success, false, mode);
  assert.equal(commandSchema.safeParse({ ...reply, plan: { edited: '  ' } }).success, false);
  // What the CLI says of its mode is one of the modes the session may be in.
  assert.ok(
    eventSchema.safeParse({
      sessionId: randomUUID(),
      runId: randomUUID(),
      sequence: 1,
      createdAt: new Date().toISOString(),
      payload: { type: 'native.mode', permissionMode: 'plan' },
    }).success,
  );
});

// A setting added within a protocol version is read as unset from a service that does not send it yet.
test('settings from a service without the task list setting still parse, as unset', () => {
  const values = Object.fromEntries(
    Object.keys(nativeSettingsSchema.shape)
      .filter((key) => key !== 'todoTools')
      .map((key) => [key, null]),
  );
  const message = serverMessageSchema.parse({
    type: 'settings.state',
    requestId: randomUUID(),
    values,
  });
  assert.equal(message.type === 'settings.state' && message.values.todoTools, null);
});

test('mcp.offer and devices[].mcps enforce name, transport, state, count, and strict wire boundaries', () => {
  assert.equal(TUNNEL_TARGETS.mcp, 'mcp.invalid:1');

  const valid = {
    type: 'mcp.offer',
    servers: [
      { name: 'playwright', transport: 'stdio', state: 'ready', tools: 12 },
      { name: 'figma', transport: 'http', state: 'idle' },
      { name: 'legacy_1', transport: 'sse', state: 'connecting' },
      { name: 'broken', transport: 'http', state: 'error', error: 'Connection refused' },
    ],
  };
  assert.equal(mcpOfferSchema.safeParse(valid).success, true);
  assert.equal(mcpOfferSchema.safeParse({ type: 'mcp.offer', servers: [] }).success, true);

  // Reject consecutive underscores, bad characters, unsupported transport, extra fields, and oversized error.
  for (const badServer of [
    { name: 'bad__name', transport: 'stdio', state: 'ready' },
    { name: '-bad', transport: 'stdio', state: 'ready' },
    { name: 'x'.repeat(49), transport: 'stdio', state: 'ready' },
    { name: 'ws-srv', transport: 'ws', state: 'ready' },
    { name: 'bad-state', transport: 'http', state: 'disabled' },
    { name: 'leaked', transport: 'stdio', state: 'ready', command: 'npx' },
    { name: 'leaked-url', transport: 'http', state: 'ready', url: 'http://127.0.0.1:1' },
    { name: 'neg-tools', transport: 'stdio', state: 'ready', tools: -1 },
    {
      name: 'long-err',
      transport: 'http',
      state: 'error',
      error: 'x'.repeat(MAX_MCP_ERROR_LENGTH + 1),
    },
  ]) {
    assert.equal(
      mcpOfferSchema.safeParse({ type: 'mcp.offer', servers: [badServer] }).success,
      false,
      JSON.stringify(badServer),
    );
  }

  // Reject duplicate names and > MAX_MCP_SERVERS entries.
  assert.equal(
    mcpOfferSchema.safeParse({
      type: 'mcp.offer',
      servers: [
        { name: 'dup', transport: 'stdio', state: 'ready' },
        { name: 'dup', transport: 'http', state: 'idle' },
      ],
    }).success,
    false,
  );
  assert.equal(
    mcpOfferSchema.safeParse({
      type: 'mcp.offer',
      servers: Array.from({ length: MAX_MCP_SERVERS + 1 }, (_, i) => ({
        name: `srv-${i}`,
        transport: 'stdio',
        state: 'idle',
      })),
    }).success,
    false,
  );

  // `mcp.offer` is strict and never accepts server-assigned `ccName` from clients.
  assert.equal(
    mcpOfferSchema.safeParse({
      type: 'mcp.offer',
      servers: [
        { name: 'playwright', transport: 'stdio', state: 'ready', ccName: 'work-pc-playwright' },
      ],
    }).success,
    false,
  );

  // `devices[].mcps` carries optional server-assigned `ccName` without bumping protocol version.
  const devicesMsg = serverMessageSchema.parse({
    type: 'devices',
    devices: [
      {
        id: randomUUID(),
        name: 'work-pc',
        platform: 'win32',
        ready: true,
        shells: ['pwsh'],
        mcps: valid.servers.map((server, idx) =>
          idx === 0 ? { ...server, ccName: `work-pc-${server.name}` } : server,
        ),
      },
    ],
  });
  assert.equal(devicesMsg.type === 'devices' && devicesMsg.devices[0].mcps?.length, 4);
  assert.equal(
    devicesMsg.type === 'devices' && devicesMsg.devices[0].mcps?.[0]?.ccName,
    'work-pc-playwright',
  );
  assert.equal(devicesMsg.type === 'devices' && devicesMsg.devices[0].mcps?.[1]?.ccName, undefined);

  // Invalid `ccName` (over 60 chars or containing `__`) is rejected on `devices[].mcps`.
  assert.equal(
    serverMessageSchema.safeParse({
      type: 'devices',
      devices: [
        {
          id: randomUUID(),
          name: 'work-pc',
          ready: true,
          mcps: [{ name: 'demo', transport: 'stdio', state: 'ready', ccName: 'work-pc__demo' }],
        },
      ],
    }).success,
    false,
  );
});

test('session.mcp exchanges only scoped names and allows empty replacements and withdrawals', () => {
  const command = {
    type: 'session.mcp',
    requestId: randomUUID(),
    sessionId: randomUUID(),
    registrationId: randomUUID(),
    servers: ['demo', 'another_server'],
  };
  assert.deepEqual(commandSchema.parse(command), command);
  assert.deepEqual(commandSchema.parse({ ...command, servers: [] }), { ...command, servers: [] });
  const { registrationId: _, ...withoutId } = command;
  assert.equal(commandSchema.safeParse({ ...withoutId, servers: [] }).success, true);
  for (const invalid of [
    withoutId,
    { ...command, sessionId: 'not-a-session-id' },
    { ...command, registrationId: 'not-a-registration-id' },
    { ...command, servers: ['one', 'one'] },
    { ...command, servers: ['bad__name'] },
    { ...command, servers: Array.from({ length: MAX_MCP_SERVERS + 1 }, (_, n) => `mcp-${n}`) },
    { ...command, servers: [{ name: 'demo', url: 'http://127.0.0.1:1/mcp' }] },
    { ...command, headers: { Authorization: 'Bearer example' } },
    { ...command, env: { TOKEN: 'example' } },
  ]) {
    assert.equal(sessionMcpSchema.safeParse(invalid).success, false);
    assert.equal(commandSchema.safeParse(invalid).success, false);
  }
});

test('background service frames and commands enforce name safety, bounds, and action shapes', () => {
  for (const good of ['web', 'api-1', 'watch.ts_2', 'a', 'a'.repeat(40)]) {
    assert.equal(bgServiceNameSchema.safeParse(good).success, true, good);
  }
  for (const bad of [
    '',
    '-web',
    '.hidden',
    'Web',
    'a..b',
    '..',
    'a/b',
    'a\\b',
    'a b',
    'a'.repeat(41),
  ]) {
    assert.equal(bgServiceNameSchema.safeParse(bad).success, false, bad);
  }

  const now = new Date().toISOString();
  const summary = {
    name: 'dev-web',
    command: 'npm run dev',
    shell: 'pwsh' as const,
    cwd: 'D:\\work\\demo',
    session: { id: randomUUID(), title: '调试前端' },
    state: 'running' as const,
    pid: 4242,
    startedAt: now,
    endedAt: null,
    exitCode: null,
  };
  assert.equal(bgOfferSchema.safeParse({ type: 'bg.offer', services: [summary] }).success, true);
  assert.equal(
    bgOfferSchema.safeParse({ type: 'bg.offer', services: [summary, summary] }).success,
    false,
  );
  assert.equal(
    bgOfferSchema.safeParse({
      type: 'bg.offer',
      services: Array.from({ length: MAX_BG_SERVICES + 1 }, (_, i) => ({
        ...summary,
        name: `svc-${i}`,
      })),
    }).success,
    false,
  );
  assert.equal(MAX_BG_COMMAND_LENGTH, 16_384);
  assert.equal(MAX_BG_COMMAND_PREVIEW_LENGTH, 256);
  assert.equal(MAX_BG_CWD_LENGTH, 1024);

  // Preview truncation respects surrogate pairs and sets `truncated: true` past 256 code units.
  assert.deepEqual(truncateBgCommandPreview('x'.repeat(256)), {
    command: 'x'.repeat(256),
    truncated: false,
  });
  const emojiBoundary = `${'a'.repeat(255)}🚀tail`;
  const emojiPreview = truncateBgCommandPreview(emojiBoundary);
  assert.equal(emojiPreview.truncated, true);
  assert.equal(emojiPreview.command, 'a'.repeat(255));
  assert.equal(
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(
      emojiPreview.command,
    ),
    false,
  );

  assert.equal(
    bgOfferSchema.safeParse({
      type: 'bg.offer',
      services: [{ ...summary, command: 'a\0b' }],
    }).success,
    false,
  );
  assert.equal(
    bgOfferSchema.safeParse({
      type: 'bg.offer',
      services: [{ ...summary, command: 'a'.repeat(MAX_BG_COMMAND_PREVIEW_LENGTH + 1) }],
    }).success,
    false,
  );
  assert.equal(
    bgOfferSchema.safeParse({
      type: 'bg.offer',
      services: [
        {
          ...summary,
          command: 'a'.repeat(MAX_BG_COMMAND_PREVIEW_LENGTH),
          commandTruncated: true,
        },
      ],
    }).success,
    true,
  );

  const requestId = randomUUID();
  const deviceId = randomUUID();
  assert.equal(
    serverMessageSchema.safeParse({
      type: 'bg.request',
      requestId,
      action: 'run',
      name: 'dev-web',
      command: 'npm run dev',
      shell: 'pwsh',
      cwd: 'D:\\work\\demo',
      session: { id: randomUUID(), title: '开发' },
    }).success,
    true,
  );
  assert.equal(
    bgRequestSchema.safeParse({
      type: 'bg.request',
      requestId,
      action: 'run',
      name: 'dev-web',
    }).success,
    false,
  );
  assert.equal(
    bgRequestSchema.safeParse({
      type: 'bg.request',
      requestId,
      action: 'run',
      name: 'dev-web',
      command: 'x'.repeat(MAX_BG_COMMAND_LENGTH + 1),
    }).success,
    false,
  );
  assert.equal(
    bgRequestSchema.safeParse({
      type: 'bg.request',
      requestId,
      action: 'run',
      name: 'dev-web',
      command: 'npm test',
      cwd: 'x'.repeat(MAX_BG_CWD_LENGTH + 1),
    }).success,
    false,
  );
  assert.equal(
    bgRequestSchema.safeParse({
      type: 'bg.request',
      requestId,
      action: 'run',
      name: 'dev-web',
      command: 'echo line1\n\techo line2\r\n',
    }).success,
    true,
  );
  for (const badCtrl of ['\x00', '\x07', '\x1b', '\x7f']) {
    assert.equal(
      bgRequestSchema.safeParse({
        type: 'bg.request',
        requestId,
        action: 'run',
        name: 'dev-web',
        command: `echo ${badCtrl}bad`,
      }).success,
      false,
    );
  }
  assert.equal(
    bgRequestSchema.safeParse({
      type: 'bg.request',
      requestId,
      action: 'log',
      name: 'dev-web',
      tail: 100,
    }).success,
    true,
  );
  assert.equal(
    bgRequestSchema.safeParse({
      type: 'bg.request',
      requestId,
      action: 'log',
      name: 'dev-web',
      tail: 100,
      command: true,
    }).success,
    true,
  );
  assert.equal(
    bgRequestSchema.safeParse({
      type: 'bg.request',
      requestId,
      action: 'log',
      name: 'dev-web',
      tail: 100,
      command: 'not-a-boolean',
    }).success,
    false,
  );
  assert.equal(
    bgRequestSchema.safeParse({
      type: 'bg.request',
      requestId,
      action: 'log',
      name: 'dev-web',
      tail: MAX_BG_LOG_LINES + 1,
    }).success,
    false,
  );
  assert.equal(
    bgRequestSchema.safeParse({
      type: 'bg.request',
      requestId,
      action: 'stop',
      name: 'dev-web',
      command: 'unexpected',
    }).success,
    false,
  );
  assert.equal(
    bgRequestSchema.safeParse({
      type: 'bg.request',
      requestId,
      action: 'restart',
      name: 'dev-web',
      byUser: true,
    }).success,
    true,
  );
  assert.equal(
    bgRequestSchema.safeParse({
      type: 'bg.request',
      requestId,
      action: 'run',
      name: 'dev-web',
      command: 'npm run dev',
      byUser: true,
    }).success,
    false,
  );
  assert.equal(
    bgRequestSchema.safeParse({
      type: 'bg.request',
      requestId,
      action: 'stop',
      name: 'dev-web',
      byUser: true,
    }).success,
    false,
  );

  assert.equal(
    bgAnswerSchema.safeParse({
      type: 'bg.answer',
      requestId,
      ok: true,
      service: summary,
    }).success,
    true,
  );
  assert.equal(
    bgAnswerSchema.safeParse({
      type: 'bg.answer',
      requestId,
      ok: true,
      log: 'x'.repeat(MAX_BG_LOG_BYTES + 1),
    }).success,
    false,
  );

  assert.equal(
    commandSchema.safeParse({ type: 'bg.stop', requestId, deviceId, name: 'dev-web' }).success,
    true,
  );
  assert.equal(
    commandSchema.safeParse({ type: 'bg.restart', requestId, deviceId, name: 'dev-web' }).success,
    true,
  );
  const parsedLogCmd = commandSchema.parse({
    type: 'bg.log',
    requestId,
    deviceId,
    name: 'dev-web',
    command: true,
  });
  assert.equal(parsedLogCmd.type === 'bg.log' && parsedLogCmd.tail, 200);
  assert.equal(parsedLogCmd.type === 'bg.log' && parsedLogCmd.command, true);
  assert.equal(
    serverMessageSchema.safeParse({
      type: 'bg.log',
      requestId,
      deviceId,
      name: 'dev-web',
      content: 'ready on :5173\n',
      truncated: false,
      command: 'npm run dev -- --port 5173',
    }).success,
    true,
  );
  // JSON byte budget on `bg.answer` and `bg.log`: 1000 long Chinese + ANSI lines (~375 KiB JSON) exceeds
  // MAX_FRAME_BYTES (256 KiB), while `truncateBgLogTail` bounds Chinese + ANSI + emoji cleanly within 96 KiB.
  const heavyLines = Array.from(
    { length: 1000 },
    (_, idx) => `\x1b[31m【错误 ${idx}】🚀 ${'中文构建与编译诊断日志输出内容'.repeat(8)}\x1b[0m`,
  ).join('\n');
  assert.ok(jsonByteLength(heavyLines) > MAX_FRAME_BYTES);
  assert.equal(
    bgAnswerSchema.safeParse({ type: 'bg.answer', requestId, ok: true, log: heavyLines }).success,
    false,
  );
  assert.equal(
    serverMessageSchema.safeParse({
      type: 'bg.log',
      requestId,
      deviceId,
      name: 'dev-web',
      content: heavyLines,
      truncated: false,
    }).success,
    false,
  );
  const clipped = truncateBgLogTail(heavyLines);
  assert.equal(clipped.truncated, true);
  assert.ok(jsonByteLength(clipped.text) <= MAX_BG_LOG_BYTES);
  assert.equal(
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(clipped.text),
    false,
  );
  assert.ok(clipped.text.endsWith('日志输出内容\x1b[0m'));
  const validAnswer = {
    type: 'bg.answer' as const,
    requestId,
    ok: true,
    log: clipped.text,
    truncated: true,
  };
  assert.equal(bgAnswerSchema.safeParse(validAnswer).success, true);
  assert.ok(Buffer.byteLength(JSON.stringify(validAnswer), 'utf8') < MAX_FRAME_BYTES);
  const validLogMsg = {
    type: 'bg.log' as const,
    requestId,
    deviceId,
    name: 'dev-web',
    content: clipped.text,
    truncated: true,
  };
  assert.equal(serverMessageSchema.safeParse(validLogMsg).success, true);
  assert.ok(Buffer.byteLength(JSON.stringify(validLogMsg), 'utf8') < MAX_FRAME_BYTES);

  // Including a 16K CJK full `command` deducts its JSON bytes from the log budget so `bg.answer` and `bg.log`
  // stay strictly within `MAX_BG_LOG_BYTES` and well below `MAX_FRAME_BYTES`.
  const maxFullCommand = '令'.repeat(MAX_BG_COMMAND_LENGTH);
  const logWithFullCommand = truncateBgLogTail(
    heavyLines,
    MAX_BG_LOG_BYTES - jsonByteLength(maxFullCommand),
  );
  const answerWithCmd = {
    type: 'bg.answer' as const,
    requestId,
    ok: true,
    log: logWithFullCommand.text,
    truncated: true,
    command: maxFullCommand,
  };
  assert.equal(bgAnswerSchema.safeParse(answerWithCmd).success, true);
  assert.ok(Buffer.byteLength(JSON.stringify(answerWithCmd), 'utf8') < MAX_FRAME_BYTES);
  assert.equal(
    bgAnswerSchema.safeParse({
      ...answerWithCmd,
      log: clipped.text,
    }).success,
    false,
  );
  const logMsgWithCmd = {
    type: 'bg.log' as const,
    requestId,
    deviceId,
    name: 'dev-web',
    content: logWithFullCommand.text,
    truncated: true,
    command: maxFullCommand,
  };
  assert.equal(serverMessageSchema.safeParse(logMsgWithCmd).success, true);
  assert.ok(Buffer.byteLength(JSON.stringify(logMsgWithCmd), 'utf8') < MAX_FRAME_BYTES);

  // Worst-case 16 running services with 256-char CJK command preview, 1024-char CJK cwd, and 120-char CJK title
  // fit comfortably inside MAX_BG_OFFER_BYTES, while 50 maximal entries exceeding MAX_BG_OFFER_BYTES are rejected.
  const maxSummary = (idx: number) => ({
    name: `svc-${idx}`,
    command: '中'.repeat(MAX_BG_COMMAND_PREVIEW_LENGTH),
    commandTruncated: true as const,
    shell: 'pwsh' as const,
    cwd: `D:\\${'目'.repeat(MAX_BG_CWD_LENGTH - 3)}`,
    session: { id: randomUUID(), title: '标'.repeat(120) },
    state: 'running' as const,
    pid: 1000 + idx,
    startedAt: now,
    endedAt: null,
    exitCode: null,
  });
  const sixteenRunning = {
    type: 'bg.offer' as const,
    services: Array.from({ length: MAX_BG_RUNNING }, (_, i) => maxSummary(i)),
  };
  assert.ok(jsonByteLength(sixteenRunning) <= MAX_BG_OFFER_BYTES);
  assert.equal(bgOfferSchema.safeParse(sixteenRunning).success, true);

  const fiftyMax = {
    type: 'bg.offer' as const,
    services: Array.from({ length: MAX_BG_SERVICES }, (_, i) => ({
      ...maxSummary(i),
      state: 'exited' as const,
      pid: null,
      endedAt: now,
      exitCode: 0,
    })),
  };
  assert.ok(jsonByteLength(fiftyMax) > MAX_BG_OFFER_BYTES);
  assert.equal(bgOfferSchema.safeParse(fiftyMax).success, false);

  const devicesMsg = serverMessageSchema.parse({
    type: 'devices',
    devices: [{ id: deviceId, name: 'work-pc', ready: true, bg: [summary] }],
  });
  assert.equal(devicesMsg.type === 'devices' && devicesMsg.devices[0].bg?.[0]?.name, 'dev-web');
});

// A reply names a file on another computer as scp does, after its host; a shell's host is its computer's, and a
// drive scp writes after a slash is the drive's.
test('a path after its host is read as both', () => {
  assert.deepEqual(hostPath('device-laptop-pwsh:/D:/notes/a.md'), {
    host: 'device-laptop',
    path: 'D:/notes/a.md',
  });
  assert.deepEqual(hostPath('server:/srv/x.log'), { host: 'server', path: '/srv/x.log' });
  assert.deepEqual(hostPath('device:src/a.ts'), { host: 'device', path: 'src/a.ts' });
  for (const other of [
    'D:/notes',
    'https://x',
    'device-x://y',
    'devices:/a',
    'server:',
    'src/a.ts',
  ])
    assert.equal(hostPath(other), null, other);
});

test('subagent reads accept only parent-scoped identifiers and positive cursors', () => {
  const request = {
    type: 'subagent.history',
    requestId: randomUUID(),
    sessionId: randomUUID(),
    agentId: 'a12345',
  };
  assert.ok(commandSchema.safeParse(request).success);
  for (const invalid of [
    { agentId: '../another' },
    { agentId: 'a/b' },
    { agentId: 'a\\b' },
    { agentId: '' },
    { agentId: 'a'.repeat(129) },
    { dir: '/elsewhere' },
    { beforeSequence: 0 },
  ])
    assert.ok(!commandSchema.safeParse({ ...request, ...invalid }).success);
  const list = {
    type: 'subagent.list',
    requestId: request.requestId,
    sessionId: request.sessionId,
  };
  assert.ok(commandSchema.safeParse(list).success);
  assert.ok(!commandSchema.safeParse({ ...list, offset: -1 }).success);
  assert.ok(!commandSchema.safeParse({ ...list, offset: 1.5 }).success);
});
