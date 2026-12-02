import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import {
  MAX_MCP_SERVERS,
  getMcpServer,
  mcpFile,
  readMcpClaudeName,
  readMcpConfig,
  saveMcpClaudeNames,
} from '../../desktop/electron/mcp-config.mjs';
import { acquireMcpHub, createMcpHub } from '../../desktop/electron/mcp-hub.mjs';
import { directories } from '../src/config.mjs';
import { t } from '../src/i18n.mjs';
import { mcpCommand } from '../src/mcp.mjs';

function makeBase(t_) {
  const base = mkdtempSync(join(tmpdir(), 'ccdt-mcp-'));
  t_.after(() => rmSync(base, { recursive: true, force: true }));
  return base;
}

function nonTtyInput(text = '') {
  const input = new PassThrough();
  input.isTTY = false;
  input.end(text);
  return input;
}

async function run(base, args, stdinText = '', extra = {}) {
  const said = [];
  let printed = '';
  const code = await mcpCommand(base, args, {
    say: (text) => said.push(text),
    out: (text) => (printed += text),
    input: nonTtyInput(stdinText),
    ...extra,
  });
  return { code, said, printed };
}

async function waitUntil(predicate, label, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await delay(25);
  }
  assert.fail(`Timed out waiting for ${label}`);
}

