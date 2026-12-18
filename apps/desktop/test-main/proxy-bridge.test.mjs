import { failureText } from '../electron/words.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  authorizedGet,
  certificateMatches,
  connectService,
  connectionWaits,
  controlTlsOptions,
  openProxyBridge,
} from '../electron/proxy-bridge.mjs';
import { WebSocket } from 'ws';

test('WSS pin comparison rejects empty, malformed and mismatched fingerprints', () => {
  const pin = Array(32).fill('AB').join(':');
  assert.equal(certificateMatches(pin, pin.toLowerCase().replaceAll(':', '')), true);
  assert.equal(certificateMatches(pin, 'invalid'), false);
  assert.equal(certificateMatches(undefined, pin), false);
  assert.equal(certificateMatches('CD'.repeat(32), pin), false);
  assert.equal(certificateMatches(':'.repeat(64), ':'.repeat(64)), false);
});
test('native desktop refuses plaintext control connections', async () => {
  await assert.rejects(
    openProxyBridge({ url: 'ws://example.com/ws', fingerprint: 'AB'.repeat(32) }, {}),
    (error) => /wss:\/\//.test(failureText(error)),
  );
});
test('empty certificate pin enables strict CA verification; malformed pins never disable verification', () => {
  assert.deepEqual(controlTlsOptions({ fingerprint: '' }), { rejectUnauthorized: true });
  assert.deepEqual(controlTlsOptions({}), { rejectUnauthorized: true });
  assert.deepEqual(controlTlsOptions({ fingerprint: 'AB'.repeat(32) }), {
    rejectUnauthorized: false,
  });
  assert.throws(
    () => controlTlsOptions({ fingerprint: 'invalid' }),
    (error) => /SHA256/.test(failureText(error)),
  );
});
test('local browser test bridge only accepts its explicitly configured origin', async () => {
  const bridge = await openProxyBridge(
    { url: 'wss://127.0.0.1:1/ws', fingerprint: 'AB'.repeat(32) },
    {},
    () => {},
    ['http://127.0.0.1:15873'],
  );
  try {
    const socket = new WebSocket(bridge.url, { origin: 'http://untrusted.example' });
    await assert.rejects(
      new Promise((resolve, reject) => {
        socket.once('open', resolve);
        socket.once('error', reject);
      }),
      /403/,
    );
  } finally {
    await bridge.close();
  }
});

test('connection waits take the defaults unless given sensible seconds, and the whole outlasts SSH', () => {
  assert.deepEqual(connectionWaits(undefined), { connect: 15000, ssh: 10000, ready: 45000 });
  assert.deepEqual(connectionWaits({ connect: 4, ssh: '30', ready: 601 }), {
    connect: 15000,
    ssh: 10000,
    ready: 45000,
  });
  assert.deepEqual(connectionWaits({ connect: 30, ssh: 40, ready: 50 }), {
    connect: 30000,
    ssh: 40000,
    ready: 75000,
  });
});

