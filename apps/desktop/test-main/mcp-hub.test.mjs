import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import http2 from 'node:http2';
import { builtinModules } from 'node:module';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Duplex, PassThrough } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  Client as ClientV2,
  StreamableHTTPClientTransport as HttpClientV2,
  specTypeSchemas,
} from '@modelcontextprotocol/client';
import { Client as ClientV1 } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport as HttpClientV1 } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Server as ServerV1 } from '@modelcontextprotocol/sdk/server/index.js';
import { SSEServerTransport as SseServerV1 } from '@modelcontextprotocol/sdk/server/sse.js';
import { StreamableHTTPServerTransport as HttpServerV1 } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import {
  CallToolRequestSchema as CallToolV1,
  ListToolsRequestSchema as ListToolsV1,
  ResultSchema as ResultSchemaV1,
} from '@modelcontextprotocol/sdk/types.js';
import { build as viteBuild } from 'vite';
import { WebSocket, WebSocketServer, createWebSocketStream } from 'ws';
import {
  removeMcpServer,
  saveMcpServer,
  setMcpServerEnabled,
  setMcpServerOpen,
} from '../electron/mcp-config.mjs';
import { acquireMcpHub, createMcpHub } from '../electron/mcp-hub.mjs';
import { commandExists, decodeStderrBytes } from '../electron/mcp-upstream.mjs';
import { openCarrier } from '../electron/tunnel-carrier.mjs';
import { followLanguage } from '../electron/words.mjs';

const ResultSchemaV2 = specTypeSchemas.Result;
const fixtureServerPath = fileURLToPath(new URL('./fixtures/mcp-test-server.mjs', import.meta.url));
const repoRoot = fileURLToPath(new URL('../../..', import.meta.url));

function makeDir(t, prefix = 'mcp-hub-') {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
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

async function waitUntil(check, label = 'condition', timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = check();
    if (value) return value;
    await delay(25);
  }
  assert.fail(`Timed out waiting for ${label}`);
}

function countTcpListeners() {
  return process
    ._getActiveHandles()
    .filter((handle) => handle?.constructor?.name === 'TCP' && handle.listening).length;
}

// Bridges a test-only loopback port through a real WebSocket + HTTP/2 CONNECT carrier into
// `hub.accept(stream)` so tests exercise the exact execution-channel transport while the hub
// itself listens on zero ports.
// Streams reach the hub as those of the service at `service`, when one is given.
async function bridgeHubViaCarrier(t, hub, service) {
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
    { connectionId: randomUUID(), secret: 's'.repeat(43) },
    (authority) =>
      authority === 'mcp.invalid:1'
        ? { accept: (stream) => hub.accept(stream, service ? { service } : undefined) }
        : undefined,
    async () => {
      const ws = new WebSocket(`ws://127.0.0.1:${wss.address().port}`);
      await once(ws, 'open');
      return ws;
    },
    (message) => assert.fail(`Unexpected carrier failure: ${String(message)}`),
  );

  await waitUntil(() => h2Client, 'HTTP/2 carrier session');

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

  t.after(async () => {
    for (const sock of sockets) sock.destroy();
    carrier.close();
    h2Client?.destroy();
    for (const ws of wss.clients) ws.terminate();
    await new Promise((resolve) => door.close(resolve));
    await new Promise((resolve) => wss.close(resolve));
  });

  return {
    baseUrl: `http://127.0.0.1:${door.address().port}`,
    carrier,
  };
}

test('the hub offers and serves each service only the servers open to it, and runs none open to no service', async (t) => {
  const base = makeDir(t);
  const one = 'wss://one.example.com/';
  const two = 'wss://two.example.com/';
  const fixture = { type: 'stdio', command: process.execPath, args: [fixtureServerPath] };
  saveMcpServer(base, 'mine', fixture, { service: one });
  saveMcpServer(base, 'everyone', fixture);
  saveMcpServer(base, 'nowhere', { ...fixture, services: [] });

  const hub = createMcpHub(base, { eager: false, watch: false });
  t.after(() => hub.close());
  const names = (service) => hub.getOffer(service).map((item) => item.name);
  assert.deepEqual(names(one), ['mine', 'everyone']);
  assert.deepEqual(names(two), ['everyone']);
  assert.deepEqual(names(), ['mine', 'everyone']);
  assert.equal(hub.getStatuses().find((item) => item.name === 'nowhere')?.state, 'disabled');

  const { baseUrl } = await bridgeHubViaCarrier(t, hub, two);
  const refused = await fetch(`${baseUrl}/mcp/mine`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
  });
  assert.equal(refused.status, 404);
  await refused.body?.cancel();
  const client = new ClientV2({ name: 'scope-client', version: '1.0.0' });
  await client.connect(new HttpClientV2(new URL(`${baseUrl}/mcp/everyone`)));
  assert.ok((await client.listTools()).tools.length > 0);
  await client.close();

  // Opened to the service later, the entry is there for it at once.
  setMcpServerOpen(base, 'mine', two, true);
  hub.reload();
  assert.deepEqual(names(two), ['mine', 'everyone']);
});

// Starts a legacy 1.x Streamable HTTP MCP server for testing HTTP upstreams and 404 session-expiry recovery.
async function startLegacyHttpUpstream(t) {
  const sessions = new Map();
  let epoch = 1;
  let seenHeader;
  const server = http.createServer(async (req, res) => {
    seenHeader = req.headers['x-test-auth'];
    const sid = req.headers['mcp-session-id'];
    if (sid) {
      const existing = sessions.get(sid);
      if (!existing) {
        // Per MCP 2025 Streamable HTTP spec, an unknown/expired session ID returns HTTP 404.
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            id: null,
            error: { code: -32001, message: 'Session not found' },
          }),
        );
        return;
      }
      await existing.transport.handleRequest(req, res);
      return;
    }
    const transport = new HttpServerV1({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (id) => sessions.set(id, { transport, mcp }),
    });
    const mcp = new ServerV1(
      { name: 'legacy-http-upstream', version: '1.0.0' },
      { capabilities: { tools: {} } },
    );
    mcp.setRequestHandler(ListToolsV1, async () => ({
      tools: [
        {
          name: 'http_echo',
          description: 'Echoes message over legacy 1.x HTTP upstream',
          inputSchema: { type: 'object', properties: { msg: { type: 'string' } } },
        },
      ],
    }));
    mcp.setRequestHandler(CallToolV1, async (request) => ({
      content: [
        {
          type: 'text',
          text: `http:${request.params.arguments?.msg ?? ''}:${seenHeader ?? ''}:epoch=${epoch}`,
        },
      ],
    }));
    await mcp.connect(transport);
    await transport.handleRequest(req, res);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    for (const { transport } of sessions.values()) await transport.close().catch(() => {});
    await new Promise((resolve) => server.close(resolve));
  });
  return {
    url: `http://127.0.0.1:${server.address().port}/mcp`,
    get header() {
      return seenHeader;
    },
    async restart() {
      epoch++;
      const old = [...sessions.values()];
      sessions.clear();
      for (const { transport } of old) await transport.close().catch(() => {});
    },
  };
}

