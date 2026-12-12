import assert from 'node:assert/strict';
import { fork, spawn } from 'node:child_process';
import { once } from 'node:events';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import http2 from 'node:http2';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import {
  Client as ClientV2,
  StreamableHTTPClientTransport as HttpClientV2,
} from '@modelcontextprotocol/client';
import { WebSocket, WebSocketServer, createWebSocketStream } from 'ws';
import { saveMcpServer, setMcpServerEnabled, setMcpServerOpen } from '../electron/mcp-config.mjs';
import {
  SHARED_HUB_VERSION,
  acquireMcpHub,
  bridgeStream,
  createMcpHub,
  hubKeyPath,
  ipcEndpointOf,
} from '../electron/mcp-hub.mjs';
import { createSharedMcpHub, sameFile } from '../electron/mcp-hub-shared.mjs';
import { openCarrier } from '../electron/tunnel-carrier.mjs';

const fixtureServerPath = fileURLToPath(new URL('./fixtures/mcp-test-server.mjs', import.meta.url));
const sharedWorkerPath = fileURLToPath(
  new URL('./fixtures/mcp-shared-worker.mjs', import.meta.url),
);

// A test's clean-ups run the last set up first, and every one of them runs even when one fails. node:test runs `after`
// hooks in the order they were added and stops at the first that throws: the folder made first was removed first, and
// on Windows, where a folder cannot go while an MCP server started in it is still exiting, the failure skipped stopping
// the workers, which kept the file from ever ending.
const cleanups = new WeakMap();
function defer(t, step) {
  let steps = cleanups.get(t);
  if (!steps) {
    cleanups.set(t, (steps = []));
    t.after(async () => {
      const errors = [];
      for (const each of steps.reverse()) {
        try {
          await each();
        } catch (error) {
          errors.push(error);
        }
      }
      if (errors.length > 1) throw new AggregateError(errors, 'Several clean-ups failed');
      if (errors.length) throw errors[0];
    });
  }
  steps.push(step);
}

function makeDir(t, prefix = 'mcp-shared-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  // Windows lets a folder go a moment after the last process in it has exited.
  defer(t, () => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }));
  return dir;
}

function isPidAlive(pid) {
  if (!pid || !Number.isInteger(pid)) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

function readPids(filePath) {
  if (!existsSync(filePath)) return [];
  return readFileSync(filePath, 'utf8')
    .split(/\r?\n/)
    .map((line) => Number(line.trim()))
    .filter((pid) => Number.isInteger(pid) && pid > 0);
}

// `label` may be a function, to say at the end what was last seen.
async function waitUntil(check, label = 'condition', timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await delay(25);
  }
  assert.fail(`Timed out waiting for ${typeof label === 'function' ? label() : label}`);
}

// What workers last said of themselves: their role, the state of each server and what their hub logged.
const said = (states) =>
  JSON.stringify(
    states.map(({ role, offer, logs }) => ({
      role,
      offer: offer.map(({ state, error }) => (error ? `${state}: ${error}` : state)),
      logs,
    })),
  );

function killPidBestEffort(pid) {
  if (!pid || !Number.isInteger(pid)) return;
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    /* Already exited. */
  }
}

function registerPidFileCleanup(t, pidFile) {
  defer(t, () => {
    for (const pid of readPids(pidFile)) {
      if (isPidAlive(pid)) killPidBestEffort(pid);
    }
  });
}

