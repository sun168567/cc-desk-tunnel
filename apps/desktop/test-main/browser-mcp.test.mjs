import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { BrowserRefusal, cookieSites, protocolAccess } from '../electron/browser-agent.mjs';
import { resolveInput, siteOf } from '../electron/browser-host.mjs';
import {
  endpointOf,
  importCookies,
  readCookies,
  siteOfDomain,
  summarize,
} from '../electron/browser-import.mjs';
import { createBrowserMcp, frontMcpHub } from '../electron/browser-mcp.mjs';
import { cookieMatches, createBrowserSites, isLocalSite } from '../electron/browser-sites.mjs';
import { saveMcpServer } from '../electron/mcp-config.mjs';
import { createMcpHub } from '../electron/mcp-hub.mjs';

const fixture = {
  type: 'stdio',
  command: process.execPath,
  args: [fileURLToPath(new URL('./fixtures/mcp-test-server.mjs', import.meta.url))],
};
function makeDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'browser-mcp-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
// A loopback door for the test's clients only: each connection is handed to the hub as the channel's streams are.
async function door(t, hub, service) {
  const sockets = new Set();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.once('close', () => sockets.delete(socket));
    hub.accept(socket, { service });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
  });
  return `http://127.0.0.1:${server.address().port}`;
}

test('the built-in browser is served in front of the hub, on connections the configured servers share', async (t) => {
  const base = makeDir(t);
  saveMcpServer(base, 'everyone', fixture);
  // A configured server of the built-in one's name gives way to it.
  saveMcpServer(base, 'browser', fixture);
  const hub = createMcpHub(base, { eager: false, watch: false });
  t.after(() => hub.close());

  const calls = [];
  const agent = {
    tools: {
      open: async (input) => {
        calls.push(input);
        return { content: [{ type: 'text', text: `opened ${input.url}` }] };
      },
      snapshot: async () => {
        throw new BrowserRefusal('Waiting for the user');
      },
      run: async () => {
        throw new Error('boom');
      },
    },
  };
  const mcp = createBrowserMcp({ agent, device: 'Test PC', version: '1.2.3' });
  let enabled = true;
  const changes = new Set();
  const front = frontMcpHub(hub, {
    builtIn: () => (enabled ? mcp : null),
    onChange: (listener) => {
      changes.add(listener);
      return () => changes.delete(listener);
    },
  });
  t.after(() => front.close());

  assert.deepEqual(
    front.getOffer().map((entry) => entry.name),
    ['browser', 'everyone'],
  );
  assert.deepEqual(front.getOffer()[0], {
    name: 'browser',
    transport: 'http',
    state: 'ready',
    tools: 9,
  });
  assert.equal(front.hasEnabled(), true);
  assert.equal(front.base, base);

  const url = await door(t, front);
  const browser = new Client({ name: 'test', version: '1.0.0' });
  await browser.connect(new StreamableHTTPClientTransport(new URL(`${url}/mcp/browser`)));
  assert.match(browser.getInstructions(), /built-in browser on Test PC/);
  const listed = await browser.listTools();
  assert.deepEqual(
    listed.tools.map((tool) => tool.name),
    ['open', 'snapshot', 'find', 'run', 'screenshot', 'console', 'network', 'tabs', 'handoff'],
  );
  const opened = await browser.callTool({
    name: 'open',
    arguments: { url: 'https://example.com' },
  });
  assert.equal(opened.content[0].text, 'opened https://example.com');
  assert.deepEqual(calls, [{ url: 'https://example.com' }]);
  // What the user has not allowed, and what went wrong, are told to Claude as the tool's result.
  const waiting = await browser.callTool({ name: 'snapshot', arguments: {} });
  assert.equal(waiting.isError, true);
  assert.equal(waiting.content[0].text, 'Waiting for the user');
  const failed = await browser.callTool({ name: 'run', arguments: { code: 'x' } });
  assert.equal(failed.isError, true);
  assert.equal(failed.content[0].text, 'Error: boom');

  // The same client connections carry the requests for a configured server on to the hub.
  const other = new Client({ name: 'test', version: '1.0.0' });
  await other.connect(new StreamableHTTPClientTransport(new URL(`${url}/mcp/everyone`)));
  const theirs = (await other.listTools()).tools.map((tool) => tool.name);
  assert.ok(theirs.length > 0);
  assert.ok(!theirs.includes('handoff'));
  assert.equal((await browser.listTools()).tools.length, 9);
  await other.close();

  const missing = await fetch(`${url}/mcp/nothing`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
  });
  assert.equal(missing.status, 404);
  await missing.body?.cancel();

  // Closed to Claude, the built-in server is neither offered nor served; the configured one of its name is.
  enabled = false;
  let told = 0;
  const stop = front.subscribe(() => (told += 1));
  for (const listener of changes) listener();
  assert.equal(told, 1);
  stop();
  assert.deepEqual(
    front.getOffer().map((entry) => entry.name),
    ['everyone', 'browser'],
  );
  const configured = new Client({ name: 'test', version: '1.0.0' });
  await configured.connect(new StreamableHTTPClientTransport(new URL(`${url}/mcp/browser`)));
  assert.deepEqual(
    (await configured.listTools()).tools.map((tool) => tool.name),
    theirs,
  );
  await configured.close();
  await browser.close();
});