// Starts a legacy 1.x HTTP+SSE MCP server (`SSEServerTransport`) for testing `type: 'sse'` upstreams.
async function startLegacySseUpstream(t) {
  const transports = new Map();
  let seenAuth = '';
  const server = http.createServer(async (req, res) => {
    const parsed = new URL(req.url || '/', 'http://127.0.0.1');
    if (req.method === 'GET' && parsed.pathname === '/sse') {
      seenAuth = String(req.headers['x-sse-auth'] ?? '');
      const transport = new SseServerV1('/messages', res);
      const mcp = new ServerV1(
        { name: 'legacy-sse-upstream', version: '1.0.0' },
        { capabilities: { tools: {} } },
      );
      mcp.setRequestHandler(ListToolsV1, async () => ({
        tools: [
          {
            name: 'sse_echo',
            description: 'Echoes message over legacy 1.x SSE upstream',
            inputSchema: { type: 'object', properties: { msg: { type: 'string' } } },
          },
        ],
      }));
      mcp.setRequestHandler(CallToolV1, async (request) => ({
        content: [
          {
            type: 'text',
            text: `sse:${request.params.arguments?.msg ?? ''}:${seenAuth}`,
          },
        ],
      }));
      transports.set(transport.sessionId, transport);
      res.on('close', () => transports.delete(transport.sessionId));
      await mcp.connect(transport);
      return;
    }
    if (req.method === 'POST' && parsed.pathname === '/messages') {
      const sid = parsed.searchParams.get('sessionId');
      const transport = sid ? transports.get(sid) : undefined;
      if (!transport) {
        res.writeHead(404);
        res.end('Unknown SSE session');
        return;
      }
      await transport.handlePostMessage(req, res);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    for (const transport of transports.values()) await transport.close().catch(() => {});
    await new Promise((resolve) => server.close(resolve));
  });
  return `http://127.0.0.1:${server.address().port}/sse`;
}

test('session stdio MCP keeps its literal env, service scope, and lifetime over a hub stream', async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'mcp-hub-'));
  const hub = createMcpHub(base, { watch: false });
  // The hub's stdio child has to end before Windows lets its directory go.
  t.after(async () => {
    await hub.close();
    rmSync(base, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const id = randomUUID();
  const service = 'wss://service.invalid/';
  const literalEnv = '${TEST_SECRET}';
  const controller = new AbortController();
  const registration = await hub.openSessionMcp(
    id,
    [
      {
        name: 'stdio',
        type: 'stdio',
        command: process.execPath,
        args: [fixtureServerPath],
        env: { TEST_SECRET: literalEnv },
      },
    ],
    { service, cwd: base, signal: controller.signal },
  );
  function call(scope) {
    const incoming = new PassThrough();
    const outgoing = new PassThrough();
    const client = Duplex.from({ readable: outgoing, writable: incoming });
    hub.accept(Duplex.from({ readable: incoming, writable: outgoing }), { service: scope });
    return new Promise((resolve, reject) => {
      const req = http.request(
        {
          method: 'POST',
          path: `/mcp/session/${id}/stdio`,
          createConnection: () => client,
          headers: {
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
            'mcp-protocol-version': '2025-03-26',
          },
        },
        async (res) => {
          try {
            const chunks = [];
            for await (const chunk of res) chunks.push(chunk);
            resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') });
          } catch (error) {
            reject(error);
          }
        },
      );
      req.on('error', reject);
      req.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'echo_env' },
        }),
      );
    });
  }
  assert.equal((await call('wss://other.invalid/')).status, 404);
  assert.equal((await call(undefined)).status, 404);
  hub.reload();
  const response = await call(service);
  assert.equal(response.status, 200);
  assert.ok(response.body.includes(literalEnv));
  assert.deepEqual(hub.getOffer(), []);
  assert.deepEqual(hub.getStatuses(), []);
  assert.equal(existsSync(join(base, 'mcp.json')), false);

  controller.abort();
  await registration.closed;
  assert.equal((await call(service)).status, 404);
});

test('session HTTP MCP sends literal headers to its upstream and hides its startup errors', async (t) => {
  const base = makeDir(t);
  const httpUpstream = await startLegacyHttpUpstream(t);
  const hub = createMcpHub(base, { watch: false, readyTimeoutMs: 1000 });
  t.after(() => hub.close());
  const id = randomUUID();
  const service = 'wss://service.invalid/';
  const header = 'Bearer ${HTTP_TOKEN}';
  const servers = [
    { name: 'http', type: 'http', url: httpUpstream.url, headers: { 'X-Test-Auth': header } },
    { name: 'unavailable', type: 'stdio', command: join(base, 'sensitive-target-name') },
  ];
  const registration = await hub.openSessionMcp(id, servers, { service, cwd: base });

  const { baseUrl } = await bridgeHubViaCarrier(t, hub, service);
  const route = `/mcp/session/${id}`;
  assert.equal((await fetch(`${baseUrl}/mcp/http`)).status, 404);

  const httpClient = new ClientV2({ name: 'session-http', version: '1.0.0' });
  await httpClient.connect(new HttpClientV2(new URL(`${baseUrl}${route}/http`)));
  t.after(() => httpClient.close());
  assert.equal((await httpClient.listTools()).tools[0].name, 'http_echo');
  assert.equal(httpUpstream.header, header);

  const failure = await fetch(`${baseUrl}${route}/unavailable`);
  assert.equal(failure.status, 503);
  assert.equal((await failure.json()).error.message, 'MCP upstream unavailable');

  registration.close();
  await registration.closed;
  assert.equal((await fetch(`${baseUrl}${route}/http`)).status, 404);
});