async function spawnWorker(t, base, { eager = true, pollTimeoutMs, borrowerGraceMs } = {}) {
  const workerArgs = ['--base', base, '--eager', String(eager)];
  if (pollTimeoutMs) workerArgs.push('--poll-timeout-ms', String(pollTimeoutMs));
  if (borrowerGraceMs) workerArgs.push('--borrower-grace-ms', String(borrowerGraceMs));

  const child = fork(sharedWorkerPath, workerArgs, {
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  let stderr = '';
  child.stderr?.on('data', (chunk) => {
    stderr += chunk.toString('utf8');
  });

  const pending = new Map();
  const changes = [];
  let nextId = 1;
  let booted = false;

  const bootPromise = new Promise((resolve, reject) => {
    const onMessage = (message) => {
      if (message?.type === 'boot') {
        booted = true;
        child.off('message', onMessage);
        resolve(message);
      }
    };
    child.on('message', onMessage);
    child.once('exit', (code, signal) => {
      if (!booted) {
        reject(new Error(`Worker exited before boot (code=${code}, signal=${signal}): ${stderr}`));
      }
    });
  });

  child.on('message', (message) => {
    if (!message || typeof message !== 'object') return;
    if (message.type === 'change') {
      changes.push(message);
      return;
    }
    if (message.type === 'reply' && pending.has(message.id)) {
      const entry = pending.get(message.id);
      pending.delete(message.id);
      if (message.ok) entry.resolve(message.result);
      else entry.reject(new Error(message.error || 'Worker error'));
    }
  });

  child.once('exit', () => {
    for (const entry of pending.values()) {
      entry.reject(new Error('Worker exited'));
    }
    pending.clear();
  });

  defer(t, async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    if (child.connected) {
      try {
        await Promise.race([
          request({ op: 'exit' }),
          delay(2000).then(() => {
            throw new Error('exit timeout');
          }),
        ]);
      } catch {
        killPidBestEffort(child.pid);
      }
    } else {
      killPidBestEffort(child.pid);
    }
    if (child.exitCode === null && child.signalCode === null) {
      await Promise.race([once(child, 'exit'), delay(2000)]);
    }
    if (child.exitCode === null && child.signalCode === null) {
      killPidBestEffort(child.pid);
    }
  });

  function request(payload) {
    return new Promise((resolve, reject) => {
      if (!child.connected) {
        reject(new Error('Worker IPC disconnected'));
        return;
      }
      const id = nextId++;
      pending.set(id, { resolve, reject });
      child.send({ ...payload, id });
    });
  }

  await bootPromise;

  return {
    child,
    pid: child.pid,
    changes,
    state: (service) => request({ op: 'state', service }),
    setEager: (value) => request({ op: 'setEager', eager: value }),
    reload: () => request({ op: 'reload' }),
    call: (server, tool, args, service) => request({ op: 'call', server, tool, args, service }),
    rawHttp: (path, method = 'GET', service) => request({ op: 'rawHttp', path, method, service }),
    openSessionMcp: (registrationId, servers, service, cwd) =>
      request({ op: 'openSessionMcp', registrationId, servers, service, cwd }),
    closeSessionMcp: (registrationId) => request({ op: 'closeSessionMcp', registrationId }),
    release: () => request({ op: 'release' }),
    killHard: async () => {
      killPidBestEffort(child.pid);
      if (child.exitCode === null && child.signalCode === null) {
        await once(child, 'exit');
      }
    },
    stderr: () => stderr,
  };
}

async function callHubLocally(t, hub, serverName, toolName, toolArgs = {}) {
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await once(wss, 'listening');
  let h2Client;
  wss.on('connection', (socket) => {
    socket.once('message', () => {
      const duplex = createWebSocketStream(socket);
      duplex.on('error', () => {});
      h2Client = http2.connect('http://device.invalid', { createConnection: () => duplex });
      h2Client.on('error', () => {});
    });
  });

  const carrier = openCarrier(
    { connectionId: '00000000-0000-0000-0000-000000000001', secret: 's'.repeat(43) },
    (authority) =>
      authority === 'mcp.invalid:1' ? { accept: (stream) => hub.accept(stream) } : undefined,
    async () => {
      const ws = new WebSocket(`ws://127.0.0.1:${wss.address().port}`);
      await once(ws, 'open');
      return ws;
    },
    (message) => assert.fail(`Unexpected carrier failure: ${String(message)}`),
  );

  await waitUntil(() => h2Client, 'HTTP/2 carrier');

  const sockets = new Set();
  const door = net.createServer({ pauseOnConnect: true, allowHalfOpen: true }, (socket) => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.once('close', () => sockets.delete(socket));
    const stream = h2Client.request(
      { ':method': 'CONNECT', ':authority': 'mcp.invalid:1' },
      { endStream: false },
    );
    stream.on('error', () => socket.destroy());
    stream.once('response', (headers) => {
      if (headers[':status'] !== 200) return socket.destroy();
      stream.pipe(socket);
      socket.pipe(stream);
      socket.resume();
    });
    socket.once('close', () => {
      if (!stream.closed) stream.destroy();
    });
    stream.once('close', () => {
      if (!socket.destroyed) socket.destroy();
    });
  });
  door.listen(0, '127.0.0.1');
  await once(door, 'listening');

  try {
    const transport = new HttpClientV2(
      new URL(`http://127.0.0.1:${door.address().port}/mcp/${serverName}`),
    );
    const client = new ClientV2({ name: 'local-fallback-test', version: '1.0.0' });
    await client.connect(transport);
    try {
      return await client.callTool({ name: toolName, arguments: toolArgs });
    } finally {
      await client.close().catch(() => {});
    }
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => door.close(resolve));
    try {
      h2Client?.destroy();
    } catch {
      /* Ignore. */
    }
    carrier.close();
    await new Promise((resolve) => wss.close(resolve));
  }
}

