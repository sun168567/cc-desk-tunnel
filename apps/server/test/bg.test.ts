import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import {
  PROTOCOL_VERSION,
  serverMessageSchema,
  truncateBgCommandPreview,
  type BgRequest,
  type BgServiceSummary,
  type ServerMessage,
} from '@cc-desk-tunnel/protocol';
import {
  HELP_TEXT,
  bgSocket,
  formatBgList,
  formatBgOutcome,
  parseBgArgs,
  quoteShellCommand,
} from '../src/bg-command.ts';
import { createProxyServer } from '../src/server.ts';
import { sessionSsh } from '../src/tunnel.ts';

const bgScriptPath = fileURLToPath(new URL('../src/bg-command.ts', import.meta.url));
const token = 'bg-server-test-' + randomUUID();

function runBgCli(
  socketPath: string,
  sessionId: string,
  args: string[],
  script = bgScriptPath,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [script, socketPath, sessionId, ...args],
      { windowsHide: true, timeout: 15_000 },
      (error, stdout, stderr) => {
        resolve({
          code: error && typeof error.code === 'number' ? error.code : error ? 1 : 0,
          stdout: String(stdout),
          stderr: String(stderr),
        });
      },
    );
  });
}

async function serverFixture(t: TestContext, graceMs = 2000) {
  const dataDir = mkdtempSync(join(tmpdir(), 'cc-bg-server-'));
  const webDirectory = join(dataDir, 'frontend');
  mkdirSync(webDirectory);
  writeFileSync(join(webDirectory, 'index.html'), '<!doctype html><title>Workbench</title>');
  const server = createProxyServer({
    token,
    dataDir,
    webDirectory,
    graceMs,
    tunnel: { pairMs: 5000, probe: async () => {} },
  });
  const httpUrl = await server.listen(0);
  const wsUrl = httpUrl.replace('http', 'ws') + '/ws';
  const sockets: WebSocket[] = [];
  t.after(async () => {
    for (const sock of sockets) sock.terminate();
    await server.close();
    rmSync(dataDir, { recursive: true, force: true });
  });

  async function connectPeer({
    deviceName = '开发机',
    deviceId = randomUUID(),
    platform = 'win32' as 'win32' | 'darwin' | 'linux',
    tunnel = true,
    shells = ['pwsh', 'bash'] as ('pwsh' | 'bash' | 'zsh')[],
  } = {}) {
    const socket = new WebSocket(wsUrl);
    sockets.push(socket);
    const messages: ServerMessage[] = [];
    socket.on('message', (raw) =>
      messages.push(serverMessageSchema.parse(JSON.parse(raw.toString()))),
    );
    await once(socket, 'open');

    async function next<T extends ServerMessage['type']>(
      type: T,
      predicate?: (msg: Extract<ServerMessage, { type: T }>) => boolean,
    ): Promise<Extract<ServerMessage, { type: T }>> {
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const idx = messages.findIndex(
          (m) =>
            m.type === type && (!predicate || predicate(m as Extract<ServerMessage, { type: T }>)),
        );
        if (idx >= 0) return messages.splice(idx, 1)[0] as Extract<ServerMessage, { type: T }>;
        await delay(5);
      }
      throw new Error(`Timed out waiting for ${type}: ${JSON.stringify(messages)}`);
    }

    socket.send(
      JSON.stringify({
        type: 'auth',
        token,
        protocolVersion: PROTOCOL_VERSION,
        deviceName,
        tunnel,
      }),
    );
    socket.send(JSON.stringify({ type: 'device', id: deviceId, platform }));
    const ready = await next('ready');
    if (tunnel) {
      await next('tunnel.offer');
      socket.send(
        JSON.stringify({
          type: 'tunnel.credentials',
          connectionId: ready.connectionId,
          username: 'tester',
          privateKey: 'unused',
          hostPublicKey: 'ssh-ed25519 AAAA',
          shells,
        }),
      );
      await next('tunnel.ready');
    }
    return { socket, messages, next, deviceId, connectionId: ready.connectionId };
  }

  async function connectBrowser() {
    const enablePeer = await connectPeer({ tunnel: false, deviceName: '桌面窗口' });
    const reqId = randomUUID();
    enablePeer.socket.send(
      JSON.stringify({
        type: 'web.settings.update',
        requestId: reqId,
        values: { enabled: true },
      }),
    );
    const enabled = await enablePeer.next('response', (m) => m.requestId === reqId);
    assert.equal(enabled.ok, true);

    const loginRes = await fetch(`${httpUrl}/api/login`, {
      method: 'POST',
      headers: { Origin: httpUrl, 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: token }),
    });
    assert.equal(loginRes.status, 200);
    const cookie = loginRes.headers.get('set-cookie')!.split(';')[0];

    const socket = new WebSocket(httpUrl.replace('http', 'ws') + '/api/ws', {
      origin: httpUrl,
      headers: { Cookie: cookie },
    });
    sockets.push(socket);
    const messages: ServerMessage[] = [];
    socket.on('message', (raw) =>
      messages.push(serverMessageSchema.parse(JSON.parse(raw.toString()))),
    );
    await once(socket, 'open');
    socket.send(JSON.stringify({ type: 'web.auth', protocolVersion: PROTOCOL_VERSION }));

    async function next<T extends ServerMessage['type']>(
      type: T,
      predicate?: (msg: Extract<ServerMessage, { type: T }>) => boolean,
    ): Promise<Extract<ServerMessage, { type: T }>> {
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline) {
        const idx = messages.findIndex(
          (m) =>
            m.type === type && (!predicate || predicate(m as Extract<ServerMessage, { type: T }>)),
        );
        if (idx >= 0) return messages.splice(idx, 1)[0] as Extract<ServerMessage, { type: T }>;
        await delay(5);
      }
      throw new Error(`Timed out waiting for browser ${type}: ${JSON.stringify(messages)}`);
    }
    await next('ready');
    return { socket, messages, next };
  }

  return { dataDir, server, httpUrl, connectPeer, connectBrowser, socketPath: bgSocket(dataDir) };
}