test('hub serves 1.x stdio, Streamable HTTP, and legacy SSE upstreams to v2 and 1.x clients over CONNECT with zero listening ports', async (t) => {
  const base = makeDir(t);
  const httpUpstream = await startLegacyHttpUpstream(t);
  const sseUpstreamUrl = await startLegacySseUpstream(t);

  saveMcpServer(base, 'stdio-srv', {
    type: 'stdio',
    command: process.execPath,
    args: [fixtureServerPath, '--tag', 'alpha'],
    env: { TEST_SECRET: '${SECRET_FROM_ENV}' },
  });
  saveMcpServer(base, 'http-srv', {
    type: 'http',
    url: httpUpstream.url,
    headers: { 'X-Test-Auth': 'Bearer ${HTTP_TOKEN}' },
  });
  saveMcpServer(base, 'sse-srv', {
    type: 'sse',
    url: sseUpstreamUrl,
    headers: { 'X-Sse-Auth': 'Bearer ${SSE_TOKEN}' },
  });

  const listenersBefore = countTcpListeners();
  const hub = createMcpHub(base, {
    eager: true,
    watch: false,
    env: {
      ...process.env,
      SECRET_FROM_ENV: 'expanded-stdio-secret',
      HTTP_TOKEN: 'expanded-http-token',
      SSE_TOKEN: 'expanded-sse-token',
      ELECTRON_RUN_AS_NODE: '1',
    },
  });
  t.after(() => hub.close());

  // The hub itself must never open a listening TCP port.
  assert.equal(hub.listening, false);
  assert.equal(countTcpListeners(), listenersBefore);

  await waitUntil(
    () =>
      hub.getOffer().length === 3 &&
      hub.getOffer().every((item) => item.state === 'ready' && item.tools > 0),
    'all three upstreams ready',
  );
  assert.equal(hub.getOffer().find((item) => item.name === 'sse-srv')?.transport, 'sse');

  const { baseUrl } = await bridgeHubViaCarrier(t, hub);

  // Unknown server path returns 404 (and verifies no Http2Stream._writev corruption across repeated calls).
  for (let i = 0; i < 10; i++) {
    const notFound = await fetch(`${baseUrl}/mcp/missing`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    assert.equal(notFound.status, 404);
  }

  // Verify HTTP upstream via v2 downstream client (2026-07-28).
  const httpClient = new ClientV2(
    { name: 'v2-http-check', version: '1.0.0' },
    { versionNegotiation: { mode: 'auto' } },
  );
  await httpClient.connect(new HttpClientV2(new URL(`${baseUrl}/mcp/http-srv`)));
  t.after(() => httpClient.close());
  assert.deepEqual(httpClient.getDiscoverResult()?.supportedVersions, ['2026-07-28']);
  const httpRes = await httpClient.callTool({ name: 'http_echo', arguments: { msg: 'ping' } });
  assert.equal(httpRes.content[0].text, 'http:ping:Bearer expanded-http-token:epoch=1');

  // Restart the stateful legacy Streamable HTTP upstream so our old Mcp-Session-Id returns HTTP 404:
  // the hub must transparently re-initialize a fresh session and serve both sequential and concurrent calls.
  await httpUpstream.restart();
  const [recovered1, recovered2] = await Promise.all([
    httpClient.callTool({ name: 'http_echo', arguments: { msg: 'after-1' } }),
    httpClient.callTool({ name: 'http_echo', arguments: { msg: 'after-2' } }),
  ]);
  assert.equal(recovered1.content[0].text, 'http:after-1:Bearer expanded-http-token:epoch=2');
  assert.equal(recovered2.content[0].text, 'http:after-2:Bearer expanded-http-token:epoch=2');

  // Verify legacy 1.x SSE upstream (`type: 'sse'`) via v2 downstream client (2026-07-28).
  const sseClient = new ClientV2(
    { name: 'v2-sse-check', version: '1.0.0' },
    { versionNegotiation: { mode: 'auto' } },
  );
  await sseClient.connect(new HttpClientV2(new URL(`${baseUrl}/mcp/sse-srv`)));
  t.after(() => sseClient.close());
  const sseTools = await sseClient.listTools();
  assert.equal(sseTools.tools[0].name, 'sse_echo');
  const sseRes = await sseClient.callTool({ name: 'sse_echo', arguments: { msg: 'legacy-sse' } });
  assert.equal(sseRes.content[0].text, 'sse:legacy-sse:Bearer expanded-sse-token');

  // Verify stdio upstream via v2 downstream client (2026-07-28) including subscriptions/listen.
  let listChangedEvents = 0;
  const v2Client = new ClientV2(
    { name: 'v2-stdio-check', version: '1.0.0' },
    {
      versionNegotiation: { mode: 'auto' },
      listChanged: {
        tools: {
          autoRefresh: false,
          debounceMs: 0,
          onChanged: () => {
            listChangedEvents++;
          },
        },
      },
    },
  );
  await v2Client.connect(new HttpClientV2(new URL(`${baseUrl}/mcp/stdio-srv`)));
  t.after(() => v2Client.close());

  async function verifyCommonPassthrough(label, client, schema) {
    // 1) tools/list verbatim passthrough
    const listed = await client.request({ method: 'tools/list' }, schema);
    const richTool = listed.tools.find((tool) => tool.name === 'rich');
    assert.equal(richTool._meta?.toolTag, 'keep-tool-meta', label);
    assert.equal(richTool.annotations?.readOnlyHint, true, label);
    assert.deepEqual(richTool.outputSchema, {
      type: 'object',
      properties: { tag: { type: 'string' } },
    });
    assert.equal(richTool.xCustomToolField, 'extra-tool-val', label);
    assert.equal(listed._meta?.listMeta, 'keep-list-meta', label);

    // 2) tools/call rich result: image, resource_link, structuredContent, _meta, unknown field
    const rich = await client.request(
      {
        method: 'tools/call',
        params: { name: 'rich', arguments: {}, _meta: { customReqMeta: `meta-${label}` } },
      },
      schema,
    );
    assert.equal(rich.content[1].type, 'image');
    assert.equal(rich.content[1].data, 'iVBORw0KGgo=');
    assert.equal(rich.content[2].type, 'resource_link');
    assert.equal(rich.content[2].uri, 'file:///demo.txt');
    assert.deepEqual(rich.structuredContent, { tag: 'alpha', nested: { ok: true } });
    assert.equal(rich._meta?.resultMeta, 'keep-result-meta');
    assert.equal(rich._meta?.incomingMeta, `meta-${label}`);
    assert.equal(rich.xCustomResultField, 'verbatim-extra');

    // 3) isError: true
    const errRes = await client.request(
      { method: 'tools/call', params: { name: 'fail', arguments: {} } },
      schema,
    );
    assert.equal(errRes.isError, true);
    assert.equal(errRes.content[0].text, 'tool-failed');
    assert.equal(errRes._meta?.errCode, 'E_TOOL');

    // 4) resources/*, prompts/*, ping
    const resources = await client.request({ method: 'resources/list' }, schema);
    assert.equal(resources.resources[0].uri, 'test://hello');
    assert.equal(resources._meta?.resListMeta, 'ok');
    const readRes = await client.request(
      { method: 'resources/read', params: { uri: 'test://hello' } },
      schema,
    );
    assert.equal(readRes.contents[0].text, 'hello-alpha');

    const prompts = await client.request({ method: 'prompts/list' }, schema);
    assert.equal(prompts.prompts[0].name, 'greet');
    const promptRes = await client.request(
      { method: 'prompts/get', params: { name: 'greet', arguments: { who: 'mcp' } } },
      schema,
    );
    assert.equal(promptRes.messages[0].content.text, 'hi mcp');
    // `ping` exists only on the 2025 legacy era (removed in 2026-07-28 stateless revision).
    if (label === 'v1') await client.ping();

    // 5) progress notifications
    const progress = [];
    const slowRes = await client.request(
      { method: 'tools/call', params: { name: 'slow', arguments: { ms: 120 } } },
      schema,
      { onprogress: (item) => progress.push(item) },
    );
    assert.equal(slowRes.content[0].text, 'slow-done');
    assert.ok(progress.length >= 2, `${label} expected progress notifications`);
    assert.equal(progress[0].message, 'halfway');
    assert.equal(progress[1].message, 'done');
  }

  await verifyCommonPassthrough('v2', v2Client, ResultSchemaV2);

  // Env expansion worked and blocked Electron internal variables were stripped.
  const envOut = JSON.parse(
    (await v2Client.callTool({ name: 'echo_env', arguments: {} })).content[0].text,
  );
  assert.equal(envOut.testSecret, 'expanded-stdio-secret');
  assert.equal(envOut.electronRunAsNode, null);

  // v2 per-request cancellation aborts the upstream tool call.
  const statsBefore = JSON.parse(
    (await v2Client.callTool({ name: 'stats', arguments: {} })).content[0].text,
  );
  const ac = new AbortController();
  const pendingV2 = v2Client.request(
    { method: 'tools/call', params: { name: 'slow', arguments: { ms: 5000 } } },
    ResultSchemaV2,
    { signal: ac.signal },
  );
  await delay(100);
  ac.abort();
  await assert.rejects(pendingV2);
  await waitUntil(async () => {
    const now = JSON.parse(
      (await v2Client.callTool({ name: 'stats', arguments: {} })).content[0].text,
    );
    return now.cancelCount > statsBefore.cancelCount;
  }, 'v2 cancellation observed by upstream');

  // Upstream `notifications/tools/list_changed` pushes to v2 `subscriptions/listen` client and updates tool count.
  const toolsBefore = hub.getOffer().find((item) => item.name === 'stdio-srv').tools;
  await v2Client.callTool({ name: 'trigger_list_changed', arguments: {} });
  await waitUntil(() => listChangedEvents >= 1, 'v2 subscriptions/listen toolsChanged');
  await waitUntil(
    () => hub.getOffer().find((item) => item.name === 'stdio-srv').tools === toolsBefore + 1,
    'refreshed tool count',
  );

  // Verify 1.x legacy client fallback (`legacy: 'stateless'`) including disconnect cancellation.
  const v1Client = new ClientV1({ name: 'v1-legacy-check', version: '1.0.0' });
  await v1Client.connect(new HttpClientV1(new URL(`${baseUrl}/mcp/stdio-srv`)));
  await verifyCommonPassthrough('v1', v1Client, ResultSchemaV1);

  const statsBeforeV1 = JSON.parse(
    (await v2Client.callTool({ name: 'stats', arguments: {} })).content[0].text,
  );
  const pendingV1 = v1Client.request(
    { method: 'tools/call', params: { name: 'slow', arguments: { ms: 5000 } } },
    ResultSchemaV1,
  );
  await delay(100);
  await v1Client.close();
  await assert.rejects(pendingV1);
  await waitUntil(async () => {
    const now = JSON.parse(
      (await v2Client.callTool({ name: 'stats', arguments: {} })).content[0].text,
    );
    return now.cancelCount > statsBeforeV1.cancelCount;
  }, 'v1 disconnect cancellation observed by upstream');
});

test('hub answers roots/list from X-CCDT-Root header and refuses sampling/createMessage', async (t) => {
  const base = makeDir(t);
  const projectDir = makeDir(t, 'mcp-root-proj-');
  saveMcpServer(base, 'ctx-srv', {
    type: 'stdio',
    command: process.execPath,
    args: [fixtureServerPath],
  });

  const hub = createMcpHub(base, { eager: true, watch: false });
  t.after(() => hub.close());
  await waitUntil(() => hub.getOffer()[0]?.state === 'ready', 'ctx-srv ready');
  const { baseUrl } = await bridgeHubViaCarrier(t, hub);

  const client = new ClientV2(
    { name: 'roots-client', version: '1.0.0' },
    { versionNegotiation: { mode: 'auto' } },
  );
  await client.connect(
    new HttpClientV2(new URL(`${baseUrl}/mcp/ctx-srv`), {
      requestInit: {
        headers: {
          'X-CCDT-Root': Buffer.from(projectDir, 'utf8').toString('base64url'),
        },
      },
    }),
  );
  t.after(() => client.close());

  const rootsRes = JSON.parse(
    (await client.callTool({ name: 'check_roots', arguments: {} })).content[0].text,
  );
  assert.equal(rootsRes.roots.length, 1);
  assert.equal(rootsRes.roots[0].uri, pathToFileURL(projectDir).href);

  const samplingRes = JSON.parse(
    (await client.callTool({ name: 'try_sampling', arguments: {} })).content[0].text,
  );
  assert.equal(samplingRes.rejected, true);
});

test('hot-reload keeps unchanged upstreams resident, restarts modified ones with notify, and stops disabled ones', async (t) => {
  const base = makeDir(t);
  saveMcpServer(base, 'stay', {
    type: 'stdio',
    command: process.execPath,
    args: [fixtureServerPath, '--tag', 'stay'],
  });
  saveMcpServer(base, 'change', {
    type: 'stdio',
    command: process.execPath,
    args: [fixtureServerPath, '--tag', 'v1'],
  });

  const hub = createMcpHub(base, { eager: true, watch: true, watchDebounceMs: 40 });
  t.after(() => hub.close());
  await waitUntil(
    () => hub.getOffer().length === 2 && hub.getOffer().every((item) => item.state === 'ready'),
    'initial upstreams ready',
  );
  const { baseUrl } = await bridgeHubViaCarrier(t, hub);

  const stayClient = new ClientV2(
    { name: 'stay-c', version: '1.0.0' },
    { versionNegotiation: { mode: 'auto' } },
  );
  await stayClient.connect(new HttpClientV2(new URL(`${baseUrl}/mcp/stay`)));
  t.after(() => stayClient.close());

  let restartNotified = 0;
  const changeClient = new ClientV2(
    { name: 'change-c', version: '1.0.0' },
    {
      versionNegotiation: { mode: 'auto' },
      listChanged: {
        tools: {
          autoRefresh: false,
          debounceMs: 0,
          onChanged: () => {
            restartNotified++;
          },
        },
      },
    },
  );
  await changeClient.connect(new HttpClientV2(new URL(`${baseUrl}/mcp/change`)));
  t.after(() => changeClient.close());

  const stay1 = JSON.parse(
    (await stayClient.callTool({ name: 'count', arguments: {} })).content[0].text,
  );
  const change1 = JSON.parse(
    (await changeClient.callTool({ name: 'count', arguments: {} })).content[0].text,
  );
  assert.equal(stay1.count, 1);
  assert.equal(change1.tag, 'v1');

  // Modify only `change` on disk; fs.watch should hot-reload incrementally.
  await delay(60);
  saveMcpServer(base, 'change', {
    type: 'stdio',
    command: process.execPath,
    args: [fixtureServerPath, '--tag', 'v2'],
  });

  await waitUntil(() => !isPidAlive(change1.pid), 'old modified upstream exited');
  await waitUntil(
    () => restartNotified >= 1,
    'subscriptions/listen notified after upstream restart',
  );

  // `stay` must still be the exact same process with preserved stateful counter.
  const stay2 = JSON.parse(
    (await stayClient.callTool({ name: 'count', arguments: {} })).content[0].text,
  );
  assert.equal(stay2.pid, stay1.pid);
  assert.equal(stay2.count, 2);

  // `change` now serves the restarted v2 upstream.
  const change2 = JSON.parse(
    (await changeClient.callTool({ name: 'count', arguments: {} })).content[0].text,
  );
  assert.equal(change2.tag, 'v2');
  assert.notEqual(change2.pid, change1.pid);
  assert.equal(change2.count, 1);

  // Disabling `stay` stops its process, removes it from offer, and returns 404 on HTTP.
  setMcpServerEnabled(base, 'stay', false);
  await waitUntil(() => !isPidAlive(stay1.pid), 'disabled upstream exited');
  assert.equal(
    hub.getOffer().some((item) => item.name === 'stay'),
    false,
  );
  assert.equal(hub.getStatuses().find((item) => item.name === 'stay')?.state, 'disabled');
  const disabledRes = await fetch(`${baseUrl}/mcp/stay`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: '{}',
  });
  assert.equal(disabledRes.status, 404);
});