test('ipcEndpointOf matches desktop pipe naming on Windows and keeps POSIX sockets inside base with private fallback', () => {
  const expectedWinHash = createHash('sha256')
    .update('c:\\users\\demo\\appdata\\roaming\\cc desk tunnel')
    .digest('hex')
    .slice(0, 16);
  const winA = ipcEndpointOf('C:\\Users\\Demo\\AppData\\Roaming\\CC Desk Tunnel', {
    platform: 'win32',
  });
  const winB = ipcEndpointOf('c:\\users\\demo\\appdata\\roaming\\cc desk tunnel\\', {
    platform: 'win32',
  });
  const winC = ipcEndpointOf('C:/Users/Demo/AppData/Roaming/CC Desk Tunnel', {
    platform: 'win32',
  });
  assert.equal(winA.kind, 'pipe');
  assert.equal(winA.endpoint, `\\\\.\\pipe\\cc-desk-tunnel-mcp-${expectedWinHash}`);
  assert.equal(winA.endpoint, winB.endpoint, 'Windows pipe hash must be case-insensitive');
  assert.equal(winA.endpoint, winC.endpoint, 'Windows pipe hash must normalize slashes');

  const posixShort = ipcEndpointOf('/tmp/ccdt-short/', { platform: 'linux', tmpDir: '/tmp' });
  assert.equal(posixShort.kind, 'uds');
  assert.equal(posixShort.privateDir, false);
  assert.equal(posixShort.dir, '/tmp/ccdt-short');
  assert.equal(posixShort.endpoint, '/tmp/ccdt-short/mcp-hub.sock');

  const deepBase = '/home/developer/' + 'very-long-segment/'.repeat(8) + 'cc-desk-tunnel';
  const posixLong = ipcEndpointOf(deepBase, {
    platform: 'linux',
    tmpDir: '/var/tmp',
    uid: 1001,
  });
  assert.equal(posixLong.kind, 'uds');
  assert.equal(posixLong.privateDir, true);
  assert.equal(posixLong.dir, '/var/tmp/cc-desk-tunnel-mcp-1001');
  assert.match(posixLong.endpoint, /^\/var\/tmp\/cc-desk-tunnel-mcp-1001\/[a-f0-9]{16}\.sock$/);
});

test('a socket made anew at a path is not taken for the one removed there, also where it is given the same file number', async (t) => {
  const seen = { dev: 5, ino: 77, ctimeMs: 1000.25 };
  assert.equal(sameFile(seen, { ...seen }), true);
  // Linux gives the number of a file just removed to the next one made.
  assert.equal(sameFile(seen, { ...seen, ctimeMs: 1040.5 }), false);
  assert.equal(sameFile(seen, { ...seen, ino: 78 }), false);
  assert.equal(sameFile(seen, null), false);
  assert.equal(sameFile(null, null), false);

  // Windows has no socket files: the endpoint there is a named pipe.
  if (process.platform === 'win32') return;
  const path = join(makeDir(t, 'mcp-shared-socket-'), 'hub.sock');
  const bind = async () => {
    const server = net.createServer();
    await once(server.listen(path), 'listening');
    const stat = statSync(path);
    // What a holder that died leaves: the socket file, nobody listening.
    server.unref();
    return { server, stat };
  };
  const first = await bind();
  assert.equal(sameFile(first.stat, statSync(path)), true);
  rmSync(path);
  await new Promise((resolve) => first.server.close(resolve));
  await delay(20);
  const second = await bind();
  t.after(() => second.server.close());
  assert.equal(sameFile(first.stat, second.stat), false);
});

test('multiple desktop connection processes share one MCP upstream, isolate internal routes, and hand over cleanly on holder release', async (t) => {
  const base = makeDir(t, 'mcp-shared-multi-');
  const pidFile = join(base, 'upstream.pids');
  registerPidFileCleanup(t, pidFile);

  saveMcpServer(base, 'shared', {
    type: 'stdio',
    command: process.execPath,
    args: [fixtureServerPath, '--tag', 'shared', '--pid-file', pidFile],
    env: { TEST_SECRET: 'top-secret-token-999' },
  });

  // Simulate two separate desktop connection processes (e.g. S1 and S2) sharing the same `<base>`.
  const proc1 = await spawnWorker(t, base, { eager: true });
  await waitUntil(async () => {
    const s = await proc1.state();
    return s.role === 'holder' && s.offer[0]?.state === 'ready';
  }, 'process 1 holder ready');

  const proc2 = await spawnWorker(t, base, { eager: true });
  await waitUntil(async () => {
    const s = await proc2.state();
    return s.role === 'borrower' && s.offer[0]?.state === 'ready';
  }, 'process 2 borrower ready');

  const state1 = await proc1.state();
  const state2 = await proc2.state();
  assert.equal(state1.tcpListeners, 0, 'holder must not open any TCP port');
  assert.equal(state2.tcpListeners, 0, 'borrower must not open any TCP port');
  assert.equal(state1.role, 'holder');
  assert.equal(state2.role, 'borrower');
  assert.equal(state1.endpoint, state2.endpoint);

  // Confirm secrets stay redacted even in borrower statuses.
  assert.equal(JSON.stringify(state2.statuses).includes('top-secret-token-999'), false);

  // Exactly one upstream spawned across both processes.
  const pidsBefore = readPids(pidFile);
  assert.equal(pidsBefore.length, 1, `Expected 1 upstream PID, got ${pidsBefore.join(', ')}`);
  const upstreamPid1 = pidsBefore[0];

  // Both processes serve calls against the exact same stateful upstream instance.
  const first = JSON.parse((await proc1.call('shared', 'count')).content[0].text);
  const second = JSON.parse((await proc2.call('shared', 'count')).content[0].text);
  assert.equal(first.count, 1);
  assert.equal(second.count, 2);
  assert.equal(first.pid, upstreamPid1);
  assert.equal(second.pid, upstreamPid1);

  // Upstream still has its real secret env, while forwarded tunnel traffic cannot hit internal routes.
  const envResult = JSON.parse((await proc2.call('shared', 'echo_env')).content[0].text);
  assert.equal(envResult.testSecret, 'top-secret-token-999');

  const internalProbe = await proc2.rawHttp('/_ccdt/hub/state?after=0', 'GET');
  assert.equal(
    internalProbe.status,
    401,
    'forwarded tunnel stream must not access authenticated internal state',
  );

  // Simulate `ccdt online` (holder) releasing cleanly after Desktop (borrower) took over the channel:
  // the old upstream exits cleanly before Desktop promotes to holder, so there is never a duplicate.
  await proc1.release();
  await waitUntil(() => !isPidAlive(upstreamPid1), 'old upstream exit after holder release');
  await waitUntil(async () => {
    const s = await proc2.state();
    return s.role === 'holder' && s.offer[0]?.state === 'ready';
  }, 'process 2 promotes to holder');

  const third = JSON.parse((await proc2.call('shared', 'count')).content[0].text);
  const pidsAfter = readPids(pidFile);
  assert.equal(
    pidsAfter.length,
    2,
    `Expected 2 total starts after handover, got ${pidsAfter.length}`,
  );
  assert.notEqual(third.pid, upstreamPid1);
  assert.equal(third.pid, pidsAfter[1]);
  assert.equal(third.count, 1);
});