test('the conversation the service names is the scope a call reaches the browser in, through the hub', async (t) => {
  const hub = createMcpHub(makeDir(t), { eager: false, watch: false });
  t.after(() => hub.close());
  const scopes = [];
  const agent = {
    tools: {
      tabs: async (_input, { scope }) => {
        scopes.push(scope);
        return { content: [{ type: 'text', text: 'listed' }] };
      },
    },
  };
  const mcp = createBrowserMcp({ agent });
  const front = frontMcpHub(hub, { builtIn: () => mcp, onChange: () => () => {} });
  t.after(() => front.close());
  const url = new URL(`${await door(t, front)}/mcp/browser`);
  // As Claude Code connects for a conversation: with the header the service gave it, on every request.
  const connect = async (session) => {
    const client = new Client({ name: 'test', version: '1.0.0' });
    await client.connect(
      new StreamableHTTPClientTransport(
        url,
        session ? { requestInit: { headers: { 'X-CCDT-Session': session } } } : undefined,
      ),
    );
    t.after(() => client.close());
    return client;
  };
  const one = await connect('conversation-1');
  const other = await connect('conversation-2');
  const plain = await connect();
  await one.callTool({ name: 'tabs', arguments: {} });
  await other.callTool({ name: 'tabs', arguments: {} });
  await plain.callTool({ name: 'tabs', arguments: {} });
  await one.callTool({ name: 'tabs', arguments: {} });
  // Without the header (another MCP client, a service of before): the one shared scope.
  assert.deepEqual(scopes, ['conversation-1', 'conversation-2', '', 'conversation-1']);
});

test('the instructions name the browser as users do, and say when it is the one to use', async () => {
  const mcp = createBrowserMcp({ agent: { tools: {} }, device: 'Test PC' });
  const answer = await mcp.fetch(
    new Request('http://mcp.local/mcp/browser', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 't', version: '1' },
        },
      }),
    }),
  );
  const raw = await answer.text();
  const said = JSON.parse(raw.trimStart().startsWith('{') ? raw : /^data: (.*)$/m.exec(raw)[1])
    .result.instructions;
  const [first] = said.split('\n');
  for (const name of ['built-in browser', 'side panel', '内置浏览器', '侧边栏'])
    assert.ok(first.includes(name), name);
  // When it, and not a plain fetch, is the way to a page.
  for (const reason of ['sign-in', 'clicked', 'localhost', 'refused', 'a plain fetch is fine'])
    assert.ok(said.includes(reason), reason);
  // Kept short: what the model is shown up front of every session.
  assert.ok(said.length < 3100, String(said.length));
});