test('bg CLI parses subcommands, options, quoting, tables, and actionable error messages', async (t) => {
  assert.deepEqual(parseBgArgs(['--help']), { kind: 'help' });
  assert.deepEqual(parseBgArgs(['run', '--help']), { kind: 'help' });
  assert.match(HELP_TEXT, /When to use services vs a background Bash task/);
  assert.match(HELP_TEXT, /services wait/);
  assert.match(HELP_TEXT, /0-255/);

  assert.deepEqual(
    parseBgArgs([
      'run',
      'dev-web',
      '--on',
      'device-mac',
      '--shell=zsh',
      '--cwd',
      '/tmp/app',
      '--',
      'npm run dev',
    ]),
    {
      kind: 'request',
      request: {
        action: 'run',
        name: 'dev-web',
        on: 'device-mac',
        shell: 'zsh',
        cwd: '/tmp/app',
        command: 'npm run dev',
      },
    },
  );
  assert.deepEqual(parseBgArgs(['run', 'agent', '--', 'codex', 'exec', "fix user's bug"]), {
    kind: 'request',
    request: {
      action: 'run',
      name: 'agent',
      argv: ['codex', 'exec', "fix user's bug"],
    },
  });
  assert.equal(
    quoteShellCommand(['codex', 'exec', "fix user's bug"], 'pwsh'),
    "codex exec 'fix user''s bug'",
  );
  assert.equal(
    quoteShellCommand(['codex', 'exec', "fix user's bug"], 'bash'),
    "codex exec 'fix user'\\''s bug'",
  );

  assert.deepEqual(parseBgArgs(['list']), { kind: 'request', request: { action: 'list' } });
  assert.deepEqual(parseBgArgs(['log', 'dev-web']), {
    kind: 'request',
    request: { action: 'log', name: 'dev-web', tail: 100 },
  });
  assert.deepEqual(parseBgArgs(['log', 'dev-web', '--tail', '25']), {
    kind: 'request',
    request: { action: 'log', name: 'dev-web', tail: 25 },
  });
  assert.deepEqual(parseBgArgs(['wait', 'dev-web', '--timeout=30']), {
    kind: 'request',
    request: { action: 'wait', name: 'dev-web', timeout: 30 },
  });

  // Invalid names, flags, and missing command lines return clear guidance.
  assert.equal(parseBgArgs(['run', '../escape', '--', 'echo hi']).kind, 'error');
  assert.equal(parseBgArgs(['run', 'a..b', '--', 'echo hi']).kind, 'error');
  assert.equal(parseBgArgs(['run', 'Upper', '--', 'echo hi']).kind, 'error');
  assert.equal(parseBgArgs(['run', 'web', '--port', '3000']).kind, 'error');
  assert.equal(parseBgArgs(['log', 'web', '--tail', '0']).kind, 'error');
  assert.equal(parseBgArgs(['wait', 'web', '--timeout', '0']).kind, 'error');

  const table = formatBgList(
    [
      {
        host: 'device-work',
        deviceName: 'Work PC',
        ready: true,
        services: [
          {
            name: 'dev-web',
            command: 'npm run dev',
            shell: 'pwsh',
            cwd: 'D:\\work\\app',
            session: { id: '11111111-1111-4111-8111-111111111111', title: '前端调试' },
            state: 'running',
            pid: 4321,
            startedAt: '2026-12-06T08:00:00.000Z',
            endedAt: null,
            exitCode: null,
          },
          {
            name: 'long-cmd',
            command: 'a'.repeat(256),
            commandTruncated: true,
            shell: 'pwsh',
            cwd: 'D:\\work\\app',
            state: 'running',
            pid: 4322,
            startedAt: '2026-12-06T08:00:00.000Z',
            endedAt: null,
            exitCode: null,
          },
        ],
      },
    ],
    false,
  );
  assert.match(table, /^COMPUTER\s+NAME\s+STATE\s+PID\s+EXIT\s+SHELL\s+STARTED/m);
  assert.match(
    table,
    /device-work "Work PC".*dev-web.*running.*4321.*11111111-1111-4111-8111-111111111111 "前端调试".*D:\\work\\app.*npm run dev/,
  );
  assert.match(table, new RegExp(`long-cmd.*${'a'.repeat(256)}…`));

  const already = formatBgOutcome(
    { outcome: 'already_running', computer: 'device-work "Work PC"', serviceName: 'dev-web' },
    { action: 'run', name: 'dev-web', on: 'device-work', command: 'npm run dev' },
  );
  assert.equal(already.exitCode, 1);
  assert.match(already.stderr ?? '', /services restart dev-web --on device-work/);

  // `services wait` forwards the service's own exit code (0-255), maps out-of-range/negative codes to 1, and returns 0 on stopped.
  const baseSvc: BgServiceSummary = {
    name: 'task',
    command: 'echo hi',
    shell: 'pwsh',
    cwd: 'D:\\work',
    state: 'exited',
    pid: null,
    startedAt: '2026-12-06T08:00:00.000Z',
    endedAt: '2026-12-06T08:01:00.000Z',
    exitCode: 0,
  };
  assert.equal(
    formatBgOutcome({ outcome: 'waited', computer: 'device', service: { ...baseSvc, exitCode: 0 } })
      .exitCode,
    0,
  );
  assert.equal(
    formatBgOutcome({ outcome: 'waited', computer: 'device', service: { ...baseSvc, exitCode: 7 } })
      .exitCode,
    7,
  );
  assert.equal(
    formatBgOutcome({
      outcome: 'waited',
      computer: 'device',
      service: { ...baseSvc, exitCode: 300 },
    }).exitCode,
    1,
  );
  assert.equal(
    formatBgOutcome({
      outcome: 'waited',
      computer: 'device',
      service: { ...baseSvc, exitCode: -1 },
    }).exitCode,
    1,
  );
  assert.equal(
    formatBgOutcome({
      outcome: 'waited',
      computer: 'device',
      service: { ...baseSvc, state: 'stopped', exitCode: null },
    }).exitCode,
    0,
  );

  // Standalone CLI script starts cleanly from outside the workspace without resolving workspace packages.
  const isolatedDir = mkdtempSync(join(tmpdir(), 'cc-bg-isolated-'));
  t.after(() => rmSync(isolatedDir, { recursive: true, force: true }));
  const isolatedScript = join(isolatedDir, 'bg-command.ts');
  copyFileSync(bgScriptPath, isolatedScript);
  const helpRun = await new Promise<{ code: number; stdout: string }>((resolve) => {
    execFile(
      process.execPath,
      [isolatedScript, '--help'],
      { cwd: isolatedDir, windowsHide: true },
      (err, stdout) => resolve({ code: err ? 1 : 0, stdout: String(stdout) }),
    );
  });
  assert.equal(helpRun.code, 0);
  assert.match(helpRun.stdout, /Usage:\n  services run/);

  // `sessionSsh` installs `services` alongside `devices` and `forward` on every session's bin directory, and the
  // shell Claude's Bash tool runs finds each of them there: none is shadowed by a builtin (bash's own `bg` was).
  const sessionDir = mkdtempSync(join(tmpdir(), 'cc-bg-sess-'));
  t.after(() => rmSync(sessionDir, { recursive: true, force: true }));
  const { bin } = sessionSsh(sessionDir, randomUUID(), undefined);
  const commands = ['devices', 'forward', 'scp', 'services', 'sftp', 'ssh'];
  assert.ok(bin);
  assert.deepEqual(readdirSync(bin).sort(), commands);
  if (process.platform !== 'win32')
    for (const name of commands)
      assert.equal(
        execFileSync('bash', ['-c', `type -t ${name}`], {
          env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
          encoding: 'utf8',
        }).trim(),
        'file',
        name,
      );
});