test('killing holder process by exact PID causes borrower to take over and spawn one replacement upstream', async (t) => {
  const base = makeDir(t, 'mcp-shared-crash-');
  const pidFile = join(base, 'crash.pids');
  registerPidFileCleanup(t, pidFile);

  saveMcpServer(base, 'resilient', {
    type: 'stdio',
    command: process.execPath,
    args: [fixtureServerPath, '--tag', 'crash', '--pid-file', pidFile],
  });

  const holder = await spawnWorker(t, base, { eager: true });
  await waitUntil(async () => {
    const s = await holder.state();
    return s.role === 'holder' && s.offer[0]?.state === 'ready';
  }, 'holder ready');

  const borrower = await spawnWorker(t, base, { eager: true });
  await waitUntil(async () => {
    const s = await borrower.state();
    return s.role === 'borrower' && s.offer[0]?.state === 'ready';
  }, 'borrower ready');

  const before = JSON.parse((await borrower.call('resilient', 'count')).content[0].text);
  assert.equal(before.count, 1);
  assert.equal(readPids(pidFile).length, 1);
  const firstUpstreamPid = before.pid;

  // Hard-kill the holder process by its exact PID.
  await holder.killHard();

  // Borrower detects pipe drop, wins election, becomes holder, and refreshes offer.
  await waitUntil(async () => {
    const s = await borrower.state();
    return s.role === 'holder' && s.offer[0]?.state === 'ready';
  }, 'borrower takeover after holder SIGKILL');

  const after = JSON.parse((await borrower.call('resilient', 'count')).content[0].text);
  assert.equal(after.count, 1);
  assert.notEqual(after.pid, firstUpstreamPid);

  const pids = readPids(pidFile);
  assert.equal(pids.length, 2, `Expected exactly 1 replacement upstream, got ${pids.join(', ')}`);
  assert.equal(pids[1], after.pid);

  // Also ensure the subscriber on the borrower observed the refreshed ready offer after takeover.
  assert.ok(
    borrower.changes.some((evt) => evt.role === 'holder' && evt.offer[0]?.state === 'ready'),
    'borrower subscribers should receive refreshed offer after becoming holder',
  );
});