test('ccdt mcp add, add-json, list, get, enable, disable, and remove work non-interactively and redact secrets', async (t_) => {
  const base = makeBase(t_);

  // Empty list returns cleanly with exit 0.
  const emptyList = await run(base, []);
  assert.equal(emptyList.code, 0);
  assert.equal(emptyList.printed.trim(), t('cli:mcp.none'));
  const emptyJson = await run(base, ['--json']);
  assert.equal(emptyJson.code, 0);
  assert.deepEqual(JSON.parse(emptyJson.printed), []);

  // Add stdio server with `--` passthrough (flags like `-y` and `-h` pass through verbatim), `-e`, and `--cwd`.
  const addPlaywright = await run(base, [
    'add',
    '-e',
    'API_KEY=sk-live-secret-999',
    '--env=EXPR=a=b=c',
    '-e',
    'REF=${MY_TOKEN}',
    '--cwd',
    'C:\\work\\proj',
    'playwright',
    '--',
    'npx',
    '-y',
    '@playwright/mcp@latest',
    '-h',
  ]);
  assert.equal(addPlaywright.code, 0, addPlaywright.said.join('\n'));
  assert.equal(
    addPlaywright.said[0],
    t('cli:mcp.added', { name: 'playwright', scope: t('cli:mcp.scopeAll') }),
  );
  assert.deepEqual(getMcpServer(base, 'playwright'), {
    type: 'stdio',
    command: 'npx',
    args: ['-y', '@playwright/mcp@latest', '-h'],
    env: { API_KEY: 'sk-live-secret-999', EXPR: 'a=b=c', REF: '${MY_TOKEN}' },
    cwd: 'C:\\work\\proj',
    enabled: true,
  });

  // Add HTTP server (inferred from URL, options after `<name>`, headers & URL secrets stored on disk).
  const addFigma = await run(base, [
    'add',
    'figma',
    'https://admin:pass777@api.example.com/mcp?api_key=query666',
    '-H',
    'Authorization: Bearer secret-header-888',
    '--header=X-Team: core',
  ]);
  assert.equal(addFigma.code, 0, addFigma.said.join('\n'));
  assert.deepEqual(getMcpServer(base, 'figma'), {
    type: 'http',
    url: 'https://admin:pass777@api.example.com/mcp?api_key=query666',
    headers: { Authorization: 'Bearer secret-header-888', 'X-Team': 'core' },
    enabled: true,
  });

  // Add SSE server explicitly (`-t sse`) and normalize `streamable-http` -> `http`.
  const addSse = await run(base, ['add', '-t', 'sse', 'legacy-sse', 'http://127.0.0.1:4010/sse']);
  assert.equal(addSse.code, 0);
  assert.equal(getMcpServer(base, 'legacy-sse')?.type, 'sse');

  const addStreamable = await run(base, [
    'add',
    '--transport=streamable-http',
    'stream-srv',
    'http://127.0.0.1:4020/mcp',
  ]);
  assert.equal(addStreamable.code, 0);
  assert.equal(getMcpServer(base, 'stream-srv')?.type, 'http');

  // Re-adding an existing server updates it cleanly.
  const updateStreamable = await run(base, [
    'add',
    '-t',
    'http',
    'stream-srv',
    'http://127.0.0.1:4021/mcp',
  ]);
  assert.equal(updateStreamable.code, 0);
  assert.equal(
    updateStreamable.said[0],
    t('cli:mcp.updated', { name: 'stream-srv', scope: t('cli:mcp.scopeAll') }),
  );
  assert.equal(getMcpServer(base, 'stream-srv')?.url, 'http://127.0.0.1:4021/mcp');

  // `add-json` inline and from stdin (`-`).
  const addJsonInline = await run(base, [
    'add-json',
    'from-json',
    JSON.stringify({
      type: 'stdio',
      command: 'node',
      args: ['server.js'],
      env: { SECRET_KEY: 'json-secret-555' },
    }),
  ]);
  assert.equal(addJsonInline.code, 0, addJsonInline.said.join('\n'));
  assert.equal(getMcpServer(base, 'from-json')?.env?.SECRET_KEY, 'json-secret-555');

  const addJsonStdin = await run(
    base,
    ['add-json', 'from-stdin', '-'],
    JSON.stringify({ type: 'http', url: 'http://127.0.0.1:4030/mcp' }),
  );
  assert.equal(addJsonStdin.code, 0, addJsonStdin.said.join('\n'));
  assert.equal(getMcpServer(base, 'from-stdin')?.url, 'http://127.0.0.1:4030/mcp');

  // Disable and re-enable.
  const disabled = await run(base, ['disable', 'playwright']);
  assert.equal(disabled.code, 0);
  assert.equal(getMcpServer(base, 'playwright')?.enabled, false);

  // `list`, `list --json`, `get`, and `get --json` MUST redact all env, header, and URL secrets.
  const listed = await run(base, ['list']);
  assert.equal(listed.code, 0);
  assert.match(listed.printed, /playwright/);
  assert.match(listed.printed, /npx -y @playwright\/mcp@latest -h/);
  assert.match(listed.printed, new RegExp(t('cli:mcp.disabled')));
  assert.match(listed.printed, /https:\/\/\*\*\*@api\.example\.com\/mcp\?api_key=\*\*\*/);

  const listedJson = await run(base, ['list', '--json']);
  assert.equal(listedJson.code, 0);
  const parsedList = JSON.parse(listedJson.printed);
  assert.equal(parsedList.length, 6);
  const pwJson = parsedList.find((s) => s.name === 'playwright');
  assert.deepEqual(pwJson.env, { API_KEY: '***', EXPR: '***', REF: '***' });
  const figmaJson = parsedList.find((s) => s.name === 'figma');
  assert.equal(figmaJson.url, 'https://***@api.example.com/mcp?api_key=***');
  assert.deepEqual(figmaJson.headers, { Authorization: '***', 'X-Team': '***' });

  const gotText = await run(base, ['get', 'figma']);
  assert.equal(gotText.code, 0);
  assert.match(gotText.printed, /Authorization: \*\*\*/);
  assert.match(gotText.printed, /https:\/\/\*\*\*@api\.example\.com\/mcp\?api_key=\*\*\*/);

  const gotJson = await run(base, ['get', 'playwright', '--json']);
  assert.equal(gotJson.code, 0);
  const parsedGet = JSON.parse(gotJson.printed);
  assert.equal(parsedGet.name, 'playwright');
  assert.deepEqual(parsedGet.env, { API_KEY: '***', EXPR: '***', REF: '***' });

  const combinedOutput = listed.printed + listedJson.printed + gotText.printed + gotJson.printed;
  for (const secret of [
    'sk-live-secret-999',
    'a=b=c',
    'pass777',
    'admin',
    'query666',
    'secret-header-888',
    'json-secret-555',
  ]) {
    assert.equal(combinedOutput.includes(secret), false, `output must not leak ${secret}`);
  }

  // Raw file on disk preserves exact configured values and `${VAR}` template verbatim.
  const rawDisk = readFileSync(mcpFile(base), 'utf8');
  assert.ok(rawDisk.includes('sk-live-secret-999'));
  assert.ok(rawDisk.includes('${MY_TOKEN}'));
  assert.ok(rawDisk.includes('Bearer secret-header-888'));

  // Enable and remove (`remove` and `rm` alias).
  assert.equal((await run(base, ['enable', 'playwright'])).code, 0);
  assert.equal(getMcpServer(base, 'playwright')?.enabled, true);
  assert.equal((await run(base, ['remove', 'playwright'])).code, 0);
  assert.equal(getMcpServer(base, 'playwright'), undefined);
  assert.equal((await run(base, ['rm', 'from-stdin'])).code, 0);
  assert.equal(getMcpServer(base, 'from-stdin'), undefined);
});