test('server aggregates bg.offer into devices[].bg and forwards bg CLI commands with project/home cwd rules', async (t) => {
  const fx = await serverFixture(t);
  const winId = randomUUID();
  const macId = randomUUID();
  const win = await fx.connectPeer({
    deviceName: 'WinBox',
    deviceId: winId,
    platform: 'win32',
    shells: ['pwsh', 'bash'],
  });
  const mac = await fx.connectPeer({
    deviceName: 'MacBook',
    deviceId: macId,
    platform: 'darwin',
    shells: ['zsh'],
  });
  const viewer = await fx.connectPeer({ tunnel: false, deviceName: 'Viewer' });

  // Create a session belonging to WinBox so `services` without `--on` targets WinBox and defaults cwd to its projectPath.
  const createReqId = randomUUID();
  win.socket.send(
    JSON.stringify({
      type: 'session.create',
      requestId: createReqId,
      title: '联调前后端',
      projectPath: 'D:\\projects\\portal',
    }),
  );
  const created = await win.next('response', (m) => m.requestId === createReqId);
  assert.equal(created.ok, true);
  const sessionId = created.sessionId!;

  // Device-side mock responder for WinBox and MacBook.
  const startedAt = new Date().toISOString();
  const winServices = new Map<string, BgServiceSummary>();
  const macServices = new Map<string, BgServiceSummary>();
  const receivedRequests: { target: string; req: BgRequest }[] = [];

  function attachMockBg(
    peer: typeof win,
    label: string,
    table: Map<string, BgServiceSummary>,
    defaultHome: string,
  ) {
    peer.socket.on('message', (raw) => {
      const msg = JSON.parse(raw.toString()) as ServerMessage;
      if (msg.type !== 'bg.request') return;
      receivedRequests.push({ target: label, req: msg });
      if (msg.action === 'run') {
        if (table.get(msg.name)?.state === 'running') {
          peer.socket.send(
            JSON.stringify({
              type: 'bg.answer',
              requestId: msg.requestId,
              ok: false,
              code: 'already_running',
            }),
          );
          return;
        }
        const preview = truncateBgCommandPreview(String(msg.command));
        const record: BgServiceSummary = {
          name: msg.name,
          command: preview.command,
          ...(preview.truncated ? { commandTruncated: true } : {}),
          shell: msg.shell ?? 'pwsh',
          cwd: msg.cwd ?? defaultHome,
          ...(msg.session ? { session: msg.session } : {}),
          state: 'running',
          pid: 5100,
          startedAt,
          endedAt: null,
          exitCode: null,
        };
        table.set(msg.name, record);
        peer.socket.send(JSON.stringify({ type: 'bg.offer', services: [...table.values()] }));
        peer.socket.send(
          JSON.stringify({
            type: 'bg.answer',
            requestId: msg.requestId,
            ok: true,
            service: record,
          }),
        );
      } else if (msg.action === 'log') {
        const record = table.get(msg.name);
        if (!record) {
          peer.socket.send(
            JSON.stringify({
              type: 'bg.answer',
              requestId: msg.requestId,
              ok: false,
              code: 'not_found',
            }),
          );
          return;
        }
        peer.socket.send(
          JSON.stringify({
            type: 'bg.answer',
            requestId: msg.requestId,
            ok: true,
            log: `tail=${msg.tail} from ${msg.name}\n`,
            truncated: false,
          }),
        );
      } else if (msg.action === 'stop') {
        const record = table.get(msg.name);
        if (!record) {
          peer.socket.send(
            JSON.stringify({
              type: 'bg.answer',
              requestId: msg.requestId,
              ok: false,
              code: 'not_found',
            }),
          );
          return;
        }
        const updated: BgServiceSummary = {
          ...record,
          state: 'stopped',
          pid: null,
          endedAt: new Date().toISOString(),
          exitCode: null,
        };
        table.set(msg.name, updated);
        peer.socket.send(JSON.stringify({ type: 'bg.offer', services: [...table.values()] }));
        peer.socket.send(
          JSON.stringify({
            type: 'bg.answer',
            requestId: msg.requestId,
            ok: true,
            service: updated,
          }),
        );
      } else if (msg.action === 'restart') {
        const record = table.get(msg.name);
        if (!record) {
          peer.socket.send(
            JSON.stringify({
              type: 'bg.answer',
              requestId: msg.requestId,
              ok: false,
              code: 'not_found',
            }),
          );
          return;
        }
        const restarted: BgServiceSummary = {
          ...record,
          state: 'running',
          pid: 5200,
          startedAt: new Date().toISOString(),
          endedAt: null,
          exitCode: null,
        };
        table.set(msg.name, restarted);
        peer.socket.send(JSON.stringify({ type: 'bg.offer', services: [...table.values()] }));
        peer.socket.send(
          JSON.stringify({
            type: 'bg.answer',
            requestId: msg.requestId,
            ok: true,
            service: restarted,
          }),
        );
      } else if (msg.action === 'rm') {
        const record = table.get(msg.name);
        if (!record) {
          peer.socket.send(
            JSON.stringify({
              type: 'bg.answer',
              requestId: msg.requestId,
              ok: false,
              code: 'not_found',
            }),
          );
          return;
        }
        if (record.state === 'running') {
          peer.socket.send(
            JSON.stringify({
              type: 'bg.answer',
              requestId: msg.requestId,
              ok: false,
              code: 'still_running',
            }),
          );
          return;
        }
        table.delete(msg.name);
        peer.socket.send(JSON.stringify({ type: 'bg.offer', services: [...table.values()] }));
        peer.socket.send(JSON.stringify({ type: 'bg.answer', requestId: msg.requestId, ok: true }));
      }
    });
  }

  attachMockBg(win, 'win', winServices, 'C:\\Users\\tester');
  attachMockBg(mac, 'mac', macServices, '/Users/tester');
  viewer.messages.length = 0;

  // 1. Run on session's own computer (WinBox) with shell suffix `--on device-bash`: defaults cwd to session projectPath!
  const runOwn = await runBgCli(fx.socketPath, sessionId, [
    'run',
    'dev-api',
    '--on',
    'device-bash',
    '--',
    'npm run dev',
  ]);
  assert.equal(runOwn.code, 0, runOwn.stderr);
  assert.match(runOwn.stdout, /Started "dev-api".*shell bash, cwd D:\\projects\\portal/);
  assert.equal(receivedRequests[0].req.cwd, 'D:\\projects\\portal');
  assert.deepEqual(receivedRequests[0].req.session, { id: sessionId, title: '联调前后端' });

  // Viewer window receives `devices[].bg` snapshot.
  const devicesBroadcast = await viewer.next(
    'devices',
    (m) => m.devices.find((d) => d.id === winId)?.bg?.[0]?.name === 'dev-api',
  );
  assert.equal(devicesBroadcast.devices.find((d) => d.id === winId)?.bg?.[0]?.state, 'running');

  // 2. Run on OTHER computer (MacBook): omits cwd so MacBook defaults to its home directory `/Users/tester`.
  const runOther = await runBgCli(fx.socketPath, sessionId, [
    'run',
    'watcher',
    '--on',
    'device-macbook',
    '--',
    'npm',
    'run',
    'watch',
  ]);
  assert.equal(runOther.code, 0, runOther.stderr);
  assert.match(runOther.stdout, /Started "watcher".*shell zsh, cwd \/Users\/tester/);
  assert.equal(receivedRequests[1].req.cwd, undefined);

  // 3. Invalid shell for WinBox (`zsh`) fails cleanly with available shells listed.
  const badShell = await runBgCli(fx.socketPath, sessionId, [
    'run',
    'bad',
    '--shell',
    'zsh',
    '--',
    'echo hi',
  ]);
  assert.equal(badShell.code, 1);
  assert.match(badShell.stderr, /Shell "zsh" is not available.*available: pwsh, bash/);

  // 4. Duplicate running name suggests `services restart`.
  const dup = await runBgCli(fx.socketPath, sessionId, ['run', 'dev-api', '--', 'npm run dev']);
  assert.equal(dup.code, 1);
  assert.match(dup.stderr, /already running.*services restart dev-api/);

  // 5. `services list` without `--on` shows services from both WinBox and MacBook.
  const listAll = await runBgCli(fx.socketPath, sessionId, ['list']);
  assert.equal(listAll.code, 0);
  assert.match(listAll.stdout, /dev-api/);
  assert.match(listAll.stdout, /watcher/);

  // 6. `services log` passes `--tail` and prints raw output.
  const logRes = await runBgCli(fx.socketPath, sessionId, ['log', 'dev-api', '--tail', '42']);
  assert.equal(logRes.code, 0);
  assert.equal(logRes.stdout, 'tail=42 from dev-api\n');

  // 7. `services rm` while running refuses and tells Claude to run `services stop` first.
  const rmRunning = await runBgCli(fx.socketPath, sessionId, ['rm', 'dev-api']);
  assert.equal(rmRunning.code, 1);
  assert.match(rmRunning.stderr, /Stop it first with services stop dev-api/);

  // 8. `services restart`, `services stop`, then `services rm`.
  const restarted = await runBgCli(fx.socketPath, sessionId, ['restart', 'dev-api']);
  assert.equal(restarted.code, 0);
  assert.match(restarted.stdout, /Restarted "dev-api".*pid 5200/);

  const stopped = await runBgCli(fx.socketPath, sessionId, ['stop', 'dev-api']);
  assert.equal(stopped.code, 0);
  assert.match(stopped.stdout, /Stopped "dev-api"/);

  const removed = await runBgCli(fx.socketPath, sessionId, ['rm', 'dev-api']);
  assert.equal(removed.code, 0);
  assert.match(removed.stdout, /Removed "dev-api"/);

  // 8b. ~16K command passes over the enlarged socket request budget and `services list` shows 256-char preview + `…`.
  const cmd16k = `echo ${'汉'.repeat(16_000)}`;
  const run16k = await runBgCli(fx.socketPath, sessionId, ['run', 'big-cmd', '--', cmd16k]);
  assert.equal(run16k.code, 0, run16k.stderr);
  const list16k = await runBgCli(fx.socketPath, sessionId, ['list', '--on', 'device']);
  assert.equal(list16k.code, 0);
  assert.match(list16k.stdout, /big-cmd.*echo 汉{251}…/);

  // 9. Out-of-turn `bg.offer` from a non-tunnel connection closes that connection with 4002.
  const closedPromise = once(viewer.socket, 'close');
  viewer.socket.send(JSON.stringify({ type: 'bg.offer', services: [] }));
  const [closeCode] = await closedPromise;
  assert.equal(closeCode, 4002);
});