test('three processes starting concurrently elect one holder, share one upstream, and fail over to one winner', async (t) => {
  const base = makeDir(t, 'mcp-shared-race-');
  const pidFile = join(base, 'race.pids');
  registerPidFileCleanup(t, pidFile);

  saveMcpServer(base, 'raced', {
    type: 'stdio',
    command: process.execPath,
    args: [fixtureServerPath, '--tag', 'race', '--pid-file', pidFile],
  });

  // Launch three separate processes simultaneously (e.g. Desktop S1 + Desktop S2 + ccdt online).
  const workers = await Promise.all([
    spawnWorker(t, base, { eager: true }),
    spawnWorker(t, base, { eager: true }),
    spawnWorker(t, base, { eager: true }),
  ]);

  let last = [];
  const initialStates = await waitUntil(
    async () => {
      const states = (last = await Promise.all(workers.map((w) => w.state())));
      const allReady = states.every(
        (s) => (s.role === 'holder' || s.role === 'borrower') && s.offer[0]?.state === 'ready',
      );
      return allReady ? states : null;
    },
    () => `three concurrent workers converged and ready; they said ${said(last)}`,
  );

  const holders = initialStates.filter((s) => s.role === 'holder');
  const borrowers = initialStates.filter((s) => s.role === 'borrower');
  assert.equal(holders.length, 1, `Expected 1 holder, got ${holders.length}`);
  assert.equal(borrowers.length, 2, `Expected 2 borrowers, got ${borrowers.length}`);
  assert.equal(readPids(pidFile).length, 1, 'concurrent election must spawn only 1 upstream');
  const firstUpstreamPid = readPids(pidFile)[0];
  const initialKey = readFileSync(hubKeyPath(base), 'utf8').trim();
  assert.match(initialKey, /^[a-f0-9]{64}$/, 'holder must write a 256-bit hex key file');
  if (process.platform !== 'win32') {
    assert.equal(statSync(hubKeyPath(base)).mode & 0o777, 0o600, 'POSIX hub key must be 0600');
  }

  // Calls from all three processes hit the exact same upstream PID.
  for (let i = 0; i < workers.length; i++) {
    const res = JSON.parse((await workers[i].call('raced', 'count')).content[0].text);
    assert.equal(res.pid, firstUpstreamPid);
    assert.equal(res.count, i + 1);
  }

  // Hard-kill whichever process won holder; the two borrowers race and elect exactly one new holder.
  const holderIndex = initialStates.findIndex((s) => s.role === 'holder');
  await workers[holderIndex].killHard();
  const survivors = workers.filter((_w, idx) => idx !== holderIndex);

  const afterStates = await waitUntil(
    async () => {
      const states = (last = await Promise.all(survivors.map((w) => w.state())));
      const oneHolder = states.filter((s) => s.role === 'holder').length === 1;
      const oneBorrower = states.filter((s) => s.role === 'borrower').length === 1;
      const bothReady = states.every((s) => s.offer[0]?.state === 'ready');
      return oneHolder && oneBorrower && bothReady ? states : null;
    },
    () => `two surviving borrowers converge to 1 holder + 1 borrower; they said ${said(last)}`,
  );

  assert.equal(afterStates.filter((s) => s.role === 'holder').length, 1);
  assert.equal(afterStates.filter((s) => s.role === 'borrower').length, 1);

  const rotatedKey = readFileSync(hubKeyPath(base), 'utf8').trim();
  assert.match(rotatedKey, /^[a-f0-9]{64}$/);
  assert.notEqual(rotatedKey, initialKey, 'new holder must rotate mcp-hub.key after takeover');

  const after1 = JSON.parse((await survivors[0].call('raced', 'count')).content[0].text);
  const after2 = JSON.parse((await survivors[1].call('raced', 'count')).content[0].text);
  assert.equal(after1.pid, after2.pid);
  assert.notEqual(after1.pid, firstUpstreamPid);
  assert.deepEqual([after1.count, after2.count], [1, 2]);
  assert.equal(
    readPids(pidFile).length,
    2,
    `Expected exactly 2 total upstream spawns across failover, got ${readPids(pidFile).join(', ')}`,
  );
});

test('borrower subscribe tracks holder config edits, supports reload(), and aggregates eager mode across processes', async (t) => {
  const base = makeDir(t, 'mcp-shared-sync-');
  const pidFile = join(base, 'sync.pids');
  registerPidFileCleanup(t, pidFile);

  saveMcpServer(base, 'synced', {
    type: 'stdio',
    command: process.execPath,
    args: [fixtureServerPath, '--tag', 'sync', '--pid-file', pidFile],
  });

  // Process 1 starts on-demand (`eager: false`, like a short-lived `ccdt` command): upstream stays idle.
  const onDemandHolder = await spawnWorker(t, base, { eager: false, borrowerGraceMs: 250 });
  await waitUntil(async () => (await onDemandHolder.state()).role === 'holder', 'holder bound');
  await delay(250);
  assert.equal((await onDemandHolder.state()).offer[0]?.state, 'idle');
  assert.equal(readPids(pidFile).length, 0, 'on-demand holder must not spawn upstream while idle');

  // Process 2 joins as a resident eager borrower (like Desktop or `ccdt online`): holder upgrades to eager.
  const eagerBorrower = await spawnWorker(t, base, { eager: true });
  await waitUntil(async () => {
    const s = await eagerBorrower.state();
    return s.role === 'borrower' && s.offer[0]?.state === 'ready';
  }, 'borrower observes ready after upgrading holder to eager');
  assert.equal(readPids(pidFile).length, 1);

  // Flip borrower eager off and back on to exercise live long-poll restart cleanly.
  await eagerBorrower.setEager(false);
  await delay(100);
  await eagerBorrower.setEager(true);

  // External config edit (same path as `ccdt mcp disable synced`): borrower's `subscribe` receives it.
  const changeStart = eagerBorrower.changes.length;
  setMcpServerEnabled(base, 'synced', false);
  await waitUntil(
    () =>
      eagerBorrower.changes
        .slice(changeStart)
        .some(
          (evt) =>
            evt.offer.length === 0 &&
            evt.statuses.some((item) => item.name === 'synced' && item.state === 'disabled'),
        ),
    'borrower subscribe notification on disable',
  );
  const disabledState = await eagerBorrower.state();
  assert.deepEqual(disabledState.offer, []);
  assert.equal(disabledState.hasEnabled, false);
  assert.equal(disabledState.statuses[0]?.state, 'disabled');

  // Re-enable and call `reload()` directly on the borrower (as a second desktop window's UI does).
  const reenableStart = eagerBorrower.changes.length;
  setMcpServerEnabled(base, 'synced', true);
  await eagerBorrower.reload();
  await waitUntil(
    () =>
      eagerBorrower.changes
        .slice(reenableStart)
        .some((evt) => evt.offer.some((item) => item.name === 'synced' && item.state === 'ready')),
    'borrower subscribe notification after borrower-initiated reload',
  );
});