test('ccdt mcp returns exit code 2 for invalid arguments/config and exit code 1 for missing servers or limit', async (t_) => {
  const base = makeBase(t_);

  // Unknown subcommand & missing args -> 2.
  assert.equal((await run(base, ['bogus'])).code, 2);
  assert.equal((await run(base, ['add'])).code, 2);
  assert.equal((await run(base, ['add', 'demo'])).code, 2);
  assert.equal((await run(base, ['add-json', 'demo'])).code, 2);
  assert.equal((await run(base, ['get'])).code, 2);
  assert.equal((await run(base, ['remove'])).code, 2);
  assert.equal((await run(base, ['enable'])).code, 2);
  assert.equal((await run(base, ['disable'])).code, 2);

  // Unknown flag before `--` gives actionable hint and exit 2.
  const missingDash = await run(base, ['add', 'demo', 'npx', '-y', '@pkg/mcp']);
  assert.equal(missingDash.code, 2);
  assert.match(missingDash.said.join('\n'), /--/);

  // Invalid name (consecutive underscores `__` or non-ASCII) -> 2.
  const badName = await run(base, ['add', 'bad__name', 'node', 'a.js']);
  assert.equal(badName.code, 2);
  assert.match(badName.said.join('\n'), /__/);

  // Unsupported transport, bad env, bad header, mismatched options, invalid JSON -> 2.
  assert.equal((await run(base, ['add', '-t', 'ws', 'demo', 'ws://127.0.0.1:9000'])).code, 2);
  const badUrl = await run(base, ['add', '-t', 'http', 'demo', 'ftp://127.0.0.1:3000']);
  assert.equal(badUrl.code, 2);
  assert.equal(badUrl.said[0], t('desktop:mcp.invalidUrl'));
  assert.equal((await run(base, ['add', '-e', 'NOEQUALS', 'demo', 'node', 'a.js'])).code, 2);
  assert.equal((await run(base, ['add', '-e', '=val', 'demo', 'node', 'a.js'])).code, 2);
  assert.equal(
    (await run(base, ['add', '-t', 'http', '-H', 'NoColon', 'demo', 'http://127.0.0.1:3000'])).code,
    2,
  );
  assert.equal((await run(base, ['add', '-H', 'X-A: 1', 'demo', 'node', 'a.js'])).code, 2);
  assert.equal(
    (await run(base, ['add', '-t', 'http', '-e', 'A=1', 'demo', 'http://127.0.0.1:3000'])).code,
    2,
  );
  assert.equal(
    (await run(base, ['add', '-t', 'http', '--cwd', '/tmp', 'demo', 'http://127.0.0.1:3000'])).code,
    2,
  );
  assert.equal((await run(base, ['add-json', 'demo', '{not json'])).code, 2);

  // Unknown server on get/remove/enable/disable -> 1.
  assert.equal((await run(base, ['get', 'missing'])).code, 1);
  assert.equal((await run(base, ['remove', 'missing'])).code, 1);
  assert.equal((await run(base, ['enable', 'missing'])).code, 1);
  assert.equal((await run(base, ['disable', 'missing'])).code, 1);

  // Exceeding MAX_MCP_SERVERS -> 1.
  for (let i = 0; i < MAX_MCP_SERVERS; i++) {
    const res = await run(base, ['add', `srv-${i}`, 'http://127.0.0.1:3000/mcp']);
    assert.equal(res.code, 0);
  }
  const overLimit = await run(base, ['add', 'srv-extra', 'http://127.0.0.1:3000/mcp']);
  assert.equal(overLimit.code, 1);
  assert.equal(Object.keys(readMcpConfig(base).mcpServers).length, MAX_MCP_SERVERS);
});

