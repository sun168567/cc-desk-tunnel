import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { WebSocket, WebSocketServer } from 'ws';
import { PROTOCOL_VERSION, TUNNEL_TARGETS, serverMessageSchema } from '@cc-desk-tunnel/protocol';
import type { ServerMessage } from '@cc-desk-tunnel/protocol';
import { take, until } from './fixtures/wait.ts';
import { createI18n, phrase, wordsText } from '@cc-desk-tunnel/i18n';
import { readNativeStatus, runClaude, sdkMcpOptions } from '../src/claude.ts';
import type { ClaudeRun } from '../src/claude.ts';
import {
  MAX_CC_MCP_NAME,
  MCP_ROOT_HEADER,
  MCP_SESSION_HEADER,
  ccMcpServerName,
  failedInjectedMcps,
  removeTerminalMcpConfig,
  resolveSessionMcp,
  sessionMcpServers,
  trackMcpFailures,
  writeTerminalMcpConfig,
} from '../src/mcp.ts';
import { DatabaseSync } from 'node:sqlite';
import { SessionStore } from '../src/store.ts';
import { sessionPrompt } from '../src/session-prompt.ts';
import { createProxyServer } from '../src/server.ts';
import { NativeInput } from '../src/native-input.ts';
import { Door, Tunnel } from '../src/tunnel.ts';

function activeListenCount(): number {
  const handles =
    (process as unknown as { _getActiveHandles?: () => unknown[] })._getActiveHandles?.() ?? [];
  return handles.filter(
    (handle) =>
      handle &&
      typeof handle === 'object' &&
      'listening' in handle &&
      (handle as { listening?: boolean }).listening === true,
  ).length;
}