test('on-demand mode stays idle until first request and sanitizes errors in offer and 503 responses', async (t) => {
  const base = makeDir(t);
  const pidFile = join(base, 'lazy.pid');
  saveMcpServer(base, 'lazy', {
    type: 'stdio',
    command: process.execPath,
    args: [fixtureServerPath, '--pid-file', pidFile],
  });
  saveMcpServer(base, 'broken-http', {
    type: 'http',
    url: 'http://alice:superpass@127.0.0.1:1/mcp?token=secretQuery99',
    headers: { Authorization: 'Bearer secretHeaderToken88' },
  });

  const hub = createMcpHub(base, {
    eager: false,
    watch: false,
    readyTimeoutMs: 2500,
    upstreamOptions: { connectTimeoutMs: 2000 },
  });
  t.after(() => hub.close());

  // Short-lived carrier mode: nothing is spawned up front, both report `idle`.
  await delay(100);
  assert.equal(existsSync(pidFile), false);
  assert.deepEqual(
    hub.getOffer().map((item) => [item.name, item.state]),
    [
      ['lazy', 'idle'],
      ['broken-http', 'idle'],
    ],
  );

  const { baseUrl } = await bridgeHubViaCarrier(t, hub);

  // First request to `lazy` wakes it up on demand.
  const client = new ClientV2(
    { name: 'lazy-client', version: '1.0.0' },
    { versionNegotiation: { mode: 'auto' } },
  );
  await client.connect(new HttpClientV2(new URL(`${baseUrl}/mcp/lazy`)));
  t.after(() => client.close());
  const res = JSON.parse((await client.callTool({ name: 'count', arguments: {} })).content[0].text);
  assert.equal(res.count, 1);
  assert.equal(existsSync(pidFile), true);
  assert.equal(hub.getOffer().find((item) => item.name === 'lazy')?.state, 'ready');

  // Request to `broken-http` fails fast with sanitized 503 and sanitized offer error.
  const failedRes = await fetch(`${baseUrl}/mcp/broken-http`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });
  assert.equal(failedRes.status, 503);
  const failedText = await failedRes.text();
  const brokenOffer = hub.getOffer().find((item) => item.name === 'broken-http');
  assert.equal(brokenOffer?.state, 'error');
  for (const text of [failedText, brokenOffer.error ?? '']) {
    for (const secret of ['alice', 'superpass', 'secretQuery99', 'secretHeaderToken88']) {
      assert.equal(text.includes(secret), false, `leaked ${secret} in ${text}`);
    }
  }
});