test('ccdt bin runs mcp commands non-interactively without swallowing flags after --, and help mentions ccdt mcp', (t_) => {
  const root = mkdtempSync(join(tmpdir(), 'ccdt-mcp-bin-'));
  t_.after(() => rmSync(root, { recursive: true, force: true }));
  const env = {
    ...process.env,
    APPDATA: root,
    XDG_CONFIG_HOME: root,
    HOME: root,
    USERPROFILE: root,
    CCDT_CONFIG_DIR: join(root, 'ccdt'),
    // Run from a command of a service, ccdt would open what it adds to that service.
    CC_DESK_TUNNEL_SERVICE: '',
  };
  const desktopBase = directories(env, process.platform, root).desktop;
  assert.ok(desktopBase.startsWith(root), `Expected desktopBase under ${root}, got ${desktopBase}`);
  assert.equal(
    directories({}, 'darwin', root).desktop,
    join(root, 'Library', 'Application Support', 'CC Desk Tunnel'),
  );
  assert.equal(
    directories({}, 'darwin', root).cli,
    join(root, 'Library', 'Application Support', 'ccdt'),
  );
  const ccdt = (args, input = '') =>
    spawnSync(process.execPath, ['apps/cli/bin/ccdt.mjs', ...args], {
      encoding: 'utf8',
      input,
      env,
    });

  // Top-level `parseArgs` must not intercept `-e`, `-y`, `-s`, `-r`, or `-h` inside `ccdt mcp add`.
  const added = ccdt([
    'mcp',
    'add',
    '-e',
    'TOKEN=cli-secret-123',
    'playwright',
    '--',
    'npx',
    '-y',
    '@playwright/mcp@latest',
    '-s',
    '-r',
  ]);
  assert.equal(added.status, 0, added.stderr);
  assert.deepEqual(getMcpServer(desktopBase, 'playwright'), {
    type: 'stdio',
    command: 'npx',
    args: ['-y', '@playwright/mcp@latest', '-s', '-r'],
    env: { TOKEN: 'cli-secret-123' },
    enabled: true,
  });

  const fromJson = ccdt(
    ['mcp', 'add-json', 'figma', '-'],
    JSON.stringify({
      type: 'http',
      url: 'http://127.0.0.1:3845/mcp',
      headers: { Authorization: 'Bearer tok-xyz' },
    }),
  );
  assert.equal(fromJson.status, 0, fromJson.stderr);

  const listJson = ccdt(['mcp', 'list', '--json']);
  assert.equal(listJson.status, 0, listJson.stderr);
  assert.equal(listJson.stdout.includes('cli-secret-123'), false);
  assert.equal(listJson.stdout.includes('tok-xyz'), false);
  const items = JSON.parse(listJson.stdout);
  assert.deepEqual(items.map((item) => item.name).sort(), ['figma', 'playwright']);

  const removed = ccdt(['mcp', 'remove', 'playwright']);
  assert.equal(removed.status, 0, removed.stderr);
  assert.equal(getMcpServer(desktopBase, 'playwright'), undefined);

  const bad = ccdt(['mcp', 'add', 'bad__name', 'node', 'a.js']);
  assert.equal(bad.status, 2);

  // `ccdt --help` and `ccdt help agents` both document `ccdt mcp`.
  const mainHelp = ccdt(['--help']);
  assert.equal(mainHelp.status, 0);
  assert.match(mainHelp.stderr, /ccdt mcp/);

  const agentsHelp = ccdt(['help', 'agents']);
  assert.equal(agentsHelp.status, 0);
  assert.match(agentsHelp.stderr, /ccdt mcp add/);
});