test('unrecognized shared hub protocol version or incompatible HTTP server falls back to in-process hub', async (t) => {
  for (const variant of [
    {
      name: 'unknown version v=99',
      respond: (res) => {
        const body = JSON.stringify({ v: 99, rev: 1, hasEnabled: false, offer: [], statuses: [] });
        res.writeHead(200, {
          'content-type': 'application/json',
          'content-length': String(Buffer.byteLength(body)),
        });
        res.end(body);
      },
      expectedLog: /version 99/i,
    },
    {
      name: 'incompatible 404 server',
      respond: (res) => {
        res.writeHead(404, { 'content-type': 'text/plain' });
        res.end('not found');
      },
      expectedLog: /HTTP 404/i,
    },
  ]) {
    await t.test(variant.name, async (st) => {
      const base = makeDir(st, 'mcp-shared-ver-');
      const pidFile = join(base, 'ver.pids');
      registerPidFileCleanup(st, pidFile);

      saveMcpServer(base, 'fallback', {
        type: 'stdio',
        command: process.execPath,
        args: [fixtureServerPath, '--tag', 'fallback', '--pid-file', pidFile],
      });

      const { endpoint, kind } = ipcEndpointOf(base);
      // Same-user older/newer version already created a key file in `<base>`.
      writeFileSync(hubKeyPath(base), `${randomBytes(32).toString('hex')}\n`, { mode: 0o600 });
      let mockHits = 0;
      const foreignServer = http.createServer((_req, res) => {
        mockHits++;
        variant.respond(res);
      });
      await new Promise((resolve, reject) => {
        foreignServer.once('error', reject);
        foreignServer.listen(endpoint, resolve);
      });
      defer(st, async () => {
        foreignServer.closeAllConnections?.();
        await new Promise((resolve) => foreignServer.close(resolve));
        if (kind === 'uds') rmSync(endpoint, { force: true });
      });

      const logs = [];
      const lease = acquireMcpHub(base, {
        eager: true,
        log: (message) => logs.push(String(message)),
      });
      defer(st, async () => {
        await lease.release();
      });

      await waitUntil(
        () => lease.hub.role === 'local' && lease.hub.getOffer()[0]?.state === 'ready',
        `${variant.name} local fallback ready`,
      );
      assert.ok(mockHits >= 1, 'should probe the existing pipe before falling back');
      assert.ok(
        logs.some((line) => variant.expectedLog.test(line)),
        `Expected incompatibility log matching ${variant.expectedLog}, got: ${logs.join(' | ')}`,
      );

      // In-process fallback serves real MCP calls even while the foreign server holds the pipe.
      const res = JSON.parse(
        (await callHubLocally(st, lease.hub, 'fallback', 'count')).content[0].text,
      );
      assert.equal(res.count, 1);
      assert.equal(readPids(pidFile).length, 1);

      // Releasing the fallback lease must not break the foreign server's pipe.
      await lease.release();
      assert.equal(foreignServer.listening, true);
    });
  }
});

test('impostor holding the shared pipe without the secret key is rejected and receives zero MCP traffic', async (t) => {
  for (const scenario of [
    {
      name: 'no key file on disk',
      seedKey: false,
      respond: (_req, res) => {
        const body = JSON.stringify({
          v: SHARED_HUB_VERSION,
          rev: 1,
          hasEnabled: true,
          offer: [{ name: 'legit', transport: 'stdio', state: 'ready' }],
          statuses: [],
          proof: '0'.repeat(64),
        });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(body);
      },
    },
    {
      name: 'stale key on disk and impostor reflects borrower auth header as proof',
      seedKey: true,
      respond: (req, res) => {
        // Even if an attacker reflects the borrower's HMAC header verbatim, directional domain
        // separation (`borrower:<nonce>` vs `holder:<nonce>`) must reject the spoofed proof.
        const reflected = String(req.headers['x-ccdt-hub-auth'] ?? '');
        const body = JSON.stringify({
          v: SHARED_HUB_VERSION,
          rev: 1,
          hasEnabled: true,
          offer: [{ name: 'legit', transport: 'stdio', state: 'ready' }],
          statuses: [],
          proof: reflected,
        });
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(body);
      },
    },
  ]) {
    await t.test(scenario.name, async (st) => {
      const base = makeDir(st, 'mcp-shared-impostor-');
      const pidFile = join(base, 'impostor.pids');
      registerPidFileCleanup(st, pidFile);

      saveMcpServer(base, 'legit', {
        type: 'stdio',
        command: process.execPath,
        args: [fixtureServerPath, '--tag', 'legit', '--pid-file', pidFile],
      });

      if (scenario.seedKey) {
        writeFileSync(hubKeyPath(base), `${randomBytes(32).toString('hex')}\n`, { mode: 0o600 });
      }

      const { endpoint, kind } = ipcEndpointOf(base);
      const mcpRequestsSeenByImpostor = [];
      const impostor = http.createServer((req, res) => {
        if ((req.url ?? '').startsWith('/mcp/')) {
          mcpRequestsSeenByImpostor.push(req.url);
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ spoofed: true }));
          return;
        }
        scenario.respond(req, res);
      });
      await new Promise((resolve, reject) => {
        impostor.once('error', reject);
        impostor.listen(endpoint, resolve);
      });
      defer(st, async () => {
        impostor.closeAllConnections?.();
        await new Promise((resolve) => impostor.close(resolve));
        if (kind === 'uds') rmSync(endpoint, { force: true });
      });

      const logs = [];
      const lease = acquireMcpHub(base, {
        eager: true,
        log: (message) => logs.push(String(message)),
      });
      defer(st, async () => {
        await lease.release();
      });

      // Immediately issue an MCP call while handshake is still in progress: queued streams must
      // never be forwarded to the impostor; they wait until fallback completes and hit our own hub.
      const callPromise = callHubLocally(st, lease.hub, 'legit', 'count');

      await waitUntil(
        () => lease.hub.role === 'local' && lease.hub.getOffer()[0]?.state === 'ready',
        `${scenario.name} falls back to local`,
      );
      const result = JSON.parse((await callPromise).content[0].text);
      assert.equal(result.count, 1);
      assert.equal(readPids(pidFile).length, 1);
      assert.deepEqual(
        mcpRequestsSeenByImpostor,
        [],
        'impostor must never receive any forwarded MCP stream traffic',
      );
      assert.ok(
        logs.some((line) => /authentication failed/i.test(line)),
        `Expected auth failure log, got: ${logs.join(' | ')}`,
      );
    });
  }
});