test('process tree cleanup reaps .cmd wrapper -> node -> grandchild on disable, remove, and hub close', async (t) => {
  const base = makeDir(t);
  const workDir = makeDir(t, 'mcp-tree-');

  function makeStubbornServer(label) {
    const pidFile = join(workDir, `${label}.pid`);
    const childPidFile = join(workDir, `${label}.child.pid`);
    if (process.platform === 'win32') {
      // Simulate npx.cmd: a `.cmd` wrapper spawning a node MCP server that ignores stdin EOF and
      // spawns its own stubborn grandchild process.
      const cmdPath = join(workDir, `${label}.cmd`);
      writeFileSync(
        cmdPath,
        `@echo off\r\n"${process.execPath}" "${fixtureServerPath}" --tag "${label}" --ignore-eof --pid-file "${pidFile}" --child-pid-file "${childPidFile}"\r\n`,
      );
      return {
        config: { type: 'stdio', command: cmdPath, args: [] },
        pidFile,
        childPidFile,
      };
    }
    return {
      config: {
        type: 'stdio',
        command: process.execPath,
        args: [
          fixtureServerPath,
          '--tag',
          label,
          '--ignore-eof',
          '--pid-file',
          pidFile,
          '--child-pid-file',
          childPidFile,
        ],
      },
      pidFile,
      childPidFile,
    };
  }

  const sDisable = makeStubbornServer('to-disable');
  const sRemove = makeStubbornServer('to-remove');
  const sClose = makeStubbornServer('to-close');
  saveMcpServer(base, 'to-disable', sDisable.config);
  saveMcpServer(base, 'to-remove', sRemove.config);
  saveMcpServer(base, 'to-close', sClose.config);

  const hub = createMcpHub(base, {
    eager: true,
    watch: false,
    upstreamOptions: { closeGraceMs: 150 },
  });
  t.after(() => hub.close());

  await waitUntil(
    () => hub.getOffer().length === 3 && hub.getOffer().every((item) => item.state === 'ready'),
    'all 3 tree upstreams ready',
  );
  const { baseUrl } = await bridgeHubViaCarrier(t, hub);

  // Verify the `.cmd` wrapper actually serves tool calls end-to-end.
  const client = new ClientV2(
    { name: 'cmd-client', version: '1.0.0' },
    { versionNegotiation: { mode: 'auto' } },
  );
  await client.connect(new HttpClientV2(new URL(`${baseUrl}/mcp/to-disable`)));
  t.after(() => client.close());
  const callRes = JSON.parse(
    (await client.callTool({ name: 'count', arguments: {} })).content[0].text,
  );
  assert.equal(callRes.tag, 'to-disable');
  assert.equal(callRes.count, 1);

  const readPids = (spec) => ({
    nodePid: Number(readFileSync(spec.pidFile, 'utf8').trim().split(/\r?\n/).at(-1)),
    childPid: Number(readFileSync(spec.childPidFile, 'utf8').trim()),
  });

  await waitUntil(
    () =>
      existsSync(sDisable.childPidFile) &&
      existsSync(sRemove.childPidFile) &&
      existsSync(sClose.childPidFile),
    'grandchild PID files written',
  );
  const pDisable = readPids(sDisable);
  const pRemove = readPids(sRemove);
  const pClose = readPids(sClose);
  assert.equal(isPidAlive(pDisable.nodePid), true);
  assert.equal(isPidAlive(pDisable.childPid), true);

  // 1) Disable reaps node + grandchild.
  setMcpServerEnabled(base, 'to-disable', false);
  hub.reload();
  await waitUntil(
    () => !isPidAlive(pDisable.nodePid) && !isPidAlive(pDisable.childPid),
    'disabled process tree reaped',
  );

  // 2) Remove reaps node + grandchild.
  removeMcpServer(base, 'to-remove');
  hub.reload();
  await waitUntil(
    () => !isPidAlive(pRemove.nodePid) && !isPidAlive(pRemove.childPid),
    'removed process tree reaped',
  );

  // 3) Hub close reaps remaining node + grandchild.
  await hub.close();
  await waitUntil(
    () => !isPidAlive(pClose.nodePid) && !isPidAlive(pClose.childPid),
    'hub close process tree reaped',
  );
});