test('edits made via ccdt mcp take effect immediately on a running McpHub via file watching', async (t_) => {
  const base = makeBase(t_);
  const fixtureServerPath = fileURLToPath(
    new URL('../../desktop/test-main/fixtures/mcp-test-server.mjs', import.meta.url),
  );

  const hub = createMcpHub(base, { eager: true, watch: true, watchDebounceMs: 40 });
  t_.after(() => hub.close());

  // Allow fs.watch to attach cleanly on Windows before writing via `ccdt mcp`.
  await delay(60);

  // Add a live stdio MCP server via `ccdt mcp add` -> running hub detects it and starts upstream.
  const added = await run(base, [
    'add',
    'live-demo',
    '--',
    process.execPath,
    fixtureServerPath,
    '--tag',
    'cli-live',
  ]);
  assert.equal(added.code, 0, added.said.join('\n'));
  await waitUntil(
    () => hub.getOffer().some((item) => item.name === 'live-demo' && item.state === 'ready'),
    'McpHub ready after ccdt mcp add',
  );

  // Disable via `ccdt mcp disable` -> hub removes it from offer immediately.
  assert.equal((await run(base, ['disable', 'live-demo'])).code, 0);
  await waitUntil(() => hub.getOffer().length === 0, 'McpHub empty after ccdt mcp disable');

  // Re-enable via `ccdt mcp enable` -> hub starts upstream again.
  assert.equal((await run(base, ['enable', 'live-demo'])).code, 0);
  await waitUntil(
    () => hub.getOffer().some((item) => item.name === 'live-demo' && item.state === 'ready'),
    'McpHub ready after ccdt mcp enable',
  );

  // Remove via `ccdt mcp remove` -> hub stops upstream and clears offer.
  assert.equal((await run(base, ['remove', 'live-demo'])).code, 0);
  await waitUntil(() => hub.getOffer().length === 0, 'McpHub empty after ccdt mcp remove');
});