test('services wait resolves on state change, survives transient reconnects, and returns non-zero on timeout or offline', async (t) => {
  const fx = await serverFixture(t, 3000);
  const devId = randomUUID();
  let dev = await fx.connectPeer({ deviceName: 'WorkerBox', deviceId: devId });

  const createReqId = randomUUID();
  dev.socket.send(
    JSON.stringify({
      type: 'session.create',
      requestId: createReqId,
      title: '构建等待',
      projectPath: 'D:\\work\\repo',
    }),
  );
  const sessionId = (await dev.next('response', (m) => m.requestId === createReqId)).sessionId!;

  const runningSummary: BgServiceSummary = {
    name: 'long-job',
    command: 'codex exec task',
    shell: 'pwsh',
    cwd: 'D:\\work\\repo',
    state: 'running',
    pid: 7777,
    startedAt: new Date().toISOString(),
    endedAt: null,
    exitCode: null,
  };
  dev.socket.send(JSON.stringify({ type: 'bg.offer', services: [runningSummary] }));
  await dev.next('devices', (m) => m.devices.find((d) => d.id === devId)?.bg?.length === 1);

  // 1. Timeout returns non-zero (124) while service continues running.
  const timedOut = await runBgCli(fx.socketPath, sessionId, ['wait', 'long-job', '--timeout', '1']);
  assert.equal(timedOut.code, 124);
  assert.match(timedOut.stderr, /Timed out after 1s waiting for "long-job"/);

  // 2. Start `services wait` in background, wait until the request actually reaches the server socket
  // (avoids racing Node subprocess startup under heavy parallel test load), simulate abrupt drop
  // and reconnect, then report exitCode 7.
  const relayPath =
    process.platform === 'win32'
      ? `\\\\.\\pipe\\ccdt-bg-relay-${randomUUID()}`
      : join(tmpdir(), `ccdt-bg-relay-${randomUUID().slice(0, 8)}.sock`);
  let markWaitSent!: () => void;
  const waitSent = new Promise<void>((resolveSent) => {
    markWaitSent = resolveSent;
  });
  const relay = createServer((client) => {
    const upstream = connect(fx.socketPath);
    client.once('data', () => {
      // Let upstream deliver the request line to `listenBgRequests` before dropping the device.
      setTimeout(markWaitSent, 30);
    });
    client.pipe(upstream);
    upstream.pipe(client);
  });
  relay.listen(relayPath);
  await once(relay, 'listening');
  t.after(() => relay.close());

  const waitPromise = runBgCli(relayPath, sessionId, ['wait', 'long-job', '--timeout', '10']);
  await waitSent;
  dev.socket.terminate();
  await delay(50);

  dev = await fx.connectPeer({ deviceName: 'WorkerBox', deviceId: devId });
  dev.socket.send(
    JSON.stringify({
      type: 'bg.offer',
      services: [
        {
          ...runningSummary,
          state: 'exited',
          pid: null,
          endedAt: new Date().toISOString(),
          exitCode: 7,
        },
      ],
    }),
  );

  const waited = await waitPromise;
  assert.equal(waited.code, 7, waited.stderr);
  assert.match(waited.stdout, /Exited with code 7: "long-job"/);

  // 3. Waiting on an already-exited service returns immediately with its exit code.
  const immediate = await runBgCli(fx.socketPath, sessionId, ['wait', 'long-job']);
  assert.equal(immediate.code, 7);
  assert.match(immediate.stdout, /Exited with code 7/);

  // 4. Waiting on a stopped service returns exit code 0, and out-of-range exit codes map to 1.
  dev.socket.send(
    JSON.stringify({
      type: 'bg.offer',
      services: [
        {
          ...runningSummary,
          state: 'stopped',
          pid: null,
          endedAt: new Date().toISOString(),
          exitCode: null,
        },
        {
          ...runningSummary,
          name: 'big-code',
          state: 'exited',
          pid: null,
          endedAt: new Date().toISOString(),
          exitCode: 512,
        },
      ],
    }),
  );
  await dev.next('devices', (m) => m.devices.find((d) => d.id === devId)?.bg?.length === 2);
  const stoppedWait = await runBgCli(fx.socketPath, sessionId, ['wait', 'long-job']);
  assert.equal(stoppedWait.code, 0);
  assert.match(stoppedWait.stdout, /Stopped/);
  const outOfRangeWait = await runBgCli(fx.socketPath, sessionId, ['wait', 'big-code']);
  assert.equal(outOfRangeWait.code, 1);
  assert.match(outOfRangeWait.stdout, /Exited with code 512/);

  // 5. Offline computer errors clearly when session's computer left.
  dev.socket.send(JSON.stringify({ type: 'leave' }));
  dev.socket.close();
  await once(dev.socket, 'close');
  await delay(30);
  const offlineRes = await runBgCli(fx.socketPath, sessionId, ['stop', 'long-job']);
  assert.equal(offlineRes.code, 1);
  assert.match(offlineRes.stderr, /not online/);
});

