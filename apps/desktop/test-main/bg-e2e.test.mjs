import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { X509Certificate, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { realpathSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer as createTcpServer, connect as connectTcp } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';
import { PROTOCOL_VERSION } from '@cc-desk-tunnel/protocol';
import { bgSocket } from '../../server/src/bg-command.ts';
import { createProxyServer } from '../../server/src/server.ts';
import { defaultCertificate } from '../../server/test/fixtures/web-certificates.ts';
import { BgServiceManager, openProxyBridge } from '../electron/proxy-bridge.mjs';

const bgScriptPath = fileURLToPath(new URL('../../server/src/bg-command.ts', import.meta.url));
const fingerprint = new X509Certificate(defaultCertificate.cert).fingerprint256;

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

function runBg(socketPath, sessionId, args) {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [bgScriptPath, socketPath, sessionId, ...args],
      { windowsHide: true, timeout: 20_000 },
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

async function waitUntil(check, label, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await check();
    if (val) return val;
    await delay(40);
  }
  assert.fail(`Timed out waiting for ${label}`);
}

test(
  'end-to-end: session services run reaches client over proxy-bridge, survives ssh stream close and full carrier/control reconnect, streams logs to services log, and stops cleanly on services stop',
  { timeout: 45_000 },
  async (t) => {
    const serverDir = realpathSync.native(await mkdtemp(join(tmpdir(), 'cc-bg-e2e-srv-')));
    const clientDir = realpathSync.native(await mkdtemp(join(tmpdir(), 'cc-bg-e2e-cli-')));
    const projectDir = realpathSync.native(await mkdtemp(join(tmpdir(), 'cc-bg-e2e-proj-')));
    const token = 'bg-e2e-token-' + randomUUID();
    const deviceId = randomUUID();

    // Local TCP echo responder standing in for sshd on the client side of the HTTP/2 carrier.
    const echoSshd = createTcpServer((sock) => {
      sock.on('data', (chunk) => sock.write(chunk));
    });
    echoSshd.listen(0, '127.0.0.1');
    await once(echoSshd, 'listening');
    const sshPort = echoSshd.address().port;

    let doorPort = 0;
    const server = createProxyServer({
      token,
      dataDir: serverDir,
      tls: defaultCertificate,
      graceMs: 5000,
      claude: { cliPath: process.execPath },
      tunnel: {
        pairMs: 5000,
        probe: async (configPath) => {
          const { readFileSync } = await import('node:fs');
          const text = readFileSync(configPath, 'utf8');
          const match = /Port (\d+)/.exec(text);
          if (match) doorPort = Number(match[1]);
          // Exercise the HTTP/2 carrier stream right through the server's Tunnel loopback listener.
          await new Promise((res, rej) => {
            const probeSock = connectTcp(doorPort, '127.0.0.1');
            probeSock.once('error', rej);
            probeSock.once('data', () => {
              probeSock.end();
              res();
            });
            probeSock.write('probe\n');
          });
        },
      },
    });
    const httpsUrl = await server.listen(0);
    const wssUrl = httpsUrl.replace('https:', 'wss:') + '/ws';

    const bgManager = new BgServiceManager({
      baseDir: clientDir,
      serviceUrl: wssUrl,
      graceMs: 500,
      skipLoginEnv: true,
    });

    let activeBridge = null;
    let activeLocalWs = null;

    async function connectClientBridge() {
      const bridge = await openProxyBridge(
        { url: wssUrl, fingerprint, tunnel: true },
        {
          bg: { manager: bgManager },
          startSsh: async (connectionId) => ({
            port: sshPort,
            credentials: {
              type: 'tunnel.credentials',
              connectionId,
              username: 'e2euser',
              privateKey: 'unused-key',
              hostPublicKey: 'ssh-ed25519 AAAAE2ETEST',
              shells: process.platform === 'win32' ? ['pwsh'] : ['bash'],
            },
            close: async () => {},
          }),
        },
      );
      const local = new WebSocket(bridge.url);
      const messages = [];
      local.on('message', (raw) => messages.push(JSON.parse(raw.toString('utf8'))));
      await once(local, 'open');
      local.send(
        JSON.stringify({
          type: 'auth',
          protocolVersion: PROTOCOL_VERSION,
          token,
          deviceName: 'E2E-Computer',
        }),
      );
      local.send(JSON.stringify({ type: 'device', id: deviceId }));
      await waitUntil(
        () => messages.find((m) => m.type === 'ready'),
        'bridge ready after tunnel probe',
      );
      activeBridge = bridge;
      activeLocalWs = local;
      return { bridge, local, messages };
    }

    t.after(
      async () => {
        activeLocalWs?.terminate();
        await activeBridge?.close();
        await bgManager.close(500);
        await new Promise((res) => echoSshd.close(res));
        await server.close();
        await rm(serverDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
        await rm(clientDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
        await rm(projectDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      },
      { timeout: 20_000 },
    );

    const first = await connectClientBridge();

    // Create a session on E2E-Computer.
    const createReqId = randomUUID();
    first.local.send(
      JSON.stringify({
        type: 'session.create',
        requestId: createReqId,
        title: 'E2E 后台服务链路',
        projectPath: projectDir,
      }),
    );
    const createdResp = await waitUntil(
      () => first.messages.find((m) => m.type === 'response' && m.requestId === createReqId),
      'session.create response',
    );
    assert.equal(createdResp.ok, true);
    const sessionId = createdResp.sessionId;
    const sockPath = bgSocket(serverDir);

    // 1. Start a long-lived background service from the session's `services run`.
    const jsCode = `
      let tick = 0;
      const emit = () => process.stdout.write('tick-' + (++tick) + ' cwd=' + process.cwd() + '\\n');
      emit();
      setInterval(emit, 120);
    `;
    const b64 = Buffer.from(jsCode, 'utf8').toString('base64');
    const cmdLine =
      process.platform === 'win32'
        ? `& '${process.execPath.replaceAll("'", "''")}' -e "eval(Buffer.from('${b64}','base64').toString('utf8'))"`
        : `'${process.execPath.replaceAll("'", "'\\''")}' -e 'eval(Buffer.from("${b64}","base64").toString("utf8"))'`;

    const started = await runBg(sockPath, sessionId, ['run', 'dev-watch', '--', cmdLine]);
    assert.equal(started.code, 0, started.stderr);
    assert.match(started.stdout, /Started "dev-watch"/);

    const servicePid = bgManager.getOffer().find((s) => s.name === 'dev-watch')?.pid;
    assert.ok(servicePid > 0);
    assert.equal(pidAlive(servicePid), true);

    // 2. Open and close a carrier stream (simulating an `ssh` command finishing): service must stay alive!
    await new Promise((res, rej) => {
      const s = connectTcp(doorPort, '127.0.0.1');
      s.once('error', rej);
      s.once('data', () => {
        s.end();
        res();
      });
      s.write('ssh-session-over\n');
    });
    await delay(100);
    assert.equal(pidAlive(servicePid), true);

    // 3. Tear down the entire client bridge + carrier connection, keep running offline, then reconnect!
    first.local.terminate();
    await first.bridge.close(true);
    activeBridge = null;
    activeLocalWs = null;
    await delay(250);
    assert.equal(pidAlive(servicePid), true, 'service must survive carrier and control disconnect');

    const second = await connectClientBridge();
    // Wait until server's `devices` snapshot reflects the re-offered running service.
    await waitUntil(
      () =>
        second.messages
          .findLast((m) => m.type === 'devices')
          ?.devices?.find((d) => d.id === deviceId)?.bg?.[0]?.name === 'dev-watch',
      'reconnected devices[].bg snapshot',
    );

    // 4. `services log` reads output written before and during the disconnect!
    const logOut = await waitUntil(async () => {
      const res = await runBg(sockPath, sessionId, ['log', 'dev-watch', '--tail', '20']);
      return res.code === 0 && res.stdout.includes('tick-2') ? res : null;
    }, 'services log ticks');
    assert.match(logOut.stdout, /tick-1/);
    assert.ok(logOut.stdout.includes(projectDir));

    // 5. Start `services wait` concurrently, then run `services stop` and verify both complete and OS process is gone!
    const waiting = runBg(sockPath, sessionId, ['wait', 'dev-watch', '--timeout', '10']);
    await delay(80);
    const stopped = await runBg(sockPath, sessionId, ['stop', 'dev-watch']);
    assert.equal(stopped.code, 0, stopped.stderr);
    assert.match(stopped.stdout, /Stopped "dev-watch"/);

    const waited = await waiting;
    assert.equal(waited.code, 0, waited.stderr);
    assert.match(waited.stdout, /Stopped.*dev-watch/);
    await waitUntil(() => !pidAlive(servicePid), 'service process terminated after services stop');
  },
);