test('store.mcpKey persists stable ASCII device keys across renames, CJK names, and collisions', () => {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-keys-'));
  let store: SessionStore | undefined;
  let reopened: SessionStore | undefined;
  try {
    store = new SessionStore(dir);
    const d1 = { id: 'a1b2c3d4-1111-4111-8111-111111111111', name: 'Work Laptop' };
    const d2 = { id: 'b2c3d4e5-2222-4222-8222-222222222222', name: '书房电脑' };
    const d3 = { id: 'c3d4e5f6-3333-4333-8333-333333333333', name: 'Work Laptop' };
    const d4 = { id: 'd4e5f607-4444-4444-8444-444444444444', name: '书房 MacBook Pro 2025 Ultra' };

    const k1 = store.mcpKey(d1);
    const k2 = store.mcpKey(d2);
    const k3 = store.mcpKey(d3);
    const k4 = store.mcpKey(d4);

    assert.equal(k1, 'work-laptop');
    assert.equal(k2, 'pc-b2c3d4');
    assert.equal(k3, 'work-lapt-c3d4e5');
    assert.equal(k4, 'macbook-pro-2025');
    for (const key of [k1, k2, k3, k4]) {
      assert.match(key, /^[a-z0-9][a-z0-9-]{0,15}$/);
      assert.equal(key.includes('__'), false);
    }
    assert.equal(new Set([k1, k2, k3, k4]).size, 4);

    // Renaming the device never mutates its persisted key; reopening the store returns the exact same key.
    store.named({ ...d1, name: 'Completely Different Name' });
    assert.equal(store.mcpKey({ ...d1, name: 'Completely Different Name' }), 'work-laptop');
    store.close();
    store = undefined;

    // Pre-existing legacy keys in `device_mcp_keys` (e.g. raw 6-hex before the `pc-` prefix) stay stable.
    const legacyId = 'e5f60718-5555-4555-8555-555555555555';
    const rawDb = new DatabaseSync(join(dir, 'sessions.sqlite'));
    rawDb
      .prepare('INSERT INTO device_mcp_keys (device_id, mcp_key) VALUES (?, ?)')
      .run(legacyId, 'e5f607');
    rawDb.close();

    reopened = new SessionStore(dir);
    assert.equal(reopened.mcpKey({ ...d1, name: 'Renamed Again' }), 'work-laptop');
    assert.equal(reopened.mcpKey({ ...d2, name: 'Another Chinese Name' }), 'pc-b2c3d4');
    assert.equal(reopened.mcpKey({ ...d3, name: 'Work Laptop' }), 'work-lapt-c3d4e5');
    assert.equal(reopened.mcpKey({ id: legacyId, name: '老设备' }), 'e5f607');
  } finally {
    store?.close();
    reopened?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ccMcpServerName enforces ASCII charset, forbids __, and caps length at 60 with stable hash', () => {
  assert.equal(ccMcpServerName('work-pc', 'playwright'), 'work-pc-playwright');
  assert.throws(() => ccMcpServerName('work__pc', 'demo'), /Invalid device MCP key/);
  assert.throws(() => ccMcpServerName('work-pc', 'bad__name'), /Invalid MCP server name/);

  const longDevice = 'workstation-home'; // 16 chars
  const longMcp = 'a'.repeat(48); // 48 chars -> combined 65 > 60
  const nameA = ccMcpServerName(longDevice, longMcp);
  const nameB = ccMcpServerName(longDevice, longMcp);
  const nameOther = ccMcpServerName(longDevice, `${'a'.repeat(47)}b`);
  assert.equal(nameA, nameB);
  assert.notEqual(nameA, nameOther);
  assert.ok(nameA.length <= MAX_CC_MCP_NAME);
  assert.match(nameA, /^workstation-home-a+-[a-f0-9]{4}$/);
  assert.equal(nameA.includes('__'), false);
});

test('sessionMcpServers, resolveSessionMcp, and terminal .mcp.json handle device vs server sessions', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-config-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // Server-local sessions never receive device MCPs.
  const serverResult = resolveSessionMcp({
    deviceId: 'server-id',
    serverDeviceId: 'server-id',
    door: {
      mcpPort: 45123,
      mcps: () => [{ name: 'demo', transport: 'stdio', state: 'ready', tools: 3 }],
    },
    getDeviceKey: () => 'server',
    projectPath: '/srv/project',
  });
  assert.equal(serverResult, undefined);

  // Enabled device MCPs are injected regardless of current state (idle, error, connecting, ready),
  // and only from the session's own device (never from another device's door or when away).
  const doors = new Map([
    [
      'dev-1',
      {
        mcpPort: 45123,
        mcps: () => [
          { name: 'playwright', transport: 'stdio' as const, state: 'idle' as const },
          {
            name: 'figma',
            transport: 'http' as const,
            state: 'error' as const,
            error: 'offline',
          },
        ],
      },
    ],
    [
      'dev-2',
      {
        mcpPort: 45124,
        mcps: () => [
          { name: 'other-only', transport: 'stdio' as const, state: 'ready' as const, tools: 1 },
        ],
      },
    ],
  ]);
  const deviceResult = resolveSessionMcp({
    deviceId: 'dev-1',
    serverDeviceId: 'server-id',
    door: doors.get('dev-1'),
    getDeviceKey: () => 'work',
    projectPath: 'C:\\Users\\me\\proj',
    sessionId: '5f0c2a8e-7d1b-4c3a-9e6f-0a1b2c3d4e5f',
  });
  assert.ok(deviceResult);
  assert.deepEqual(Object.keys(deviceResult.servers).sort(), ['work-figma', 'work-playwright']);
  assert.equal(deviceResult.servers['work-playwright']!.type, 'http');
  assert.equal(
    deviceResult.servers['work-playwright']!.url,
    'http://127.0.0.1:45123/mcp/playwright',
  );
  const encodedRoot = deviceResult.servers['work-playwright']!.headers?.[MCP_ROOT_HEADER];
  assert.ok(encodedRoot);
  assert.equal(Buffer.from(encodedRoot, 'base64url').toString('utf8'), 'C:\\Users\\me\\proj');
  // Which conversation each request comes from, for the computer's MCP servers (its built-in browser).
  for (const server of Object.values(deviceResult.servers))
    assert.equal(server.headers?.[MCP_SESSION_HEADER], '5f0c2a8e-7d1b-4c3a-9e6f-0a1b2c3d4e5f');
  assert.equal(
    sessionMcpServers({ deviceKey: 'work', mcpPort: 45123, mcps: doors.get('dev-2')!.mcps() })
      .servers['work-other-only']!.headers,
    undefined,
  );
  assert.equal(deviceResult.displayNames['work-playwright'], 'playwright');
  assert.equal('strictMcpConfig' in deviceResult.servers['work-playwright']!, false);
  assert.equal(
    resolveSessionMcp({
      deviceId: 'dev-away',
      serverDeviceId: 'server-id',
      door: { mcpPort: 45125, mcps: () => [] },
      getDeviceKey: () => 'away',
      projectPath: 'C:\\Users\\me\\proj',
    }),
    undefined,
  );

  // Empty MCP list writes nothing; non-empty writes `{ mcpServers }` and cleans up cleanly.
  const emptyPath = join(dir, 'terminals', 'empty.mcp.json');
  assert.equal(
    writeTerminalMcpConfig(
      emptyPath,
      sessionMcpServers({ deviceKey: 'work', mcpPort: 45123, mcps: [] }).servers,
    ),
    false,
  );
  assert.equal(existsSync(emptyPath), false);

  const cfgPath = join(dir, 'terminals', 'term1.mcp.json');
  assert.equal(writeTerminalMcpConfig(cfgPath, deviceResult.servers), true);
  assert.equal(existsSync(cfgPath), true);
  if (process.platform !== 'win32') {
    assert.equal(statSync(cfgPath).mode & 0o777, 0o600);
  }
  const parsed = JSON.parse(readFileSync(cfgPath, 'utf8'));
  assert.deepEqual(parsed, { mcpServers: deviceResult.servers });
  removeTerminalMcpConfig(cfgPath);
  assert.equal(existsSync(cfgPath), false);
});