test('the helpers of run that give text say so, as the others do', () => {
  const run = createBrowserMcp({ agent: { tools: {} } }).tools.find((tool) => tool.name === 'run');
  for (const helper of ['styles(', 'perf(', 'coverage('])
    assert.match(
      run.description,
      new RegExp(`\\n {2}${helper.replace('(', '\\(')}[^\\n]*?\\) -> text: `),
      helper,
    );
  // A call of perf with steps says it too.
  assert.match(run.description, /perf\(async [^\n]*?\}\) -> text: what those steps cost/);
});

test('what is typed in the address bar is an address or a search', () => {
  assert.equal(resolveInput('example.com'), 'https://example.com');
  assert.equal(resolveInput('example.com/a?b=1'), 'https://example.com/a?b=1');
  assert.equal(resolveInput('localhost:5173/app'), 'http://localhost:5173/app');
  assert.equal(resolveInput('127.0.0.1:8080'), 'http://127.0.0.1:8080');
  assert.equal(resolveInput('http://a.test/x'), 'http://a.test/x');
  assert.equal(resolveInput('  '), '');
  assert.equal(resolveInput('how to bake'), 'https://www.bing.com/search?q=how%20to%20bake');
  assert.equal(resolveInput('天气', 'baidu'), 'https://www.baidu.com/s?wd=%E5%A4%A9%E6%B0%94');
  assert.equal(
    resolveInput('readme.md 是什么'),
    'https://www.bing.com/search?q=readme.md%20%E6%98%AF%E4%BB%80%E4%B9%88',
  );
  assert.equal(siteOf('https://a.example.com:8443/x?y'), 'https://a.example.com:8443');
  assert.equal(siteOf('about:blank'), null);
});

test("sites are opened to Claude by the user's choice, asked for once and kept", async (t) => {
  const dir = makeDir(t);
  const cookies = [
    { name: 'sid', domain: '.shop.test', path: '/', secure: true, httpOnly: true, session: false },
    {
      name: 'theme',
      domain: 'www.shop.test',
      path: '/',
      secure: true,
      httpOnly: false,
      session: true,
    },
    { name: 'x', domain: 'other.test', path: '/', secure: false, httpOnly: false, session: true },
  ];
  const removed = [];
  const session = {
    cookies: {
      get: async () => cookies,
      remove: async (url, name) => removed.push(`${url} ${name}`),
    },
    clearStorageData: async () => {},
    clearCache: async () => {},
  };
  const file = join(dir, 'sites.json');
  const sites = createBrowserSites({ file, session, askTimeoutMs: 60 });
  t.after(() => sites.dispose());

  assert.equal(isLocalSite('http://localhost:5173'), true);
  assert.equal(isLocalSite('https://example.com'), false);
  assert.equal(cookieMatches('.shop.test', 'www.shop.test'), true);
  assert.equal(cookieMatches('www.shop.test', 'shop.test'), false);
  // A page under development here needs no asking; any other site does.
  assert.equal(sites.policy('http://localhost:5173'), 'allow');
  assert.equal(sites.policy('https://www.shop.test'), 'ask');

  let told = 0;
  sites.subscribe(() => (told += 1));
  // Unanswered in time, Claude is told to wait, and the question stays up.
  assert.equal(await sites.request('https://www.shop.test'), 'pending');
  assert.equal(sites.prompts().length, 1);
  assert.equal(sites.prompts()[0].host, 'www.shop.test');
  const asked = sites.request('https://www.shop.test');
  assert.equal(sites.prompts().length, 1);
  sites.decide(sites.prompts()[0].id, 'once');
  assert.equal(await asked, 'allow');
  assert.equal(sites.policy('https://www.shop.test'), 'allow');
  assert.equal(sites.prompts().length, 0);
  assert.ok(told >= 2);

  // Not this time: this request is refused and nothing is kept, so the next one asks again.
  const denied = sites.request('https://other.test');
  sites.decide(sites.prompts()[0].id, 'deny');
  assert.equal(await denied, 'deny');
  assert.equal(sites.policy('https://other.test'), 'ask');

  const blocked = sites.request('https://other.test');
  sites.decide(sites.prompts()[0].id, 'block');
  assert.equal(await blocked, 'block');
  assert.equal(await sites.request('https://other.test'), 'block');
  sites.set('https://www.shop.test', 'allow');
  sites.used('https://www.shop.test');

  const listed = await sites.list([{ url: 'https://www.shop.test/cart', at: 5 }]);
  const shop = listed.sites.find((entry) => entry.site === 'https://www.shop.test');
  assert.equal(shop.access, 'allow');
  assert.equal(shop.cookies, 2);
  assert.equal(shop.session, true);
  assert.ok(shop.usedAt);
  assert.equal(
    listed.sites.find((entry) => entry.site === 'https://other.test').effective,
    'block',
  );

  assert.equal(await sites.clearData('https://www.shop.test'), 2);
  assert.deepEqual(removed, ['https://shop.test/ sid', 'https://www.shop.test/ theme']);

  // Pages on this computer itself are Claude's without asking, unless the user has that asked too.
  assert.equal(sites.policy('http://localhost:5173'), 'allow');
  sites.setLocal(false);
  assert.equal(sites.policy('http://localhost:5173'), 'ask');
  assert.equal((await sites.list()).local, false);
  sites.setLocal(true);

  // The choices are kept; what was allowed for one run is not.
  sites.dispose();
  const again = createBrowserSites({ file, session });
  assert.equal(again.policy('https://www.shop.test'), 'allow');
  assert.equal(again.policy('https://other.test'), 'block');
  again.set('https://www.shop.test', 'default');
  assert.equal(again.policy('https://www.shop.test'), 'ask');
  again.dispose();
});