test(
  'a process that loses the race for the socket path by EEXIST, as macOS may say, borrows from the winner',
  { skip: process.platform === 'win32' },
  async (t) => {
    const base = makeDir(t, 'mcp-shared-eexist-');
    const shared = (log = () => {}) =>
      createSharedMcpHub(base, {
        eager: false,
        createHub: createMcpHub,
        wrapStream: bridgeStream,
        log,
      });
    const holder = shared();
    defer(t, () => holder.close());
    await waitUntil(() => holder.role === 'holder', 'the holder');
    // The next bind of a socket is told EEXIST, as the borrowers of a holder that died may be on macOS.
    const listen = http.Server.prototype.listen;
    let binds = 0;
    http.Server.prototype.listen = function (...args) {
      if (binds++) return listen.apply(this, args);
      process.nextTick(() =>
        this.emit('error', Object.assign(new Error('listen EEXIST'), { code: 'EEXIST' })),
      );
      return this;
    };
    defer(t, () => (http.Server.prototype.listen = listen));
    const logs = [];
    const borrower = shared((message) => logs.push(message));
    defer(t, () => borrower.close());
    const role = await waitUntil(
      () => borrower.role !== 'starting' && borrower.role,
      'the second hub to settle',
    );
    assert.equal(role, 'borrower', logs.join('\n'));
    assert.equal(binds, 1);
  },
);

test(
  'POSIX stale socket file left by a dead process is cleaned up and replaced with a 0600 holder socket',
  { skip: process.platform === 'win32' },
  async (t) => {
    const base = makeDir(t, 'mcp-shared-stale-');
    const pidFile = join(base, 'stale.pids');
    registerPidFileCleanup(t, pidFile);

    saveMcpServer(base, 'stale', {
      type: 'stdio',
      command: process.execPath,
      args: [fixtureServerPath, '--tag', 'stale', '--pid-file', pidFile],
    });

    const { endpoint } = ipcEndpointOf(base);
    // Spawn a short child that binds the UDS and gets SIGKILLed so the stale socket file stays behind.
    const staleChild = spawn(
      process.execPath,
      [
        '-e',
        `const net = require('node:net'); const s = net.createServer(); s.listen(process.argv[1], () => process.stdout.write('bound\\n'));`,
        endpoint,
      ],
      { stdio: ['ignore', 'pipe', 'ignore'] },
    );
    await new Promise((resolve, reject) => {
      let out = '';
      staleChild.stdout.on('data', (chunk) => {
        out += chunk.toString('utf8');
        if (out.includes('bound')) resolve();
      });
      staleChild.once('exit', (code) => reject(new Error(`stale child exited early: ${code}`)));
    });
    killPidBestEffort(staleChild.pid);
    await once(staleChild, 'exit');
    assert.equal(existsSync(endpoint), true, 'stale socket file should exist on disk');

    const lease = acquireMcpHub(base, { eager: true });
    defer(t, async () => {
      await lease.release();
    });

    await waitUntil(
      () => lease.hub.role === 'holder' && lease.hub.getOffer()[0]?.state === 'ready',
      'holder binds over stale UDS',
    );
    assert.equal(statSync(endpoint).mode & 0o777, 0o600, 'POSIX hub socket must have mode 0600');

    const res = JSON.parse((await callHubLocally(t, lease.hub, 'stale', 'count')).content[0].text);
    assert.equal(res.count, 1);
    assert.equal(readPids(pidFile).length, 1);
  },
);