test('failedInjectedMcps and trackMcpFailures deduplicate notices across turns and render zh-CN / en', () => {
  const injected = sessionMcpServers({
    deviceKey: 'work',
    mcpPort: 41234,
    mcps: [
      { name: 'playwright', transport: 'stdio', state: 'ready', tools: 2 },
      { name: 'figma', transport: 'http', state: 'ready', tools: 1 },
    ],
  });
  const reported = [
    { name: 'server-builtin', status: 'failed' },
    { name: 'work-playwright', status: 'failed' },
    { name: 'work-figma', status: 'pending' },
  ];
  const failed1 = failedInjectedMcps(reported, injected.servers, injected.displayNames);
  assert.deepEqual(failed1, ['playwright']);

  const state = new Map<string, string>();
  assert.deepEqual(trackMcpFailures(state, 's1', failed1), ['playwright']);
  // Same failure on next turn is suppressed.
  assert.equal(trackMcpFailures(state, 's1', ['playwright']), undefined);
  // Changed failure set notifies again.
  assert.deepEqual(trackMcpFailures(state, 's1', ['figma', 'playwright']), ['figma', 'playwright']);
  // Recovery clears stored state without emitting a failure notice.
  assert.equal(trackMcpFailures(state, 's1', []), undefined);
  // Failing again after recovery notifies once more.
  assert.deepEqual(trackMcpFailures(state, 's1', ['playwright']), ['playwright']);

  const notice = phrase('service:notice.mcpFailed', { names: ['figma', 'playwright'] });
  const zh = createI18n('zh-CN');
  const en = createI18n('en');
  assert.equal(wordsText(zh.t, notice), '会话所在电脑的 MCP 没连上：figma、playwright。');
  assert.equal(
    wordsText(en.t, notice),
    "MCP on this session's computer didn't connect: figma and playwright.",
  );
});

test('session MCPs keep their own routes and coexist with colliding device MCP names', () => {
  const registration = {
    registrationId: randomUUID(),
    mcpPort: 45124,
    servers: ['demo', 'a'.repeat(48)],
  };
  const device = {
    deviceId: 'device',
    serverDeviceId: 'server',
    door: {
      mcpPort: 45123,
      mcps: () => [
        { name: 'demo', transport: 'stdio' as const, state: 'ready' as const },
        { name: '2-demo', transport: 'http' as const, state: 'idle' as const },
      ],
    },
    getDeviceKey: () => 'acp',
    projectPath: '/work/project',
  };
  const merged = resolveSessionMcp({ ...device, registration });
  assert.ok(merged);
  assert.deepEqual(merged.servers['acp-demo'], {
    type: 'http',
    url: 'http://127.0.0.1:45123/mcp/demo',
    headers: { [MCP_ROOT_HEADER]: Buffer.from(device.projectPath).toString('base64url') },
  });
  assert.deepEqual(merged.servers['acp-3-demo'], {
    type: 'http',
    url: `http://127.0.0.1:45124/mcp/session/${registration.registrationId}/demo`,
  });
  assert.equal(merged.displayNames['acp-3-demo'], 'demo');
  assert.equal(Object.keys(merged.servers).length, 4);
  assert.equal(resolveSessionMcp({ ...device, deviceId: 'server', registration }), undefined);
  assert.deepEqual(Object.keys(resolveSessionMcp(device)!.servers), ['acp-demo', 'acp-2-demo']);
  const sessionOnly = resolveSessionMcp({
    ...device,
    door: { mcpPort: 45123, mcps: () => [] },
    registration,
  });
  assert.equal(Object.keys(sessionOnly!.servers).length, 2);
  const replaced = resolveSessionMcp({
    ...device,
    registration: { ...registration, registrationId: randomUUID() },
  });
  assert.notEqual(replaced?.servers['acp-3-demo']?.url, merged.servers['acp-3-demo']?.url);
});