test('window and browser connections can view bg.log and send bg.stop, desktop window can bg.restart (byUser), while browser cannot bg.restart, bg.rm, or spoof bg.offer', async (t) => {
  const fx = await serverFixture(t);
  const devId = randomUUID();
  const dev = await fx.connectPeer({ deviceName: 'OfficePC', deviceId: devId });
  const desk = await fx.connectPeer({
    deviceName: 'HomeMac',
    deviceId: randomUUID(),
    tunnel: false,
  });

  const svc: BgServiceSummary = {
    name: 'vite',
    command: 'npx vite',
    shell: 'pwsh',
    cwd: 'D:\\app',
    state: 'running',
    pid: 9001,
    startedAt: new Date().toISOString(),
    endedAt: null,
    exitCode: null,
  };
  dev.socket.send(JSON.stringify({ type: 'bg.offer', services: [svc] }));

  let lastRestartByUser: boolean | undefined;
  dev.socket.on('message', (raw) => {
    const msg = JSON.parse(raw.toString()) as ServerMessage;
    if (msg.type !== 'bg.request') return;
    if (msg.action === 'log') {
      dev.socket.send(
        JSON.stringify({
          type: 'bg.answer',
          requestId: msg.requestId,
          ok: true,
          log: 'Local: http://localhost:5173/\n',
          truncated: false,
          ...(msg.command ? { command: `npx vite -- --flag=${'长'.repeat(400)}` } : {}),
        }),
      );
    } else if (msg.action === 'stop') {
      const stopped: BgServiceSummary = {
        ...svc,
        state: 'stopped',
        pid: null,
        endedAt: new Date().toISOString(),
        exitCode: null,
      };
      dev.socket.send(JSON.stringify({ type: 'bg.offer', services: [stopped] }));
      dev.socket.send(
        JSON.stringify({
          type: 'bg.answer',
          requestId: msg.requestId,
          ok: true,
          service: stopped,
        }),
      );
    } else if (msg.action === 'restart') {
      lastRestartByUser = msg.byUser;
      const restarted: BgServiceSummary = {
        ...svc,
        state: 'running',
        pid: 9002,
        startedAt: new Date().toISOString(),
        endedAt: null,
        exitCode: null,
      };
      dev.socket.send(JSON.stringify({ type: 'bg.offer', services: [restarted] }));
      dev.socket.send(
        JSON.stringify({
          type: 'bg.answer',
          requestId: msg.requestId,
          ok: true,
          service: restarted,
        }),
      );
    }
  });

  const browser = await fx.connectBrowser();
  const browserDevices = await browser.next(
    'devices',
    (m) => m.devices.find((d) => d.id === devId)?.bg?.[0]?.name === 'vite',
  );
  assert.equal(browserDevices.devices.find((d) => d.id === devId)?.bg?.[0]?.state, 'running');

  // Browser can read `bg.log` (both with and without `command: true`).
  const logReqId = randomUUID();
  browser.socket.send(
    JSON.stringify({ type: 'bg.log', requestId: logReqId, deviceId: devId, name: 'vite' }),
  );
  const logData = await browser.next('bg.log', (m) => m.requestId === logReqId);
  const logResp = await browser.next('response', (m) => m.requestId === logReqId);
  assert.equal(logResp.ok, true);
  assert.equal(logData.content, 'Local: http://localhost:5173/\n');
  assert.equal(logData.command, undefined);

  const logCmdReqId = randomUUID();
  browser.socket.send(
    JSON.stringify({
      type: 'bg.log',
      requestId: logCmdReqId,
      deviceId: devId,
      name: 'vite',
      command: true,
    }),
  );
  const logCmdData = await browser.next('bg.log', (m) => m.requestId === logCmdReqId);
  const logCmdResp = await browser.next('response', (m) => m.requestId === logCmdReqId);
  assert.equal(logCmdResp.ok, true);
  assert.equal(logCmdData.command, `npx vite -- --flag=${'长'.repeat(400)}`);

  // Browser can stop a running service via `bg.stop`.
  const stopReqId = randomUUID();
  browser.socket.send(
    JSON.stringify({ type: 'bg.stop', requestId: stopReqId, deviceId: devId, name: 'vite' }),
  );
  const stopResp = await browser.next('response', (m) => m.requestId === stopReqId);
  assert.equal(stopResp.ok, true);

  // Desktop window can restart via `bg.restart`, and the server marks `byUser: true` on `bg.request`.
  const restartReqId = randomUUID();
  desk.socket.send(
    JSON.stringify({ type: 'bg.restart', requestId: restartReqId, deviceId: devId, name: 'vite' }),
  );
  const deskRestartResp = await desk.next('response', (m) => m.requestId === restartReqId);
  assert.equal(deskRestartResp.ok, true);
  assert.equal(lastRestartByUser, true);

  // Browser is forbidden from `bg.restart` and `bg.rm`.
  const browserRestartReqId = randomUUID();
  browser.socket.send(
    JSON.stringify({
      type: 'bg.restart',
      requestId: browserRestartReqId,
      deviceId: devId,
      name: 'vite',
    }),
  );
  const browserRestartResp = await browser.next(
    'response',
    (m) => m.requestId === browserRestartReqId,
  );
  assert.equal(browserRestartResp.ok, false);
  assert.equal(browserRestartResp.code, 'web_forbidden');

  const rmReqId = randomUUID();
  browser.socket.send(
    JSON.stringify({ type: 'bg.rm', requestId: rmReqId, deviceId: devId, name: 'vite' }),
  );
  const rmResp = await browser.next('response', (m) => m.requestId === rmReqId);
  assert.equal(rmResp.ok, false);
  assert.equal(rmResp.code, 'web_forbidden');

  // Browser attempting to send raw `bg.offer` execution frame is closed with 4003.
  const closedPromise = once(browser.socket, 'close');
  browser.socket.send(JSON.stringify({ type: 'bg.offer', services: [] }));
  const [closeCode] = await closedPromise;
  assert.equal(closeCode, 4003);
});