test('ccdt mcp list and get display live status from a running shared hub holder and fall back when offline', async (t_) => {
  const base = makeBase(t_);
  const fixtureServerPath = fileURLToPath(
    new URL('../../desktop/test-main/fixtures/mcp-test-server.mjs', import.meta.url),
  );
  const missingBin = join(base, 'missing-bin.exe');

  assert.equal(
    (await run(base, ['add', 'good', '--', process.execPath, fixtureServerPath, '--tag', 'ok']))
      .code,
    0,
  );
  assert.equal((await run(base, ['add', 'bad', '--', missingBin])).code, 0);
  assert.equal(
    (await run(base, ['add', 'paused', '--', process.execPath, fixtureServerPath])).code,
    0,
  );
  assert.equal((await run(base, ['disable', 'paused'])).code, 0);

  // Without a running hub holder: keeps offline config-only layout (no live state in JSON or list).
  const offlineList = await run(base, ['list']);
  assert.equal(offlineList.code, 0);
  assert.equal(offlineList.printed.includes(t('settings:mcp.state.ready')), false);
  const offlineJson = JSON.parse((await run(base, ['list', '--json'])).printed);
  assert.equal('state' in offlineJson[0], false);

  // Start a shared hub holder (as Desktop or `ccdt online` does).
  const lease = acquireMcpHub(base, {
    eager: true,
    watch: false,
    upstreamOptions: { reconnectBaseMs: 60_000 },
  });
  t_.after(async () => {
    await lease.release();
  });

  await waitUntil(
    () =>
      lease.hub.role === 'holder' &&
      lease.hub
        .getOffer()
        .some((item) => item.name === 'good' && item.state === 'ready' && item.tools > 0) &&
      lease.hub.getOffer().some((item) => item.name === 'bad' && item.state === 'error'),
    'shared hub holder ready and bad server errored',
  );

  // `ccdt mcp list` shows a live status column matching the desktop settings page labels.
  const liveList = await run(base, ['list']);
  assert.equal(liveList.code, 0);
  const goodOffer = lease.hub.getOffer().find((item) => item.name === 'good');
  assert.ok(
    liveList.printed.includes(t('settings:mcp.state.readyTools', { count: goodOffer.tools })),
    `Expected ready tool count in list output:\n${liveList.printed}`,
  );
  assert.ok(liveList.printed.includes(t('settings:mcp.state.error')));
  assert.ok(liveList.printed.includes(t('settings:mcp.state.disabled')));

  // `ccdt mcp list --json` includes live state, tools, and sanitized error.
  const liveJson = JSON.parse((await run(base, ['list', '--json'])).printed);
  const goodItem = liveJson.find((item) => item.name === 'good');
  const badItem = liveJson.find((item) => item.name === 'bad');
  const pausedItem = liveJson.find((item) => item.name === 'paused');
  assert.equal(goodItem.state, 'ready');
  assert.equal(goodItem.tools, goodOffer.tools);
  assert.equal(badItem.state, 'error');
  assert.ok(badItem.error.includes(missingBin));
  assert.equal(pausedItem.state, 'disabled');

  // `ccdt mcp get` displays live status (and error line when failed).
  const getGood = await run(base, ['get', 'good']);
  assert.equal(getGood.code, 0);
  assert.ok(
    getGood.printed.includes(t('settings:mcp.state.readyTools', { count: goodOffer.tools })),
  );

  const getBad = await run(base, ['get', 'bad']);
  assert.equal(getBad.code, 0);
  assert.ok(getBad.printed.includes(t('settings:mcp.state.error')));
  assert.ok(getBad.printed.includes(`${t('cli:mcp.fieldError')}:`));
  assert.ok(getBad.printed.includes(missingBin));

  const getBadJson = JSON.parse((await run(base, ['get', 'bad', '--json'])).printed);
  assert.equal(getBadJson.state, 'error');
  assert.ok(getBadJson.error.includes(missingBin));
});

test('ccdt mcp get displays the server-assigned Claude MCP name per service', async (t_) => {
  const base = makeBase(t_);
  assert.equal((await run(base, ['add', 'e2e', 'http://127.0.0.1:4123/mcp'])).code, 0);
  assert.equal((await run(base, ['add', 'unannounced', 'http://127.0.0.1:4124/mcp'])).code, 0);

  // Before any server reported `ccName`: no Claude name line.
  const before = await run(base, ['get', 'e2e']);
  assert.equal(before.printed.includes(t('cli:mcp.fieldClaudeName')), false);

  // Two different servers assigned different full `ccName` values (including a server-truncated name).
  saveMcpClaudeNames(base, 'wss://s1.example:443/ws', { e2e: 'desktop-uud4btt-e2e' });
  saveMcpClaudeNames(base, 'wss://s2.example/ws', { e2e: 'pc-a1b2c3-e2e-9f1a' });
  assert.equal(readMcpClaudeName(base, 'e2e', 'wss://s1.example/ws'), 'desktop-uud4btt-e2e');
  assert.equal(readMcpClaudeName(base, 'e2e', 'wss://s2.example/ws'), 'pc-a1b2c3-e2e-9f1a');
  // Ambiguous without a serverUrl when two servers report different names.
  assert.equal(readMcpClaudeName(base, 'e2e'), null);
  // Server not reported in `devices[].mcps` stays omitted.
  assert.equal(readMcpClaudeName(base, 'unannounced', 'wss://s1.example/ws'), null);

  const getS1 = await run(base, ['get', 'e2e'], '', { serverUrl: 'wss://s1.example/ws' });
  assert.equal(getS1.code, 0);
  assert.ok(
    getS1.printed.includes(`${t('cli:mcp.fieldClaudeName')}: desktop-uud4btt-e2e`),
    `Expected S1 Claude name in:\n${getS1.printed}`,
  );

  const getS2Json = JSON.parse(
    (await run(base, ['get', 'e2e', '--json'], '', { serverUrl: 'wss://s2.example/ws' })).printed,
  );
  assert.equal(getS2Json.claudeName, 'pc-a1b2c3-e2e-9f1a');

  // Unannounced or disabled servers omit the Claude name.
  const getUnannounced = await run(base, ['get', 'unannounced'], '', {
    serverUrl: 'wss://s1.example/ws',
  });
  assert.equal(getUnannounced.printed.includes(t('cli:mcp.fieldClaudeName')), false);

  assert.equal((await run(base, ['disable', 'e2e'])).code, 0);
  const getDisabled = await run(base, ['get', 'e2e'], '', { serverUrl: 'wss://s1.example/ws' });
  assert.equal(getDisabled.printed.includes(t('cli:mcp.fieldClaudeName')), false);

  // Clearing a service's reported MCPs removes stale entries for that service.
  saveMcpClaudeNames(base, 'wss://s1.example/ws', {});
  assert.equal(readMcpClaudeName(base, 'e2e', 'wss://s1.example/ws'), null);
  assert.equal(readMcpClaudeName(base, 'e2e'), 'pc-a1b2c3-e2e-9f1a');
});