test('end-to-end MCP tunnel: zero-port McpHub -> openCarrier -> Tunnel -> Door.mcpPort survives reconnect', async () => {
  const cleanups: (() => Promise<void> | void)[] = [];
  const cleanup = (fn: () => Promise<void> | void) => cleanups.push(fn);
  try {
    const { saveMcpServer } = (await import(
      new URL('../../desktop/electron/mcp-config.mjs', import.meta.url).href
    )) as {
      saveMcpServer: (base: string, name: string, server: Record<string, unknown>) => void;
    };
    const { createMcpHub } = (await import(
      new URL('../../desktop/electron/mcp-hub.mjs', import.meta.url).href
    )) as {
      createMcpHub: (
        base: string,
        options?: Record<string, unknown>,
      ) => {
        accept: (stream: unknown) => void;
        hasEnabled: () => boolean;
        getOffer: () => {
          name: string;
          transport: 'stdio' | 'http' | 'sse';
          state: string;
          tools?: number;
        }[];
        close: () => Promise<void>;
      };
    };
    const { openCarrier } = (await import(
      new URL('../../desktop/electron/tunnel-carrier.mjs', import.meta.url).href
    )) as {
      openCarrier: (
        offer: { connectionId: string; secret: string },
        reach: (authority: string) => { accept: (stream: unknown) => void } | undefined,
        dial: () => Promise<WebSocket>,
        fail: (error: unknown) => void,
      ) => { close: () => void };
    };

    const fixtureServerPath = fileURLToPath(
      new URL('../../desktop/test-main/fixtures/mcp-test-server.mjs', import.meta.url),
    );
    const base = mkdtempSync(join(tmpdir(), 'e2e-mcp-hub-'));
    const serverDir = mkdtempSync(join(tmpdir(), 'e2e-mcp-srv-'));
    const projectDir = mkdtempSync(join(tmpdir(), 'e2e-mcp-proj-'));
    cleanup(() => {
      rmSync(base, { recursive: true, force: true });
      rmSync(serverDir, { recursive: true, force: true });
      rmSync(projectDir, { recursive: true, force: true });
    });

    saveMcpServer(base, 'demo', {
      type: 'stdio',
      command: process.execPath,
      args: [fixtureServerPath, '--tag', 'e2e'],
    });

    // Verify McpHub opens zero listening ports on the device.
    const listenersBefore = activeListenCount();
    const hub = createMcpHub(base, { eager: true, watch: false });
    cleanup(() => hub.close());
    assert.equal(activeListenCount(), listenersBefore);

    // Wait for stdio upstream to become ready.
    await until(() => hub.getOffer()[0]?.state === 'ready', 'the stdio server to be ready');
    assert.equal(activeListenCount(), listenersBefore);

    // Start a WebSocket relay endpoint representing the server's carrier WebSocket route.
    const httpServer = createServer();
    const wss = new WebSocketServer({ server: httpServer });
    let pendingTunnel: Tunnel | undefined;
    wss.on('connection', (ws) => {
      ws.once('message', () => {
        pendingTunnel?.attachCarrier(ws);
      });
    });
    httpServer.listen(0, '127.0.0.1');
    await once(httpServer, 'listening');
    const wsUrl = `ws://127.0.0.1:${(httpServer.address() as AddressInfo).port}`;
    cleanup(async () => {
      for (const c of wss.clients) c.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      httpServer.closeAllConnections?.();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    });

    const store = new SessionStore(serverDir);
    cleanup(() => store.close());
    const device = { id: randomUUID(), name: 'Studio PC' };
    const door = new Door({ holdMs: 2000, mcpHoldMs: 500 }, serverDir, device.id);
    await door.start();
    cleanup(() => door.close());
    const fixedMcpPort = door.mcpPort;
    assert.ok(fixedMcpPort > 0);

    async function attachNewTunnel() {
      const tunnel = new Tunnel({ pairMs: 2000 }, serverDir, randomUUID(), () => {});
      const offer = await tunnel.start();
      tunnel.credentials = {
        type: 'tunnel.credentials',
        connectionId: offer.connectionId,
        username: 'u',
        privateKey: 'k',
        hostPublicKey: 'ssh-ed25519 AAAA',
        shells: ['pwsh'],
      };
      tunnel.mcps = [{ name: 'demo', transport: 'stdio', state: 'ready', tools: 9 }];
      pendingTunnel = tunnel;
      const carrier = openCarrier(
        offer,
        (authority) =>
          authority === TUNNEL_TARGETS.mcp && hub.hasEnabled()
            ? { accept: (stream) => hub.accept(stream) }
            : undefined,
        async () => {
          const ws = new WebSocket(wsUrl);
          await once(ws, 'open');
          return ws;
        },
        () => {},
      );
      door.use(tunnel);
      const link = {
        tunnel,
        close: async () => {
          carrier.close();
          await tunnel.close();
        },
      };
      cleanup(() => link.close());
      return link;
    }

    const link1 = await attachNewTunnel();

    const injection = sessionMcpServers({
      deviceKey: store.mcpKey(device),
      mcpPort: door.mcpPort,
      mcps: door.mcps(),
      projectPath: projectDir,
    });
    const ccName = Object.keys(injection.servers)[0]!;
    assert.equal(ccName, 'studio-pc-demo');
    const httpConfig = injection.servers[ccName]!;
    assert.equal(httpConfig.url, `http://127.0.0.1:${fixedMcpPort}/mcp/demo`);

    // Connect a real MCP v2 Client (2026-07-28 auto negotiation, matching Claude CLI 2.1.321) straight to
    // the server's Door.mcpPort using the injected URL & headers.
    const client = new Client(
      { name: 'e2e-cc', version: '1.0.0' },
      { versionNegotiation: { mode: 'auto' } },
    );
    const transport = new StreamableHTTPClientTransport(new URL(httpConfig.url), {
      requestInit: { headers: httpConfig.headers },
    });
    await client.connect(transport);
    cleanup(() => client.close().catch(() => {}));

    // 1) tools/list preserves metadata and unknown fields end-to-end (use loose schema to inspect wire JSON).
    const loose = z.looseObject({});
    const listed = (await client.request(
      { method: 'tools/list', params: {} },
      loose,
    )) as unknown as {
      tools: Record<string, unknown>[];
      _meta?: Record<string, unknown>;
    };
    const richTool = listed.tools.find((tool) => tool.name === 'rich');
    assert.ok(richTool);
    assert.deepEqual(richTool._meta, { toolTag: 'keep-tool-meta' });
    assert.equal(richTool.xCustomToolField, 'extra-tool-val');
    assert.equal(listed._meta?.listMeta, 'keep-list-meta');

    // 2) tools/call preserves image, resource_link, structuredContent, _meta, and unknown fields.
    const rich = (await client.request(
      { method: 'tools/call', params: { name: 'rich', arguments: {} } },
      loose,
    )) as Record<string, unknown>;
    const content = rich.content as Record<string, unknown>[];
    assert.equal(content[1]?.type, 'image');
    assert.equal(content[1]?.mimeType, 'image/png');
    assert.equal(content[2]?.type, 'resource_link');
    assert.deepEqual(rich.structuredContent, { tag: 'e2e', nested: { ok: true } });
    assert.equal(
      (rich._meta as Record<string, unknown> | undefined)?.resultMeta,
      'keep-result-meta',
    );
    assert.equal(rich.xCustomResultField, 'verbatim-extra');

    // 3) X-CCDT-Root header answers upstream roots/list with projectDir file:// URI.
    const rootsResult = (await client.callTool({ name: 'check_roots', arguments: {} })) as {
      content: { text: string }[];
    };
    const rootsPayload = JSON.parse(rootsResult.content[0]!.text) as { roots: { uri: string }[] };
    assert.ok(rootsPayload.roots.some((r) => r.uri === pathToFileURL(projectDir).href));

    // 4) Progress notifications flow end-to-end over Door.mcpPort -> Tunnel -> openCarrier -> McpHub.
    const progressEvents: number[] = [];
    await client.request(
      { method: 'tools/call', params: { name: 'slow', arguments: { ms: 160 } } },
      loose,
      {
        onprogress: (p) => progressEvents.push(p.progress),
      },
    );
    assert.ok(
      progressEvents.length >= 2,
      `expected >= 2 progress notifications, got ${progressEvents}`,
    );

    // 5) Request cancellation propagates promptly end-to-end to the upstream stdio process.
    const cancelAc = new AbortController();
    const slowCall = client.request(
      { method: 'tools/call', params: { name: 'slow', arguments: { ms: 5000 } } },
      loose,
      { signal: cancelAc.signal },
    );
    await delay(80);
    const cancelStarted = Date.now();
    cancelAc.abort();
    await assert.rejects(slowCall);
    let cancelCount = 0;
    while (Date.now() - cancelStarted < 2000) {
      const afterCancel = (await client.callTool({ name: 'stats', arguments: {} })) as {
        content: { text: string }[];
      };
      const statsAfterCancel = JSON.parse(afterCancel.content[0]!.text) as {
        cancelCount: number;
        pid: number;
      };
      cancelCount = statsAfterCancel.cancelCount;
      if (cancelCount >= 1) break;
      await delay(25);
    }
    assert.ok(cancelCount >= 1, 'expected upstream stdio process to receive cancellation promptly');

    // 6) Stateful call before disconnect -> disconnect Tunnel -> reconnect new Tunnel -> same Door.mcpPort & PID!
    const count1 = (await client.callTool({ name: 'count', arguments: {} })) as {
      content: { text: string }[];
    };
    const c1 = JSON.parse(count1.content[0]!.text) as { count: number; pid: number };
    assert.equal(c1.count, 1);

    door.use(undefined);
    await link1.close();
    // Let the HTTP client's idle keep-alive socket observe the closed connection before reconnecting.
    await delay(50);

    const link2 = await attachNewTunnel();
    assert.equal(door.mcpPort, fixedMcpPort);

    const count2 = (await client.callTool({ name: 'count', arguments: {} })) as {
      content: { text: string }[];
    };
    const c2 = JSON.parse(count2.content[0]!.text) as { count: number; pid: number };
    assert.equal(c2.count, 2);
    assert.equal(c2.pid, c1.pid);

    // 7) Request started while device is briefly away is held by Door.mcpPort and succeeds on reconnect.
    door.use(undefined);
    await link2.close();
    await delay(50);
    const heldCall = client.callTool({ name: 'count', arguments: {} }) as Promise<{
      content: { text: string }[];
    }>;
    await delay(80);
    await attachNewTunnel();
    const count3 = await heldCall;
    const c3 = JSON.parse(count3.content[0]!.text) as { count: number; pid: number };
    assert.equal(c3.count, 3);
    assert.equal(c3.pid, c1.pid);
  } finally {
    // LIFO teardown: close clients, tunnels, doors, hub, relay server before deleting temp directories.
    for (const fn of cleanups.reverse()) {
      try {
        await fn();
      } catch {}
    }
  }
});