test('acquireMcpHub shares one process-wide singleton, upgrades eager mode, and closes on last release', async (t) => {
  const base = makeDir(t);
  const pidFile = join(base, 'shared.pid');
  saveMcpServer(base, 'shared', {
    type: 'stdio',
    command: process.execPath,
    args: [fixtureServerPath, '--pid-file', pidFile],
  });

  const first = acquireMcpHub(base, { eager: false, watch: false });
  t.after(() => first.release());
  assert.equal(first.hub.eager, false);
  await delay(80);
  assert.equal(existsSync(pidFile), false);

  const second = acquireMcpHub(base, { eager: true, watch: false });
  t.after(() => second.release());
  assert.equal(second.hub, first.hub);
  assert.equal(first.hub.eager, true);

  await waitUntil(
    () => first.hub.getOffer()[0]?.state === 'ready',
    'upgraded hub started upstream',
  );
  const pid = Number(readFileSync(pidFile, 'utf8').trim());
  assert.equal(isPidAlive(pid), true);

  // Releasing the first holder keeps the shared hub and upstream running.
  await first.release();
  await delay(80);
  assert.equal(isPidAlive(pid), true);

  // Releasing the final holder closes the hub and reaps the upstream.
  await second.release();
  await waitUntil(() => !isPidAlive(pid), 'singleton upstream exited on final release');
});