test('ccdt mcp opens what it adds to the current service alone and enables or disables it there', async (t_) => {
  const base = makeBase(t_);
  const here = 'wss://one.example.com';
  const other = 'wss://two.example.com/';
  const scoped = { serverUrl: here, knownServices: () => [here, other] };

  const added = await run(base, ['add', 'notes', 'node', 'notes.js'], '', scoped);
  assert.equal(added.code, 0, added.said.join('\n'));
  assert.equal(
    added.said[0],
    t('cli:mcp.added', {
      name: 'notes',
      scope: t('cli:mcp.scopeHere', { service: 'one.example.com' }),
    }),
  );
  assert.deepEqual(getMcpServer(base, 'notes')?.services, ['wss://one.example.com/']);

  const pasted = await run(
    base,
    ['add-json', '--all-services', 'docs', JSON.stringify({ url: 'https://docs.example.com/mcp' })],
    '',
    scoped,
  );
  assert.equal(pasted.code, 0, pasted.said.join('\n'));
  assert.equal(getMcpServer(base, 'docs')?.services, undefined);

  // Disabled here, an entry open to every service stays open to the others.
  const off = await run(base, ['disable', 'docs'], '', scoped);
  assert.equal(off.code, 0);
  assert.equal(
    off.said[0],
    t('cli:mcp.disabledHere', { name: 'docs', service: 'one.example.com' }),
  );
  assert.deepEqual(getMcpServer(base, 'docs')?.services, [other]);
  assert.equal(getMcpServer(base, 'docs')?.enabled, true);

  const listed = await run(base, ['list', '--json'], '', scoped);
  const byName = Object.fromEntries(JSON.parse(listed.printed).map((item) => [item.name, item]));
  assert.equal(byName.notes.open, true);
  assert.equal(byName.docs.open, false);

  const shown = await run(base, ['get', 'notes'], '', { serverUrl: other });
  assert.match(shown.printed, new RegExp(`${t('cli:mcp.fieldServices')}: one\\.example\\.com`));
  assert.match(shown.printed, new RegExp(t('settings:mcp.state.disabled')));

  // --all-services turns an entry on for every service, and off everywhere.
  const all = await run(base, ['enable', '--all-services', 'notes'], '', scoped);
  assert.equal(all.code, 0);
  assert.equal(getMcpServer(base, 'notes')?.services, undefined);
  await run(base, ['disable', '--all-services', 'notes'], '', scoped);
  assert.equal(getMcpServer(base, 'notes')?.enabled, false);
  const back = await run(base, ['enable', 'notes'], '', scoped);
  assert.equal(back.code, 0);
  assert.equal(getMcpServer(base, 'notes')?.enabled, true);
  assert.deepEqual(getMcpServer(base, 'notes')?.services, ['wss://one.example.com/']);
});