// Minimal stream-json Claude CLI double that records startup arguments and live MCP updates.
function writeFakeClaudeCli(dir: string) {
  const cliPath = join(dir, 'fake-claude.mjs');
  const argvLogPath = join(dir, 'argv.jsonl');
  const mcpLogPath = join(dir, 'mcp.jsonl');
  writeFileSync(
    cliPath,
    `import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(argvLogPath)}, JSON.stringify(args) + '\\n');
const write = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  if (msg.type === 'control_request') {
    if (msg.request?.subtype === 'initialize') {
      write({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: msg.request_id,
          response: {
            commands: [],
            output_style: 'default',
            available_output_styles: ['default'],
            models: [],
            account: {},
          },
        },
      });
    } else if (msg.request?.subtype === 'mcp_set_servers') {
      const id = args.find((arg) => arg.startsWith('--session-id='))?.slice('--session-id='.length);
      appendFileSync(${JSON.stringify(mcpLogPath)}, JSON.stringify({ id, servers: msg.request.servers }) + '\\n');
      write({
        type: 'control_response',
        response: {
          subtype: 'success',
          request_id: msg.request_id,
          response: { added: [], removed: [], errors: {} },
        },
      });
    } else {
      write({
        type: 'control_response',
        response: {
          subtype: 'error',
          request_id: msg.request_id,
          error: 'unsupported',
        },
      });
    }
  }
});
rl.on('close', () => process.exit(0));
`,
    'utf8',
  );
  const readInvocations = (): string[][] =>
    existsSync(argvLogPath)
      ? readFileSync(argvLogPath, 'utf8')
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line) as string[])
      : [];
  return {
    cliPath,
    readInvocations,
    readMcpUpdates: (): { id: string; servers: Record<string, { url: string }> }[] =>
      existsSync(mcpLogPath)
        ? readFileSync(mcpLogPath, 'utf8')
            .trim()
            .split('\n')
            .filter(Boolean)
            .map((line) => JSON.parse(line))
        : [],
  };
}