test('stuck upstream waits once up to readyTimeout, fails fast afterwards, and recovers once ready', async (t) => {
  const base = makeDir(t, 'mcp-stuck-');
  const waitFile = join(base, 'release-init.flag');
  const readyTimeoutMs = 400;

  saveMcpServer(base, 'slow-start', {
    type: 'stdio',
    command: process.execPath,
    args: [fixtureServerPath, '--tag', 'slow-start', '--wait-file', waitFile],
  });
  saveMcpServer(base, 'broken-wait', {
    type: 'http',
    url: 'http://127.0.0.1:1/mcp',
  });

  const hub = createMcpHub(base, {
    eager: true,
    watch: false,
    readyTimeoutMs,
    upstreamOptions: {
      probeTimeoutMs: 600,
      connectTimeoutMs: 8000,
      reconnectBaseMs: 2500,
    },
  });
  t.after(() => hub.close());

  const { baseUrl } = await bridgeHubViaCarrier(t, hub);

  // Two overlapping requests during initial startup share the same `readyTimeoutMs` deadline
  // instead of waiting `readyTimeoutMs` each (no 2x 5s = 10s stall).
  const t0 = Date.now();
  const req1Promise = fetch(`${baseUrl}/mcp/slow-start`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });
  await delay(150);
  const req2Promise = fetch(`${baseUrl}/mcp/slow-start`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }),
  });
  const [res1, res2] = await Promise.all([req1Promise, req2Promise]);
  const firstBatchMs = Date.now() - t0;
  assert.equal(res1.status, 503);
  assert.equal(res2.status, 503);
  assert.ok(
    firstBatchMs < readyTimeoutMs * 2 + 250,
    `Overlapping initial requests should share one deadline, took ${firstBatchMs}ms`,
  );

  // Subsequent requests after the deadline elapsed must fail immediately (0ms wait), not block again.
  const tFast = Date.now();
  const res3 = await fetch(`${baseUrl}/mcp/slow-start`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/list' }),
  });
  const fastMs = Date.now() - tFast;
  assert.equal(res3.status, 503);
  assert.ok(fastMs < 200, `Post-timeout request should fail immediately, took ${fastMs}ms`);

  // An upstream sitting in `error` waiting for backoff reconnect also fails immediately.
  await waitUntil(
    () => hub.getOffer().find((item) => item.name === 'broken-wait')?.state === 'error',
    'broken-wait entered error state',
  );
  const tErr = Date.now();
  const errRes = await fetch(`${baseUrl}/mcp/broken-wait`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/list' }),
  });
  const errFastMs = Date.now() - tErr;
  assert.equal(errRes.status, 503);
  assert.ok(errFastMs < 200, `Error-state upstream should fail immediately, took ${errFastMs}ms`);

  // Once the slow upstream finally completes initialization (e.g. npx finished downloading),
  // subsequent calls succeed normally.
  writeFileSync(waitFile, 'go\n');
  await waitUntil(
    () => hub.getOffer().find((item) => item.name === 'slow-start')?.state === 'ready',
    'slow-start recovered to ready',
  );

  const client = new ClientV2(
    { name: 'recovered-client', version: '1.0.0' },
    { versionNegotiation: { mode: 'auto' } },
  );
  await client.connect(new HttpClientV2(new URL(`${baseUrl}/mcp/slow-start`)));
  t.after(() => client.close());
  const out = JSON.parse((await client.callTool({ name: 'count', arguments: {} })).content[0].text);
  assert.equal(out.count, 1);
  assert.equal(out.tag, 'slow-start');
});

test('startup failures report concise localized messages, decode GBK stderr, and hide SDK probe noise', async (t) => {
  // Pure unit checks for stderr decoding (with explicit code pages) and command lookup.
  assert.equal(
    decodeStderrBytes(Buffer.from('正常的 UTF-8 输出', 'utf8'), { codePage: 936 }),
    '正常的 UTF-8 输出',
  );
  // GBK bytes for "系统找不到指定的路径"
  const gbkBytes = Buffer.from([
    0xcf, 0xb5, 0xcd, 0xb3, 0xd5, 0xd2, 0xb2, 0xbb, 0xb5, 0xbd, 0xd6, 0xb8, 0xb6, 0xa8, 0xb5, 0xc4,
    0xc2, 0xb7, 0xbe, 0xb6,
  ]);
  assert.equal(decodeStderrBytes(gbkBytes, { codePage: 936 }), '系统找不到指定的路径');
  // Under codePage 437 / 1252, invalid-UTF-8 bytes decode via single-byte Windows code page
  // rather than collapsing into UTF-8 replacement characters (`\uFFFD`).
  const decoded437 = decodeStderrBytes(gbkBytes, { codePage: 437 });
  assert.equal(decoded437.includes('\uFFFD'), false, 'CP437 decode must not emit UTF-8 U+FFFD');
  assert.equal(decoded437, new TextDecoder('windows-1252').decode(gbkBytes));
  assert.equal(
    decodeStderrBytes(Buffer.from([0x63, 0x61, 0x66, 0xe9]), { codePage: 1252 }),
    'café',
  );
  assert.equal(commandExists(process.execPath), true);
  assert.equal(commandExists('definitely-missing-ccdt-binary-xyz-99999'), false);

  const base = makeDir(t, 'mcp-err-');
  const missingCmd = join(base, 'nope', 'missing.exe');
  const missingCwd = join(base, 'no-such-dir');

  saveMcpServer(base, 'missing-cmd', {
    type: 'stdio',
    command: missingCmd,
  });
  saveMcpServer(base, 'missing-cwd', {
    type: 'stdio',
    command: process.execPath,
    cwd: missingCwd,
  });
  saveMcpServer(base, 'crash-stderr', {
    type: 'stdio',
    command: process.execPath,
    args: [
      '-e',
      // Emit a first line, then a final line with GBK bytes ("系统错误: ") and a secret env value
      // before exiting during MCP initialization.
      `process.stderr.write('booting...\\n'); process.stderr.write(Buffer.concat([Buffer.from([0xcf,0xb5,0xcd,0xb3,0xb4,0xed,0xce,0xf3,0x3a,0x20]), Buffer.from(process.env.ERR_SECRET || ''), Buffer.from('\\n')])); process.exit(2);`,
    ],
    env: { ERR_SECRET: 'secret-stderr-val-77' },
  });
  saveMcpServer(base, 'crash-silent', {
    type: 'stdio',
    command: process.execPath,
    args: ['-e', 'process.exit(7)'],
  });

  t.after(() => followLanguage('zh-CN'));
  followLanguage('zh-CN');

  // Explicit codePage 936 verifies GBK stderr decoding independent of the CI host's OS locale.
  const hub = createMcpHub(base, {
    eager: true,
    watch: false,
    upstreamOptions: { reconnectBaseMs: 60_000, codePage: 936 },
  });
  t.after(() => hub.close());

  await waitUntil(
    () => hub.getOffer().length === 4 && hub.getOffer().every((item) => item.state === 'error'),
    'all broken upstreams entered error state',
  );

  const byName = (name) => hub.getOffer().find((item) => item.name === name);
  const missingErrZh = byName('missing-cmd').error;
  assert.equal(missingErrZh, `找不到命令：${missingCmd}`);
  assert.equal(byName('missing-cwd').error, `工作目录不存在：${missingCwd}`);

  const stderrErr = byName('crash-stderr').error;
  assert.equal(stderrErr.includes('secret-stderr-val-77'), false, 'stderr error must be sanitized');
  assert.equal(
    /version negotiation|server\/discover|probed in place/i.test(stderrErr),
    false,
    `SDK probe internals must not leak into error: ${stderrErr}`,
  );
  assert.match(
    stderrErr,
    /系统错误:/,
    `Expected decoded GBK stderr under CP936, got: ${stderrErr}`,
  );

  const silentErrZh = byName('crash-silent').error;
  assert.match(silentErrZh, /退出码 7/);
  assert.equal(/version negotiation|server\/discover/i.test(silentErrZh), false);

  // Switching language updates structured startup error phrases to English cleanly.
  followLanguage('en');
  assert.equal(byName('missing-cmd').error, `Command not found: ${missingCmd}`);
  assert.equal(byName('missing-cwd').error, `Working directory not found: ${missingCwd}`);
  assert.match(byName('crash-silent').error, /code 7/);

  // Explicit codePage 437 verifies the exact same raw bytes decode via CP437/Windows-1252 rather
  // than falling back to lossy UTF-8 (`\uFFFD`), while still redacting secrets.
  const base437 = makeDir(t, 'mcp-err-437-');
  saveMcpServer(base437, 'crash-437', {
    type: 'stdio',
    command: process.execPath,
    args: [
      '-e',
      `process.stderr.write(Buffer.concat([Buffer.from([0xcf,0xb5,0xcd,0xb3,0xb4,0xed,0xce,0xf3,0x3a,0x20]), Buffer.from(process.env.ERR_SECRET || ''), Buffer.from('\\n')])); process.exit(2);`,
    ],
    env: { ERR_SECRET: 'secret-stderr-val-77' },
  });
  const hub437 = createMcpHub(base437, {
    eager: true,
    watch: false,
    upstreamOptions: { reconnectBaseMs: 60_000, codePage: 437 },
  });
  t.after(() => hub437.close());
  await waitUntil(
    () => hub437.getOffer().some((item) => item.name === 'crash-437' && item.state === 'error'),
    'cp437 upstream entered error state',
  );
  const stderr437 = hub437.getOffer().find((item) => item.name === 'crash-437').error;
  assert.equal(
    stderr437.includes('\uFFFD'),
    false,
    `CP437 must not emit UTF-8 U+FFFD: ${stderr437}`,
  );
  assert.equal(stderr437.includes('secret-stderr-val-77'), false);
  assert.match(stderr437, /ÏµÍ³´íÎó:/);
});