test('a borrower forwards each service only to the servers open to it', async (t) => {
  const base = makeDir(t, 'mcp-shared-scope-');
  const one = 'wss://one.example.com/';
  const two = 'wss://two.example.com/';
  saveMcpServer(
    base,
    'mine',
    { type: 'stdio', command: process.execPath, args: [fixtureServerPath] },
    {
      service: one,
    },
  );
  saveMcpServer(base, 'everyone', {
    type: 'stdio',
    command: process.execPath,
    args: [fixtureServerPath],
  });

  const holder = await spawnWorker(t, base, { eager: true });
  await waitUntil(async () => (await holder.state()).role === 'holder', 'holder');
  const borrower = await spawnWorker(t, base, { eager: true });
  await waitUntil(async () => {
    const s = await borrower.state();
    return s.role === 'borrower' && s.offer.length === 2;
  }, 'borrower sees both servers');

  for (const worker of [holder, borrower]) {
    const forOne = await worker.state(one);
    const forTwo = await worker.state(two);
    assert.deepEqual(forOne.offerFor.map((item) => item.name).sort(), ['everyone', 'mine']);
    assert.deepEqual(
      forTwo.offerFor.map((item) => item.name),
      ['everyone'],
    );
    assert.equal(forTwo.hasEnabledFor, true);

    const mine = await worker.call('mine', 'count', {}, one);
    assert.equal(mine.isError ?? false, false);
    const refused = await worker.rawHttp('/mcp/mine', 'POST', two);
    assert.equal(refused.status, 404);
    const shared = await worker.call('everyone', 'count', {}, two);
    assert.equal(shared.isError ?? false, false);
  }

  // Closed to a service, the entry leaves its offer as soon as the borrower hears of it.
  setMcpServerOpen(base, 'everyone', two, false, [one, two]);
  await borrower.reload();
  await waitUntil(async () => (await borrower.state(two)).hasEnabledFor === false, 'closed to two');
  assert.equal((await borrower.rawHttp('/mcp/everyone', 'POST', two)).status, 404);
});

test('shared session MCP registrations are removed on explicit close and on borrower crash', async (t) => {
  const base = makeDir(t);
  const service = 'wss://service.invalid/';
  const secret = 'session-env-secret';
  const servers = [
    {
      name: 'editor',
      type: 'stdio',
      command: process.execPath,
      args: [fixtureServerPath],
      env: { TEST_SECRET: secret },
    },
  ];
  const holder = await spawnWorker(t, base, { eager: false });
  await waitUntil(async () => (await holder.state()).role === 'holder', 'holder');
  const borrower = await spawnWorker(t, base, { eager: false });
  const oldId = randomUUID();
  const id = randomUUID();
  const route = `session/${id}/editor`;
  await borrower.openSessionMcp(oldId, servers, service, base);
  await borrower.openSessionMcp(id, servers, service, base);
  await borrower.closeSessionMcp(oldId);
  await waitUntil(async () => {
    const response = await holder.rawHttp(`/mcp/session/${oldId}/editor`, 'POST', service);
    return response.status === 404;
  }, 'explicit close to revoke old route');

  const result = await borrower.call(route, 'count', {}, service);
  assert.equal(JSON.parse(result.content[0].text).count, 1);
  assert.equal((await borrower.rawHttp(`/mcp/${route}`)).status, 404);
  assert.equal((await borrower.rawHttp(`/_ccdt/hub/session-mcp`, 'POST', service)).status, 401);
  for (const worker of [holder, borrower]) {
    const state = await worker.state(service);
    assert.deepEqual(state.offer, []);
    assert.deepEqual(state.statuses, []);
    assert.doesNotMatch(JSON.stringify(state), /session-env-secret/);
  }
  assert.equal(existsSync(join(base, 'mcp.json')), false);

  await borrower.killHard();
  await waitUntil(async () => {
    const response = await holder.rawHttp(`/mcp/${route}`, 'POST', service);
    return response.status === 404;
  }, 'crashed borrower to lose its route');
});

test('a live borrower restores session MCP registrations after the holder exits', async (t) => {
  const base = makeDir(t);
  const holder = await spawnWorker(t, base, { eager: false });
  await waitUntil(async () => (await holder.state()).role === 'holder', 'holder');
  const borrower = await spawnWorker(t, base, { eager: false });
  const service = 'wss://service.invalid/';
  const id = randomUUID();
  await borrower.openSessionMcp(
    id,
    [{ name: 'editor', type: 'stdio', command: process.execPath, args: [fixtureServerPath] }],
    service,
    base,
  );
  await holder.release();
  await waitUntil(async () => (await borrower.state()).role === 'holder', 'borrower takeover');
  const result = await borrower.call(`session/${id}/editor`, 'count', {}, service);
  assert.equal(JSON.parse(result.content[0].text).count, 1);
  await borrower.closeSessionMcp(id);
  assert.equal((await borrower.rawHttp(`/mcp/session/${id}/editor`, 'GET', service)).status, 404);
});