function parseInjectedMcpConfig(argv: string[]) {
  assert.equal(argv.includes('--strict-mcp-config'), false);
  const idx = argv.indexOf('--mcp-config');
  if (idx < 0) return undefined;
  return JSON.parse(argv[idx + 1]!) as {
    mcpServers: Record<string, { type: string; url: string; headers?: Record<string, string> }>;
  };
}

test(
  'a running session receives MCP replacement and withdrawal, scoped to that session',
  { skip: process.platform !== 'linux' && 'The native adapter is Linux only' },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'mcp-session-run-'));
    const fake = writeFakeClaudeCli(dir);
    const token = `test-session-mcp-${randomUUID()}`;
    const server = createProxyServer({
      token,
      dataDir: join(dir, 'data'),
      reverseProxy: true,
      tunnel: { probe: async () => {} },
      claude: { executable: fake.cliPath },
      graceMs: 0,
      maxRuns: 4,
    });
    let cancelRuns: (() => Promise<void>) | undefined;
    t.after(async () => {
      try {
        await cancelRuns?.();
      } finally {
        try {
          await server.close();
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      }
    });
    const url = (await server.listen(0)).replace('http', 'ws') + '/ws';
    async function connect(deviceId: string, name: string, tunnel = false) {
      const socket = new WebSocket(url);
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
      send({ type: 'auth', token, protocolVersion: PROTOCOL_VERSION, deviceName: name, tunnel });
      send({ type: 'device', id: deviceId, platform: 'linux' });
      const ready = await next('ready');
      if (tunnel) {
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
      }
      return {
        socket,
        send,
        waitForClaude: (sessionId: string) =>
          take(
            messages,
            (message) =>
              message.type === 'session.event' &&
              message.event.sessionId === sessionId &&
              message.event.payload.type === 'native.capabilities',
            `Claude initialization for ${sessionId}`,
          ),
        async request(command: object) {
          const requestId = randomUUID();
          send({ ...command, requestId });
          const reply = await next('response');
          assert.equal(reply.requestId, requestId);
          assert.ok(reply.ok, reply.message);
          return reply;
        },
      };
    }

    const computer = await connect(randomUUID(), 'Work', true);
    const sessionIds: string[] = [];
    cancelRuns = async () => {
      for (const sessionId of sessionIds) {
        const run = server.store.get(sessionId).session.activeRun;
        if (run && computer.socket.readyState === WebSocket.OPEN)
          await computer.request({ type: 'run.cancel', sessionId, runId: run.id });
      }
      await until(
        () => sessionIds.every((id) => server.store.get(id).session.activeRun === null),
        'Claude runs to stop',
      );
    };
    computer.send({
      type: 'mcp.offer',
      servers: [{ name: 'demo', transport: 'stdio', state: 'idle' }],
    });
    const editorId = randomUUID();
    await connect(editorId, 'Editor', true);
    const editor = await connect(editorId, 'Editor');
    const session = async (title: string) => {
      const made = await computer.request({ type: 'session.create', title, projectPath: dir });
      assert.ok(made.sessionId);
      sessionIds.push(made.sessionId);
      return made.sessionId;
    };
    const scoped = await session('Scoped');
    const other = await session('Other');
    const first = randomUUID();
    const offer = (registrationId: string | undefined, servers: string[]) => ({
      type: 'session.mcp',
      sessionId: scoped,
      registrationId,
      servers,
    });
    await editor.request(offer(first, ['demo']));
    for (const sessionId of sessionIds)
      await computer.request({ type: 'message.send', sessionId, text: 'Run', scenario: 'chat' });

    await Promise.all(sessionIds.map(computer.waitForClaude));
    const startup = (id: string) => {
      const args = fake.readInvocations().find((args) => args.includes(`--session-id=${id}`));
      assert.ok(args, `Expected Agent SDK argv for ${id}`);
      const config = parseInjectedMcpConfig(args);
      assert.ok(config);
      return config.mcpServers;
    };
    const scopedConfig = startup(scoped);
    assert.deepEqual(Object.keys(scopedConfig).sort(), ['acp-demo', 'work-demo']);
    assert.match(scopedConfig['acp-demo']!.url, new RegExp(`/mcp/session/${first}/demo$`));
    assert.equal(scopedConfig['acp-demo']!.headers, undefined);
    assert.notEqual(
      new URL(scopedConfig['acp-demo']!.url).port,
      new URL(scopedConfig['work-demo']!.url).port,
    );
    // The computer's servers are the same for both, each request naming its own session.
    assert.equal(scopedConfig['work-demo']!.headers?.[MCP_SESSION_HEADER], scoped);
    assert.deepEqual(startup(other), {
      'work-demo': {
        ...scopedConfig['work-demo'],
        headers: { ...scopedConfig['work-demo']!.headers, [MCP_SESSION_HEADER]: other },
      },
    });

    const replacement = randomUUID();
    const current = await connect(editorId, 'Editor');
    await current.request(offer(replacement, ['demo']));
    const update = await until(() => fake.readMcpUpdates()[0], 'MCP replacement');
    assert.equal(update.id, scoped);
    assert.equal(update.servers['work-demo']?.url, scopedConfig['work-demo']?.url);
    assert.match(update.servers['acp-demo']!.url, new RegExp(`/mcp/session/${replacement}/demo$`));
    await editor.request(offer(first, []));
    const oldClosed = once(editor.socket, 'close');
    editor.socket.terminate();
    await oldClosed;
    assert.equal(fake.readMcpUpdates().length, 1);

    const closed = once(current.socket, 'close');
    current.socket.terminate();
    await closed;
    const withdrawal = await until(() => fake.readMcpUpdates()[1], 'MCP withdrawal');
    assert.deepEqual(withdrawal, {
      id: scoped,
      servers: { 'work-demo': scopedConfig['work-demo'] },
    });
    await cancelRuns();
    assert.deepEqual(fake.readMcpUpdates(), [update, withdrawal]);
  },
);