test('coalesced stdio progress notifications and terminal result in one stdout chunk are all delivered to v2 clients', async (t) => {
  const base = makeDir(t, 'mcp-progress-burst-');
  const burstServerPath = join(base, 'burst-server.mjs');
  writeFileSync(
    burstServerPath,
    [
      "let buf = '';",
      "process.stdin.setEncoding('utf8');",
      "process.stdin.on('data', (chunk) => {",
      '  buf += chunk;',
      "  const lines = buf.split('\\n');",
      '  buf = lines.pop();',
      '  for (const line of lines) {',
      '    if (!line.trim()) continue;',
      '    const msg = JSON.parse(line);',
      "    if (msg.method === 'server/discover') {",
      "      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } }) + '\\n');",
      "    } else if (msg.method === 'initialize') {",
      "      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'burst', version: '1.0.0' } } }) + '\\n');",
      "    } else if (msg.method === 'tools/list') {",
      "      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'burst', inputSchema: { type: 'object', properties: {} } }] } }) + '\\n');",
      "    } else if (msg.method === 'tools/call') {",
      '      const token = msg.params?._meta?.progressToken;',
      '      const frames = [',
      "        ...(token !== undefined ? [JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken: token, progress: 1, total: 2, message: 'halfway' } }), JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken: token, progress: 2, total: 2, message: 'done' } })] : []),",
      "        JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'burst-ok' }] } }),",
      "      ].join('\\n') + '\\n';",
      '      process.stdout.write(frames);',
      '    }',
      '  }',
      '});',
    ].join('\n'),
  );

  saveMcpServer(base, 'burst-srv', {
    type: 'stdio',
    command: process.execPath,
    args: [burstServerPath],
  });

  const hub = createMcpHub(base, { eager: true, watch: false });
  t.after(() => hub.close());

  await waitUntil(
    () => hub.getOffer().some((item) => item.name === 'burst-srv' && item.state === 'ready'),
    'burst stdio server ready',
  );

  const { baseUrl } = await bridgeHubViaCarrier(t, hub);
  const v2Client = new ClientV2(
    { name: 'v2-burst-check', version: '1.0.0' },
    { versionNegotiation: { mode: 'auto' } },
  );
  await v2Client.connect(new HttpClientV2(new URL(`${baseUrl}/mcp/burst-srv`)));
  t.after(() => v2Client.close());

  for (let i = 0; i < 5; i++) {
    const progress = [];
    const res = await v2Client.request(
      { method: 'tools/call', params: { name: 'burst', arguments: {} } },
      ResultSchemaV2,
      { onprogress: (item) => progress.push(item) },
    );
    assert.equal(res.content[0].text, 'burst-ok');
    assert.deepEqual(
      progress.map((item) => item.message),
      ['halfway', 'done'],
      `iteration ${i}: all coalesced progress notifications must arrive before result`,
    );
  }
});

test('Rolldown bundles mcp-hub and MCP SDK v2 into a standalone ESM file cleanly', async (t) => {
  const outDir = makeDir(t, 'mcp-bundle-');
  await viteBuild({
    configFile: false,
    root: repoRoot,
    logLevel: 'silent',
    define: { 'process.platform': JSON.stringify(process.platform) },
    ssr: { noExternal: true },
    build: {
      ssr: true,
      target: 'node24',
      outDir,
      emptyOutDir: true,
      rolldownOptions: {
        input: join(repoRoot, 'apps/desktop/electron/mcp-hub.mjs'),
        external: [
          ...builtinModules,
          ...builtinModules.map((name) => `node:${name}`),
          'bufferutil',
          'utf-8-validate',
        ],
        output: { format: 'es', entryFileNames: 'mcp-hub.bundle.mjs', codeSplitting: false },
      },
    },
  });

  const bundled = await import(pathToFileURL(join(outDir, 'mcp-hub.bundle.mjs')).href);
  assert.equal(typeof bundled.createMcpHub, 'function');
  assert.equal(typeof bundled.acquireMcpHub, 'function');
  const emptyBase = makeDir(t, 'mcp-bundled-empty-');
  const hub = bundled.createMcpHub(emptyBase, { watch: false });
  try {
    assert.equal(hub.listening, false);
    assert.deepEqual(hub.getOffer(), []);
  } finally {
    await hub.close();
  }
});