test("sign-ins come over from the user's browser by the sites they choose", async (t) => {
  assert.deepEqual(
    ['.example.com', 'a.b.example.co.uk', 'localhost', '10.0.0.2', 'github.io', ''].map(
      siteOfDomain,
    ),
    ['example.com', 'example.co.uk', 'localhost', '10.0.0.2', 'github.io', ''],
  );

  // Where the browser says its debugging connection is; none while that is off.
  const directory = mkdtempSync(join(tmpdir(), 'ccdt-import-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  assert.equal(endpointOf(directory), null);
  await assert.rejects(readCookies(directory), { reason: 'off' });
  writeFileSync(join(directory, 'DevToolsActivePort'), '9333\n/devtools/browser/abc\n');
  assert.equal(endpointOf(directory), 'ws://127.0.0.1:9333/devtools/browser/abc');
  writeFileSync(join(directory, 'DevToolsActivePort'), 'not a port');
  assert.equal(endpointOf(directory), null);

  const later = Date.now() / 1000 + 3600;
  const cookies = [
    {
      name: 'sid',
      value: 's',
      domain: '.example.com',
      path: '/',
      secure: true,
      httpOnly: true,
      sameSite: 'Lax',
      expires: later,
    },
    {
      name: 'theme',
      value: 'dark',
      domain: 'www.example.com',
      path: '/',
      secure: false,
      httpOnly: false,
      session: true,
    },
    {
      name: 'gone',
      value: 'x',
      domain: 'www.example.com',
      path: '/',
      secure: true,
      httpOnly: true,
      expires: 1000,
    },
    {
      name: 'framed',
      value: 'x',
      domain: '.example.com',
      path: '/',
      secure: true,
      partitionKey: { topLevelSite: 'https://other.test' },
    },
    {
      name: 'cart',
      value: '3',
      domain: 'shop.other.test',
      path: '/',
      secure: true,
      httpOnly: false,
      session: true,
    },
  ];
  // The list the user chooses from names sites and counts, never the cookies.
  assert.deepEqual(summarize(cookies), [
    { site: 'example.com', count: 3, session: true },
    { site: 'other.test', count: 1, session: false },
  ]);

  const written = [];
  const session = {
    cookies: {
      set: async (cookie) => void written.push(cookie),
      flushStore: async () => {},
    },
  };
  const result = await importCookies(session, cookies, ['example.com']);
  // Only the sites chosen; not what is past its time, nor what is tied to another site's page.
  assert.deepEqual(
    written.map((cookie) => [
      cookie.name,
      cookie.url,
      cookie.domain,
      cookie.sameSite,
      !!cookie.expirationDate,
    ]),
    [
      ['sid', 'https://example.com/', '.example.com', 'lax', true],
      ['theme', 'http://www.example.com/', undefined, 'unspecified', false],
    ],
  );
  assert.deepEqual(result, {
    sites: [{ site: 'example.com', count: 2 }],
    hosts: [
      { host: 'example.com', count: 1, site: 'https://example.com' },
      { host: 'www.example.com', count: 1, site: 'https://www.example.com' },
    ],
    failed: 0,
  });
});

test("Claude's code reaches all of the page it is on, and beyond the page only where the user opened it", () => {
  // Working, inspecting and emulating the page: the user's own browser, open.
  for (const method of [
    'Page.navigate',
    'Runtime.callFunctionOn',
    'Input.dispatchMouseEvent',
    'Accessibility.getFullAXTree',
    'Network.enable',
    'Network.getResponseBody',
    'Emulation.setDeviceMetricsOverride',
    'Emulation.setUserAgentOverride',
    'Emulation.setGeolocationOverride',
    'Emulation.setTimezoneOverride',
    'Emulation.setLocaleOverride',
    'DOM.setFileInputFiles',
    'CSS.getMatchedStylesForNode',
    'Debugger.enable',
    'Tracing.start',
    'HeapProfiler.takeHeapSnapshot',
    'Target.setAutoAttach',
  ])
    assert.equal(protocolAccess(method), 'open', method);
  // Every site's cookies and storage, the browser's own switches, other targets: with full protocol access only.
  for (const method of [
    'Network.getAllCookies',
    'Network.clearBrowserCookies',
    'Storage.getCookies',
    'Storage.clearDataForOrigin',
    'Browser.setDownloadBehavior',
    'Browser.grantPermissions',
    'Security.setIgnoreCertificateErrors',
    'Page.setBypassCSP',
    'Page.setDownloadBehavior',
    'Target.createTarget',
    'Target.exposeDevToolsProtocol',
    'SystemInfo.getInfo',
    'NoSuchDomain.anything',
  ])
    assert.equal(protocolAccess(method), 'full', method);
  // Cookies by name of site: open for the sites the user opened to Claude.
  for (const method of [
    'Network.getCookies',
    'Network.setCookie',
    'Network.setCookies',
    'Network.deleteCookies',
  ])
    assert.equal(protocolAccess(method), 'site', method);
  const here = 'https://shop.test/cart';
  assert.deepEqual(cookieSites('Network.getCookies', {}, here), [here]);
  assert.deepEqual(cookieSites('Network.getCookies', { urls: [] }, here), [here]);
  assert.deepEqual(
    cookieSites('Network.getCookies', { urls: ['https://bank.test/', here] }, here),
    ['https://bank.test/', here],
  );
  assert.deepEqual(
    cookieSites('Network.setCookie', { name: 'a', url: 'https://bank.test/x' }, here),
    ['https://bank.test/x'],
  );
  assert.deepEqual(cookieSites('Network.setCookie', { name: 'a', domain: '.bank.test' }, here), [
    'https://bank.test',
  ]);
  assert.deepEqual(cookieSites('Network.setCookie', { name: 'a' }, here), [here]);
  assert.deepEqual(
    cookieSites(
      'Network.setCookies',
      {
        cookies: [
          { name: 'a', url: here },
          { name: 'b', domain: 'bank.test' },
        ],
      },
      here,
    ),
    [here, 'https://bank.test'],
  );
  assert.deepEqual(cookieSites('Network.deleteCookies', { name: 'a', domain: 'bank.test' }, here), [
    'https://bank.test',
  ]);
});