test(
  "a computer's commands go through its desktop client's channel while it is there, whichever connection came last",
  { skip: process.platform !== 'linux' && 'The native adapter is Linux only' },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'mcp-carrier-'));
    const fake = writeFakeClaudeCli(dir);
    const token = `test-carrier-${randomUUID()}`;
    const server = createProxyServer({
      token,
      dataDir: join(dir, 'data'),
      reverseProxy: true,
      tunnel: { probe: async () => {} },
      claude: { executable: fake.cliPath },
      graceMs: 0,
    });
    t.after(async () => {
      try {
        await server.close();
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
    const url = (await server.listen(0)).replace('http', 'ws') + '/ws';
    const deviceId = randomUUID();
    // A connection of the computer with a channel, offering one MCP server: the desktop client's with the built-in
    // browser, ccdt's (`ccdt online`, keeping a channel for its background services) with what the hub has.
    async function connect(offer: string, desktop: boolean) {
      const socket = new WebSocket(url);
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
      send({
        type: 'device',
        id: deviceId,
        platform: 'linux',
        ...(desktop ? { desktop: true } : {}),
      });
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
      send({ type: 'mcp.offer', servers: [{ name: offer, transport: 'stdio', state: 'ready' }] });
      // Answered in order on this connection: the computer as announced once its offer is taken.
      const requestId = randomUUID();
      send({ type: 'usage.summary', requestId });
      await take(messages, (message) => message.type === 'usage.summary', 'its own answer');
      return { socket, messages };
    }
    // The computer's MCP servers as the service announces them: those of the channel that carries its commands.
    const offered = (messages: ServerMessage[]) => {
      const devices = messages.findLast((message) => message.type === 'devices');
      const work =
        devices?.type === 'devices' ? devices.devices.find((d) => d.id === deviceId) : undefined;
      return work?.mcps?.map((mcp) => mcp.name).join(',') ?? '';
    };

    const desktop = await connect('browser', true);
    const online = await connect('demo', false);
    assert.equal(offered(online.messages), 'browser');

    // Without the desktop client its commands go through ccdt's channel; back again, the desktop client carries them.
    desktop.socket.close();
    await until(() => offered(online.messages) === 'demo', 'the channel of ccdt to take over');
    const again = await connect('browser', true);
    assert.equal(offered(again.messages), 'browser');
    await until(
      () => offered(online.messages) === 'browser',
      'ccdt to hear the desktop client carries again',
    );
    online.socket.close();
    again.socket.close();
  },
);

test(
  'concurrent MCP refreshes send replacement and withdrawal to the SDK in order',
  { skip: process.platform !== 'linux' && 'The native adapter is Linux only' },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'mcp-session-sdk-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const fake = writeFakeClaudeCli(dir);
    const id = randomUUID();
    const controller = new AbortController();
    const controls: ClaudeRun['controls'] = {};
    const started = runClaude(
      { executable: fake.cliPath },
      {
        sessionId: id,
        nativeRoot: id,
        projectPath: dir,
        permissionMode: 'default',
        input: new NativeInput(id, () => {}),
        dataDir: join(dir, 'data'),
        resume: false,
        signal: controller.signal,
        emit: () => {},
        approve: async () => ({ allowed: false }),
        waiting: () => {},
        turnEnded: () => {},
        controls,
      },
    );
    try {
      const refresh = await until(() => controls.setMcpServers, 'SDK MCP control');
      const first = {
        'acp-demo': { type: 'http' as const, url: 'http://127.0.0.1:1/mcp/session/a/demo' },
      };
      const second = {
        'acp-demo': { ...first['acp-demo'], url: 'http://127.0.0.1:1/mcp/session/b/demo' },
      };
      await Promise.all([refresh(first, {}), refresh(second, {}), refresh({}, {})]);
      assert.deepEqual(fake.readMcpUpdates(), [
        { id, servers: first },
        { id, servers: second },
        { id, servers: {} },
      ]);
    } finally {
      controller.abort();
      await started;
    }
  },
);