test('services held by two clients of one computer are all listed, and each is stopped where it runs', async (t) => {
  const fx = await serverFixture(t);
  const deviceId = randomUUID();
  // `ccdt online` started a service, then the desktop client of the same computer took the commands over.
  const online = await fx.connectPeer({ deviceName: 'WorkPC', deviceId });
  const service = (name: string): BgServiceSummary => ({
    name,
    command: `npm run ${name}`,
    shell: 'pwsh',
    cwd: 'D:\\app',
    state: 'running',
    pid: 7000,
    startedAt: new Date().toISOString(),
    endedAt: null,
    exitCode: null,
  });
  online.socket.send(JSON.stringify({ type: 'bg.offer', services: [service('api')] }));
  const desktop = await fx.connectPeer({ deviceName: 'WorkPC', deviceId });
  desktop.socket.send(JSON.stringify({ type: 'bg.offer', services: [service('web')] }));
  const listed = await desktop.next('devices', (m) =>
    m.devices.some((d) => d.id === deviceId && d.bg?.length === 2),
  );
  assert.deepEqual(
    listed.devices
      .find((d) => d.id === deviceId)
      ?.bg?.map((s) => s.name)
      .sort(),
    ['api', 'web'],
  );

  const asked: string[] = [];
  for (const [label, peer] of [
    ['online', online],
    ['desktop', desktop],
  ] as const)
    peer.socket.on('message', (raw) => {
      const msg = JSON.parse(raw.toString()) as ServerMessage;
      if (msg.type !== 'bg.request') return;
      asked.push(`${label}:${msg.action}:${msg.name}`);
      peer.socket.send(
        JSON.stringify({
          type: 'bg.answer',
          requestId: msg.requestId,
          ok: true,
          service: { ...service(msg.name), state: 'stopped', pid: null },
        }),
      );
    });
  const requestId = randomUUID();
  desktop.socket.send(JSON.stringify({ type: 'bg.stop', requestId, deviceId, name: 'api' }));
  assert.equal((await desktop.next('response', (m) => m.requestId === requestId)).ok, true);
  assert.deepEqual(asked, ['online:stop:api']);
});