test('a service named by its address has its certificate checked against that address, directly or through a proxy', async (t) => {
  const {
    createServer: createTlsServer,
    getCACertificates,
    setDefaultCACertificates,
  } = await import('node:tls');
  const { connect: connectTcp, createServer: createTcpServer } = await import('node:net');
  const { once } = await import('node:events');
  const { ca, custom } = await import('../../server/test/fixtures/web-certificates.ts');
  const previous = getCACertificates('default');
  setDefaultCACertificates([ca]);
  t.after(() => setDefaultCACertificates(previous));
  // A certificate the CA signed for another name: refused, and the refusal names what it was checked against.
  const service = createTlsServer(custom);
  service.listen(0, '127.0.0.1');
  await once(service, 'listening');
  const proxy = createTcpServer((client) => {
    client.once('data', () => {
      const target = connectTcp(service.address().port, '127.0.0.1', () => {
        client.write('HTTP/1.1 200 Connection established\r\n\r\n');
        client.pipe(target).pipe(client);
      });
      target.on('error', () => client.destroy());
    });
    client.on('error', () => {});
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  t.after(() => {
    service.close();
    proxy.close();
  });
  const address = new URL(`wss://127.0.0.1:${service.address().port}/ws`);
  for (const resolveProxy of [undefined, async () => `PROXY localhost:${proxy.address().port}`]) {
    await assert.rejects(connectService(address, {}, resolveProxy), {
      code: 'ERR_TLS_CERT_ALTNAME_INVALID',
      host: '127.0.0.1',
    });
  }
});

test('a new TLS connection has finished its handshake when handed to HTTP and a wrong pin sends no token', async (t) => {
  const { createServer } = await import('node:https');
  const { X509Certificate } = await import('node:crypto');
  const { once } = await import('node:events');
  const { defaultCertificate } = await import('../../server/test/fixtures/web-certificates.ts');
  const fingerprint = new X509Certificate(defaultCertificate.cert).fingerprint256;
  const headers = [];
  const service = createServer(defaultCertificate, (request, response) => {
    headers.push(request.headers.authorization);
    response.end('ok');
  });
  service.listen(0, '127.0.0.1');
  await once(service, 'listening');
  t.after(() => {
    service.closeAllConnections();
    service.close();
  });
  const address = new URL(`wss://127.0.0.1:${service.address().port}/ws`);
  const socket = await connectService(address, { fingerprint });
  try {
    assert.equal(socket.getPeerCertificate().fingerprint256, fingerprint);
  } finally {
    socket.destroy();
  }
  await assert.rejects(
    authorizedGet(
      address,
      { fingerprint: 'AB'.repeat(32) },
      '/client/installer',
      'not-for-this-server',
    ),
    (error) => error.phrase?.key === 'desktop:bridge.pinMismatch',
  );
  const response = await authorizedGet(address, { fingerprint }, '/client/installer', 'test-token');
  const ended = once(response, 'end');
  response.resume();
  await ended;
  assert.deepEqual(headers, ['Bearer test-token']);
});

test('proxy-bridge routes TUNNEL_TARGETS.mcp independently of user forwards and reports mcp.offer on ready and config changes', async (t) => {
  const { X509Certificate, randomUUID } = await import('node:crypto');
  const { once } = await import('node:events');
  const { existsSync, mkdtempSync, rmSync } = await import('node:fs');
  const { createServer: createHttpsServer } = await import('node:https');
  const http2 = await import('node:http2');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { setTimeout: delay } = await import('node:timers/promises');
  const { fileURLToPath } = await import('node:url');
  const { WebSocketServer, createWebSocketStream } = await import('ws');
  const { PROTOCOL_VERSION, TUNNEL_TARGETS } = await import('@cc-desk-tunnel/protocol');
  const { defaultCertificate } = await import('../../server/test/fixtures/web-certificates.ts');
  const { saveMcpServer, setMcpServerEnabled } = await import('../electron/mcp-config.mjs');
  const { acquireMcpHub } = await import('../electron/mcp-hub.mjs');

  const fixtureServerPath = fileURLToPath(
    new URL('./fixtures/mcp-test-server.mjs', import.meta.url),
  );
  const fingerprint = new X509Certificate(defaultCertificate.cert).fingerprint256;

  async function waitUntil(check, label, timeoutMs = 10_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const value = check();
      if (value) return value;
      await delay(25);
    }
    assert.fail(`Timed out waiting for ${label}`);
  }

  // Mock WSS service that speaks auth -> ready -> tunnel.offer -> carrier + tunnel.ready.
  async function startMockService() {
    const https = createHttpsServer(defaultCertificate);
    const wss = new WebSocketServer({ server: https, path: '/ws' });
    https.listen(0, '127.0.0.1');
    await once(https, 'listening');
    const received = [];
    let carrierSession;
    const connectionId = randomUUID();
    const secret = 's'.repeat(43);

    wss.on('connection', (socket) => {
      socket.once('message', (firstRaw) => {
        const first = JSON.parse(firstRaw.toString());
        if (first.type === 'tunnel.carrier') {
          const duplex = createWebSocketStream(socket);
          duplex.on('error', () => {});
          carrierSession = http2.connect('http://device.invalid', {
            createConnection: () => duplex,
          });
          carrierSession.on('error', () => {});
          return;
        }
        // Control connection: authenticate -> ready -> tunnel.offer -> wait for credentials -> tunnel.ready.
        received.push(first);
        socket.send(
          JSON.stringify({
            type: 'ready',
            protocolVersion: PROTOCOL_VERSION,
            connectionId,
            adapter: 'claude-code',
            version: '0.3.24',
            sessions: [],
            projects: [],
            serverDeviceId: randomUUID(),
          }),
        );
        if (first.tunnel !== false) {
          socket.send(JSON.stringify({ type: 'tunnel.offer', connectionId, secret }));
        }
        socket.on('message', (raw) => {
          const msg = JSON.parse(raw.toString());
          received.push(msg);
          if (msg.type === 'tunnel.credentials') {
            socket.send(JSON.stringify({ type: 'tunnel.ready', connectionId }));
          }
        });
      });
    });

    t.after(async () => {
      carrierSession?.destroy();
      for (const client of wss.clients) client.terminate();
      await new Promise((resolve) => wss.close(resolve));
      await new Promise((resolve) => https.close(resolve));
    });

    return {
      url: `wss://127.0.0.1:${https.address().port}/ws`,
      received,
      getCarrier: () => carrierSession,
    };
  }

  const fakeSsh = async (connectionId) => ({
    port: 1,
    credentials: {
      type: 'tunnel.credentials',
      connectionId,
      username: 'u',
      privateKey: 'k',
      hostPublicKey: 'ssh-ed25519 AAAATEST',
      shells: ['pwsh'],
    },
    close: async () => {},
  });

  // 1) Resident eager mode with user port forwarding completely OFF (`forwards: () => []`).
  const base = mkdtempSync(join(tmpdir(), 'bridge-mcp-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  saveMcpServer(base, 'demo', {
    type: 'stdio',
    command: process.execPath,
    args: [fixtureServerPath, '--tag', 'bridge'],
    env: { TEST_SECRET: 'never-sent-over-wire' },
  });

  const service = await startMockService();
  const bridge = await openProxyBridge(
    { url: service.url, fingerprint },
    {
      startSsh: fakeSsh,
      forwards: () => [],
      mcp: { base, eager: true, options: { watchDebounceMs: 40 } },
      mcpOfferDebounceMs: 40,
    },
  );
  t.after(() => bridge.close());

  const local = new WebSocket(bridge.url);
  await once(local, 'open');
  local.send(JSON.stringify({ type: 'auth', protocolVersion: 32, token: 't'.repeat(32) }));

  // Wait for mcp.offer reporting `demo` ready (and verify no secret/config fields leaked on wire).
  const readyOffer = await waitUntil(
    () =>
      service.received.find(
        (m) =>
          m.type === 'mcp.offer' &&
          m.servers?.[0]?.name === 'demo' &&
          m.servers[0].state === 'ready',
      ),
    'ready mcp.offer',
  );
  assert.equal(readyOffer.servers[0].transport, 'stdio');
  assert.ok(readyOffer.servers[0].tools > 0);
  const serialized = JSON.stringify(readyOffer);
  assert.equal(serialized.includes('never-sent-over-wire'), false);
  assert.equal('command' in readyOffer.servers[0], false);
  assert.equal('env' in readyOffer.servers[0], false);

  // Reach built-in TUNNEL_TARGETS.mcp over the carrier even though user forwarding is empty.
  const carrier = await waitUntil(() => service.getCarrier(), 'carrier session');
  const discoverBody = JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'server/discover',
    params: {
      _meta: {
        'io.modelcontextprotocol/protocolVersion': '2026-07-28',
        'io.modelcontextprotocol/clientInfo': { name: 'test', version: '1.0.0' },
        'io.modelcontextprotocol/clientCapabilities': {},
      },
    },
  });
  async function discoverDemo() {
    const h2Req = carrier.request(
      { ':method': 'CONNECT', ':authority': TUNNEL_TARGETS.mcp },
      { endStream: false },
    );
    const [connectHeaders] = await once(h2Req, 'response');
    assert.equal(connectHeaders[':status'], 200);
    h2Req.write(
      `POST /mcp/demo HTTP/1.1\r\nHost: mcp.local\r\nContent-Type: application/json\r\nAccept: application/json, text/event-stream\r\nMCP-Protocol-Version: 2026-07-28\r\nMCP-Method: server/discover\r\nContent-Length: ${Buffer.byteLength(discoverBody)}\r\nConnection: close\r\n\r\n${discoverBody}`,
    );
    let reply = '';
    h2Req.on('data', (chunk) => (reply += chunk.toString('utf8')));
    await once(h2Req, 'end');
    h2Req.end();
    return reply;
  }
  const httpReply = await discoverDemo();
  assert.match(httpReply, /^HTTP\/1\.1 200 OK/);
  assert.match(httpReply, /"2026-07-28"/);

  // Disabling the server clears the device offer. CONNECT stays available and the disabled route returns 404.
  setMcpServerEnabled(base, 'demo', false);
  await waitUntil(
    () => service.received.findLast((m) => m.type === 'mcp.offer')?.servers?.length === 0,
    'empty mcp.offer after disable',
  );
  assert.match(await discoverDemo(), /^HTTP\/1\.1 404 Not Found/);

  local.close();
  await bridge.close();

  // 2) Short-lived carrier (`eager: false`) reports `idle` without spawning child processes.
  const lazyBase = mkdtempSync(join(tmpdir(), 'bridge-mcp-lazy-'));
  t.after(() => rmSync(lazyBase, { recursive: true, force: true }));
  const lazyPid = join(lazyBase, 'lazy.pid');
  saveMcpServer(lazyBase, 'lazy-srv', {
    type: 'stdio',
    command: process.execPath,
    args: [fixtureServerPath, '--pid-file', lazyPid],
  });
  const lazyService = await startMockService();
  const lazyBridge = await openProxyBridge(
    { url: lazyService.url, fingerprint },
    {
      startSsh: fakeSsh,
      mcp: { base: lazyBase, eager: false, options: { watch: false } },
    },
  );
  t.after(() => lazyBridge.close());
  const lazyLocal = new WebSocket(lazyBridge.url);
  await once(lazyLocal, 'open');
  lazyLocal.send(JSON.stringify({ type: 'auth', protocolVersion: 32, token: 't'.repeat(32) }));
  const idleOffer = await waitUntil(
    () => lazyService.received.find((m) => m.type === 'mcp.offer'),
    'idle mcp.offer',
  );
  assert.deepEqual(idleOffer.servers, [{ name: 'lazy-srv', transport: 'stdio', state: 'idle' }]);
  assert.equal(existsSync(lazyPid), false);
  lazyLocal.close();
  await lazyBridge.close();

  // 3) Non-carrying connection (`tunnel: false`) never acquires McpHub or sends mcp.offer.
  const viewerService = await startMockService();
  const viewerBridge = await openProxyBridge(
    { url: viewerService.url, fingerprint, tunnel: false },
    {
      startSsh: fakeSsh,
      mcp: { base: lazyBase, eager: true, options: { watch: false } },
    },
  );
  t.after(() => viewerBridge.close());
  const viewerLocal = new WebSocket(viewerBridge.url);
  await once(viewerLocal, 'open');
  const readySeen = once(viewerLocal, 'message');
  viewerLocal.send(
    JSON.stringify({ type: 'auth', protocolVersion: 32, token: 't'.repeat(32), tunnel: false }),
  );
  await readySeen;
  await delay(100);
  assert.equal(existsSync(lazyPid), false);
  assert.equal(
    viewerService.received.some((m) => m.type === 'mcp.offer'),
    false,
  );
  viewerLocal.close();
  await viewerBridge.close();

  // 4) Program-owned hub (`{ getHub }`): reconnecting with a new `openProxyBridge` keeps the same
  //    upstream PID and stateful counter intact, and reports `mcp.offer` on the new connection.
  async function postMcp(h2Session, serverName, payload) {
    const req = h2Session.request(
      { ':method': 'CONNECT', ':authority': TUNNEL_TARGETS.mcp },
      { endStream: false },
    );
    const [headers] = await once(req, 'response');
    assert.equal(headers[':status'], 200);
    const enriched = {
      ...payload,
      params: {
        ...(payload.params ?? {}),
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientInfo': { name: 'test', version: '1.0.0' },
          'io.modelcontextprotocol/clientCapabilities': {},
          ...(payload.params?._meta ?? {}),
        },
      },
    };
    const body = JSON.stringify(enriched);
    const nameHeader = payload.params?.name ? `MCP-Name: ${payload.params.name}\r\n` : '';
    req.write(
      `POST /mcp/${serverName} HTTP/1.1\r\nHost: mcp.local\r\nContent-Type: application/json\r\nAccept: application/json, text/event-stream\r\nMCP-Protocol-Version: 2026-07-28\r\nMCP-Method: ${payload.method}\r\n${nameHeader}Content-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
    );
    let reply = '';
    req.on('data', (chunk) => (reply += chunk.toString('utf8')));
    await once(req, 'end');
    req.end();
    const split = reply.indexOf('\r\n\r\n');
    assert.ok(split > 0, `Malformed HTTP reply: ${reply}`);
    const head = reply.slice(0, split);
    assert.match(head, /^HTTP\/1\.1 200 OK/, `Unexpected HTTP status:\n${reply}`);
    let rawBody = reply.slice(split + 4);
    if (/transfer-encoding:\s*chunked/i.test(head)) {
      let decoded = '';
      let pos = 0;
      while (pos < rawBody.length) {
        const lineEnd = rawBody.indexOf('\r\n', pos);
        if (lineEnd < 0) break;
        const size = Number.parseInt(rawBody.slice(pos, lineEnd).trim(), 16);
        if (!size) break;
        decoded += rawBody.slice(lineEnd + 2, lineEnd + 2 + size);
        pos = lineEnd + 2 + size + 2;
      }
      rawBody = decoded;
    }
    return JSON.parse(rawBody);
  }

  const reconnectBase = mkdtempSync(join(tmpdir(), 'bridge-mcp-reconnect-'));
  t.after(() => rmSync(reconnectBase, { recursive: true, force: true }));
  saveMcpServer(reconnectBase, 'stateful', {
    type: 'stdio',
    command: process.execPath,
    args: [fixtureServerPath, '--tag', 'reconnect'],
  });
  let programLease = null;
  t.after(() => programLease?.release());
  const getProgramHub = () => {
    if (!programLease) programLease = acquireMcpHub(reconnectBase, { eager: true, watch: false });
    return programLease.hub;
  };

  // First bridge connection: bump counter and capture upstream PID.
  const svc1 = await startMockService();
  const bridge1 = await openProxyBridge(
    { url: svc1.url, fingerprint },
    { startSsh: fakeSsh, mcp: { getHub: getProgramHub }, mcpOfferDebounceMs: 20 },
  );
  t.after(() => bridge1.close());
  const local1 = new WebSocket(bridge1.url);
  await once(local1, 'open');
  local1.send(JSON.stringify({ type: 'auth', protocolVersion: 32, token: 't'.repeat(32) }));
  await waitUntil(
    () =>
      svc1.received.find(
        (m) =>
          m.type === 'mcp.offer' &&
          m.servers?.[0]?.name === 'stateful' &&
          m.servers[0].state === 'ready',
      ),
    'bridge1 ready mcp.offer',
  );
  const carrier1 = await waitUntil(() => svc1.getCarrier(), 'carrier1');
  await postMcp(carrier1, 'stateful', {
    jsonrpc: '2.0',
    id: 1,
    method: 'tools/call',
    params: { name: 'count', arguments: {} },
  });
  const stats1Reply = await postMcp(carrier1, 'stateful', {
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'stats', arguments: {} },
  });
  const stats1 = JSON.parse(stats1Reply.result.content[0].text);
  assert.equal(stats1.count, 1);
  assert.ok(Number.isInteger(stats1.pid) && stats1.pid > 0);

  // Drop bridge 1 completely (simulating network disconnect).
  local1.close();
  await bridge1.close();

  // Reconnect with a brand new bridge borrowing the program-owned hub.
  const svc2 = await startMockService();
  const bridge2 = await openProxyBridge(
    { url: svc2.url, fingerprint },
    { startSsh: fakeSsh, mcp: { getHub: getProgramHub }, mcpOfferDebounceMs: 20 },
  );
  t.after(() => bridge2.close());
  const local2 = new WebSocket(bridge2.url);
  await once(local2, 'open');
  local2.send(JSON.stringify({ type: 'auth', protocolVersion: 32, token: 't'.repeat(32) }));
  const offer2 = await waitUntil(
    () =>
      svc2.received.find(
        (m) =>
          m.type === 'mcp.offer' &&
          m.servers?.[0]?.name === 'stateful' &&
          m.servers[0].state === 'ready',
      ),
    'bridge2 ready mcp.offer',
  );
  assert.equal(offer2.servers[0].state, 'ready');
  const carrier2 = await waitUntil(() => svc2.getCarrier(), 'carrier2');
  await postMcp(carrier2, 'stateful', {
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'count', arguments: {} },
  });
  const stats2Reply = await postMcp(carrier2, 'stateful', {
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: { name: 'stats', arguments: {} },
  });
  const stats2 = JSON.parse(stats2Reply.result.content[0].text);
  assert.equal(stats2.pid, stats1.pid);
  assert.equal(stats2.count, 2);

  local2.close();
  await bridge2.close();
  await programLease.release();
  programLease = null;
});

test('the bridge reports the Git remotes of its computer’s projects, credentials left out', async (t) => {
  const { X509Certificate, randomUUID } = await import('node:crypto');
  const { once } = await import('node:events');
  const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
  const { createServer: createHttpsServer } = await import('node:https');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { setTimeout: delay } = await import('node:timers/promises');
  const { WebSocketServer } = await import('ws');
  const { PROTOCOL_VERSION } = await import('@cc-desk-tunnel/protocol');
  const { defaultCertificate } = await import('../../server/test/fixtures/web-certificates.ts');
  const root = mkdtempSync(join(tmpdir(), 'bridge-remotes-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const project = join(root, 'app');
  mkdirSync(join(project, '.git'), { recursive: true });
  writeFileSync(
    join(project, '.git', 'config'),
    '[remote "origin"]\n\turl = https://me:token@github.com/me/app.git\n',
  );
  const deviceId = randomUUID();
  const https = createHttpsServer(defaultCertificate);
  const wss = new WebSocketServer({ server: https, path: '/ws' });
  https.listen(0, '127.0.0.1');
  await once(https, 'listening');
  const received = [];
  wss.on('connection', (socket) => {
    socket.on('message', (raw) => {
      const message = JSON.parse(raw.toString());
      received.push(message);
      if (message.type === 'device')
        socket.send(
          JSON.stringify({
            type: 'ready',
            protocolVersion: PROTOCOL_VERSION,
            connectionId: randomUUID(),
            adapter: 'claude-code',
            version: '0.3.30',
            sessions: [],
            projects: [
              {
                device: { id: deviceId, name: 'pc' },
                path: project,
                root: randomUUID(),
                createdAt: new Date().toISOString(),
              },
            ],
            serverDeviceId: randomUUID(),
          }),
        );
    });
  });
  t.after(async () => {
    for (const client of wss.clients) client.terminate();
    await new Promise((resolve) => wss.close(resolve));
    await new Promise((resolve) => https.close(resolve));
  });
  const bridge = await openProxyBridge(
    {
      url: `wss://127.0.0.1:${https.address().port}/ws`,
      fingerprint: new X509Certificate(defaultCertificate.cert).fingerprint256,
      tunnel: false,
    },
    {},
  );
  t.after(() => bridge.close());
  const local = new WebSocket(bridge.url);
  await once(local, 'open');
  // The page may not send it: only the bridge does.
  local.send(
    JSON.stringify({ type: 'auth', protocolVersion: PROTOCOL_VERSION, token: 't'.repeat(32) }),
  );
  local.send(JSON.stringify({ type: 'device', id: deviceId }));
  const deadline = Date.now() + 10_000;
  while (!received.some((message) => message.type === 'project.remotes') && Date.now() < deadline)
    await delay(25);
  assert.deepEqual(
    received.find((message) => message.type === 'project.remotes'),
    { type: 'project.remotes', remotes: [{ path: project, remote: 'github.com/me/app' }] },
  );
  assert.ok(!JSON.stringify(received).includes('token@'));
});