test('sdkMcpOptions passes device MCPs through Agent SDK without strictMcpConfig and readNativeStatus omits them', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-sdk-options-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const fake = writeFakeClaudeCli(dir);
  const injection = sessionMcpServers({
    deviceKey: 'studio',
    mcpPort: 41234,
    mcps: [
      { name: 'playwright', transport: 'stdio', state: 'error', error: 'booting' },
      { name: 'figma', transport: 'http', state: 'idle' },
    ],
    projectPath: 'D:\\work\\demo',
  });

  assert.deepEqual(sdkMcpOptions(undefined), {});
  assert.deepEqual(sdkMcpOptions({}), {});
  const optionFragment = sdkMcpOptions(injection.servers);
  assert.deepEqual(optionFragment, { mcpServers: injection.servers, mcpServersDelivery: 'argv' });
  assert.equal('strictMcpConfig' in optionFragment, false);

  // Verify the real Agent SDK serializes `sdkMcpOptions(...)` into `--mcp-config` without `--strict-mcp-config`.
  const runProbe = async (mcpServers?: typeof injection.servers) => {
    let release!: () => void;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    async function* prompt() {
      await hold;
    }
    const q = query({
      prompt: prompt() as never,
      options: {
        cwd: dir,
        pathToClaudeCodeExecutable: fake.cliPath,
        ...sdkMcpOptions(mcpServers),
      },
    });
    const drain = (async () => {
      for await (const _m of q) {
      }
    })().catch(() => {});
    try {
      await q.initializationResult();
    } finally {
      release();
      q.close();
      await drain;
    }
  };

  await runProbe(injection.servers);
  await runProbe(undefined);

  // `readNativeStatus` must never inject device MCP servers.
  const sessionId = randomUUID();
  await readNativeStatus(
    { executable: fake.cliPath },
    join(dir, 'data'),
    sessionId,
    sessionId,
    new AbortController().signal,
    { resume: false },
  );

  const calls = fake.readInvocations();
  assert.equal(calls.length, 3);
  assert.deepEqual(parseInjectedMcpConfig(calls[0]!), { mcpServers: injection.servers });
  assert.equal(parseInjectedMcpConfig(calls[1]!), undefined);
  assert.equal(parseInjectedMcpConfig(calls[2]!), undefined);
});

test('sessionPrompt maps device MCP prefix to computer name only when MCPs are injected', () => {
  const withoutMcp = sessionPrompt('D:\\work\\demo', 'sess-1', {
    platform: 'win32',
    shells: ['pwsh'],
  });
  assert.equal(withoutMcp.includes('start with `'), false);
  assert.match(withoutMcp, /ccdt mcp/);
  assert.match(withoutMcp, /for this service only, add --all-services/);

  const withMcp = sessionPrompt(
    'D:\\work\\demo',
    'sess-1',
    { platform: 'win32', shells: ['pwsh'] },
    undefined,
    { deviceKey: 'desktop-uud4btt', deviceName: 'DESKTOP-UUD4BTT' },
  );
  assert.ok(
    withMcp.includes('`desktop-uud4btt-`') && withMcp.includes('this computer (DESKTOP-UUD4BTT)'),
    `Expected MCP prefix-to-computer mapping in prompt:\n${withMcp}`,
  );
  assert.match(withMcp, /for this service only, add --all-services/);
});
