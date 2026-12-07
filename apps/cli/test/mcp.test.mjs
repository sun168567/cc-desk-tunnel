import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
import { extractMcp } from '../src/main.mjs';
import { mcpCommand } from '../src/mcp.mjs';
import { ccdtProcess } from './fixtures/ccdt.mjs';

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

test('ccdt bin runs mcp commands non-interactively without swallowing flags after --, and help mentions ccdt mcp', async (t_) => {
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
  const run = ccdtProcess(t_);
  const ccdt = (args, input = '') => run(args, { env, input });

  // Top-level `parseArgs` must not intercept `-e`, `-y`, `-s`, `-r`, or `-h` inside `ccdt mcp add`.
  // Through the installed entry point once, which on Windows reads the command line again as it was written.
  const added = spawnSync(
    process.execPath,
    [
      'apps/cli/bin/ccdt.mjs',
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
    ],
    { encoding: 'utf8', env },
  );
  assert.equal(added.status, 0, added.stderr);
  assert.deepEqual(getMcpServer(desktopBase, 'playwright'), {
    type: 'stdio',
    command: 'npx',
    args: ['-y', '@playwright/mcp@latest', '-s', '-r'],
    env: { TOKEN: 'cli-secret-123' },
    enabled: true,
  });

  const fromJson = await ccdt(
    ['mcp', 'add-json', 'figma', '-'],
    JSON.stringify({
      type: 'http',
      url: 'http://127.0.0.1:3845/mcp',
      headers: { Authorization: 'Bearer tok-xyz' },
    }),
  );
  assert.equal(fromJson.status, 0, fromJson.stderr);

  const listJson = await ccdt(['mcp', 'list', '--json']);
  assert.equal(listJson.status, 0, listJson.stderr);
  assert.equal(listJson.stdout.includes('cli-secret-123'), false);
  assert.equal(listJson.stdout.includes('tok-xyz'), false);
  const items = JSON.parse(listJson.stdout);
  assert.deepEqual(items.map((item) => item.name).sort(), ['figma', 'playwright']);

  const removed = await ccdt(['mcp', 'remove', 'playwright']);
  assert.equal(removed.status, 0, removed.stderr);
  assert.equal(getMcpServer(desktopBase, 'playwright'), undefined);

  const bad = await ccdt(['mcp', 'add', 'bad__name', 'node', 'a.js']);
  assert.equal(bad.status, 2);

  // `ccdt --help` and `ccdt help agents` both document `ccdt mcp`.
  const mainHelp = await ccdt(['--help']);
  assert.equal(mainHelp.status, 0);
  assert.match(mainHelp.stderr, /ccdt mcp/);

  const agentsHelp = await ccdt(['help', 'agents']);
  assert.equal(agentsHelp.status, 0);
  assert.match(agentsHelp.stderr, /ccdt mcp add/);
  assert.match(agentsHelp.stderr, /--all-services/);
  assert.match(agentsHelp.stderr, /--server/);

  const mcpHelp = await ccdt(['mcp', '--help']);
  assert.equal(mcpHelp.status, 0);
  assert.match(mcpHelp.stderr, /--server/);
  assert.match(mcpHelp.stderr, /--all-services/);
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

  // Scoped to a service where a running entry is not open: live JSON reports disabled, matching text output.
  assert.equal(
    (
      await run(base, ['disable', 'good'], '', {
        serverUrl: 'wss://b.example/ws',
        knownServices: () => ['wss://a.example/ws', 'wss://b.example/ws'],
      })
    ).code,
    0,
  );
  const scopedListB = JSON.parse(
    (await run(base, ['list', '--json'], '', { serverUrl: 'wss://b.example/ws' })).printed,
  );
  const goodOnB = scopedListB.find((item) => item.name === 'good');
  assert.equal(goodOnB.open, false);
  assert.equal(goodOnB.state, 'disabled');
  assert.equal(goodOnB.tools, undefined);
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
  assert.match(shown.printed, new RegExp(`: ${t('cli:mcp.disabled')}\n`));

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

test('extractMcp recognizes ccdt mcp and ccdt --server x mcp without stealing other commands', () => {
  assert.deepEqual(extractMcp(['mcp', 'list']), { server: undefined, args: ['list'] });
  assert.deepEqual(extractMcp(['--server', 'tokyo', 'mcp', 'add', 'a', '--', 'npx', '-y']), {
    server: 'tokyo',
    args: ['add', 'a', '--', 'npx', '-y'],
  });
  assert.deepEqual(extractMcp(['--server=tokyo', 'mcp', '--json']), {
    server: 'tokyo',
    args: ['--json'],
  });
  assert.equal(extractMcp(['--server', 'mcp', 'sessions']), undefined);
  assert.equal(extractMcp(['--server', 'tokyo', '-p', 'mcp']), undefined);
  assert.equal(extractMcp(['--server']), undefined);
  assert.equal(extractMcp(['sessions']), undefined);
});

test('ccdt mcp --server targets a named service for add/add-json/enable/disable/list/get, rejects --all-services, and matches top-level errors', async (t_) => {
  const root = mkdtempSync(join(tmpdir(), 'ccdt-mcp-server-'));
  t_.after(() => rmSync(root, { recursive: true, force: true }));
  const baseEnv = {
    ...process.env,
    APPDATA: root,
    XDG_CONFIG_HOME: root,
    HOME: root,
    USERPROFILE: root,
    CCDT_CONFIG_DIR: join(root, 'ccdt'),
    CC_DESK_TUNNEL_SERVICE: '',
  };
  const paths = directories(baseEnv, process.platform, root);
  mkdirSync(paths.cli, { recursive: true });
  mkdirSync(join(paths.desktop, 'shared'), { recursive: true });

  const workUrl = 'wss://tunnel.example.com/ws';
  const tokyo1Url = 'wss://tokyo.example.net/ws';
  const tokyo2Url = 'wss://tokyo-2.example.net/ws';

  writeFileSync(
    join(paths.desktop, 'settings.json'),
    JSON.stringify({ login: { url: workUrl, fingerprint: '' } }),
  );
  writeFileSync(
    join(paths.desktop, 'shared', 'connections.json'),
    JSON.stringify([{ id: '', name: '公司' }]),
  );
  writeFileSync(
    join(paths.cli, 'config.json'),
    JSON.stringify({
      servers: [
        { url: workUrl, fingerprint: '' },
        { url: tokyo1Url, fingerprint: '' },
        { url: tokyo2Url, fingerprint: '' },
      ],
      current: tokyo1Url,
      language: 'zh-CN',
    }),
  );

  const run = ccdtProcess(t_);
  const ccdt = (args, { input = '', env = {} } = {}) =>
    run(args, { input, env: { ...baseEnv, ...env } });

  // 1. add with --server (desktop connection name) and `--` passthrough (including `--server` after `--`).
  const addWork = await ccdt([
    'mcp',
    'add',
    '--server',
    '公司',
    '-e',
    'K=V',
    'browser',
    '--',
    'npx',
    '-y',
    '@pkg/mcp',
    '--server',
    '9999',
  ]);
  assert.equal(addWork.status, 0, addWork.stderr);
  assert.deepEqual(getMcpServer(paths.desktop, 'browser'), {
    type: 'stdio',
    command: 'npx',
    args: ['-y', '@pkg/mcp', '--server', '9999'],
    env: { K: 'V' },
    enabled: true,
    services: [workUrl],
  });

  // 2. Top-level `ccdt --server x mcp add` matches `ccdt mcp add --server x` and preserves flags & `--`.
  const addTop = await ccdt([
    '--server',
    'tokyo-2',
    'mcp',
    'add',
    '-e',
    'A=1',
    'from-top',
    '--',
    'node',
    'srv.js',
    '-y',
  ]);
  assert.equal(addTop.status, 0, addTop.stderr);
  assert.deepEqual(getMcpServer(paths.desktop, 'from-top'), {
    type: 'stdio',
    command: 'node',
    args: ['srv.js', '-y'],
    env: { A: '1' },
    enabled: true,
    services: [tokyo2Url],
  });

  // 3. add-json with --server (both subcommand `--server=` and top-level `--server` + stdin `-`), overriding CC_DESK_TUNNEL_SERVICE.
  const addJsonSub = await ccdt(
    [
      'mcp',
      'add-json',
      '--server=公司',
      'design',
      JSON.stringify({ url: 'http://127.0.0.1:3845/mcp' }),
    ],
    { env: { CC_DESK_TUNNEL_SERVICE: tokyo1Url } },
  );
  assert.equal(addJsonSub.status, 0, addJsonSub.stderr);
  assert.deepEqual(getMcpServer(paths.desktop, 'design')?.services, [workUrl]);

  const addJsonTop = await ccdt(['--server', 'tokyo-2', 'mcp', 'add-json', 'stdin-srv', '-'], {
    input: JSON.stringify({ url: 'http://127.0.0.1:3846/mcp' }),
  });
  assert.equal(addJsonTop.status, 0, addJsonTop.stderr);
  assert.deepEqual(getMcpServer(paths.desktop, 'stdin-srv')?.services, [tokyo2Url]);

  // 4. list and get reflect open state and per-service claudeName for the named service.
  saveMcpClaudeNames(paths.desktop, workUrl, { browser: 'pc-work-browser' });
  saveMcpClaudeNames(paths.desktop, tokyo2Url, { browser: 'pc-tokyo2-browser' });

  const listWork = await ccdt(['mcp', 'list', '--json', '--server', '公司']);
  assert.equal(listWork.status, 0, listWork.stderr);
  const workByName = Object.fromEntries(
    JSON.parse(listWork.stdout).map((item) => [item.name, item]),
  );
  assert.equal(workByName.browser.open, true);
  assert.equal(workByName['from-top'].open, false);

  // Top-level `--server x mcp list --json` and `--json --server x mcp list` (second entry) give the same result.
  const listWorkTop = await ccdt(['--server', '公司', 'mcp', 'list', '--json']);
  assert.equal(listWorkTop.status, 0, listWorkTop.stderr);
  assert.equal(listWorkTop.stdout, listWork.stdout);

  const listWorkSecondEntry = await ccdt(['--json', '--server', '公司', 'mcp', 'list']);
  assert.equal(listWorkSecondEntry.status, 0, listWorkSecondEntry.stderr);
  assert.equal(listWorkSecondEntry.stdout, listWork.stdout);

  const listTokyo2Text = await ccdt(['mcp', '--server', 'tokyo-2']);
  assert.equal(listTokyo2Text.status, 0, listTokyo2Text.stderr);
  assert.match(listTokyo2Text.stdout, /browser.*\[已停用\]/);

  const getWork = JSON.parse(
    (await ccdt(['mcp', 'get', 'browser', '--json', '--server', '公司'])).stdout,
  );
  assert.equal(getWork.open, true);
  assert.equal(getWork.claudeName, 'pc-work-browser');

  const getTokyo2 = JSON.parse(
    (await ccdt(['--server', 'tokyo-2', 'mcp', 'get', 'browser', '--json'])).stdout,
  );
  assert.equal(getTokyo2.open, false);
  assert.equal(getTokyo2.claudeName, undefined);

  // 5. enable and disable with --server (both subcommand and top-level forms).
  const enableTokyo2 = await ccdt(['mcp', 'enable', '--server', 'tokyo-2', 'browser']);
  assert.equal(enableTokyo2.status, 0, enableTokyo2.stderr);
  assert.deepEqual(getMcpServer(paths.desktop, 'browser')?.services, [workUrl, tokyo2Url]);

  const getTokyo2After = JSON.parse(
    (await ccdt(['mcp', 'get', 'browser', '--json', '--server', 'tokyo-2'])).stdout,
  );
  assert.equal(getTokyo2After.open, true);
  assert.equal(getTokyo2After.claudeName, 'pc-tokyo2-browser');

  const disableWork = await ccdt(['--server', '公司', 'mcp', 'disable', 'browser']);
  assert.equal(disableWork.status, 0, disableWork.stderr);
  assert.deepEqual(getMcpServer(paths.desktop, 'browser')?.services, [tokyo2Url]);

  // 6. Combining --server and --all-services fails with exit code 2 on every write action and both flag positions.
  for (const badArgs of [
    ['mcp', 'add', '--server', '公司', '--all-services', 'bad', 'http://127.0.0.1:3000/mcp'],
    ['--server', '公司', 'mcp', 'add', '--all-services', 'bad', 'http://127.0.0.1:3000/mcp'],
    [
      'mcp',
      'add-json',
      '--server',
      '公司',
      '--all-services',
      'bad',
      JSON.stringify({ url: 'http://127.0.0.1:3000/mcp' }),
    ],
    [
      '--server',
      '公司',
      'mcp',
      'add-json',
      '--all-services',
      'bad',
      JSON.stringify({ url: 'http://127.0.0.1:3000/mcp' }),
    ],
    ['mcp', 'enable', '--server', '公司', '--all-services', 'browser'],
    ['--server', '公司', 'mcp', 'enable', '--all-services', 'browser'],
    ['mcp', 'disable', '--server', '公司', '--all-services', 'browser'],
    ['--server', '公司', 'mcp', 'disable', '--all-services', 'browser'],
  ]) {
    const res = await ccdt(badArgs);
    assert.equal(
      res.status,
      2,
      `Expected exit 2 for ${badArgs.join(' ')}, got ${res.status}: ${res.stderr}`,
    );
    assert.match(res.stderr, /--server.*--all-services/);
  }

  // `remove` does not take `--server` (neither subcommand nor top-level).
  assert.equal((await ccdt(['mcp', 'remove', '--server', '公司', 'browser'])).status, 2);
  assert.equal((await ccdt(['--server', '公司', 'mcp', 'remove', 'browser'])).status, 2);
  assert.ok(getMcpServer(paths.desktop, 'browser'), 'remove with --server must not delete entry');

  // Missing or empty --server value -> exit 2.
  assert.equal((await ccdt(['mcp', 'list', '--server'])).status, 2);
  assert.equal((await ccdt(['mcp', 'list', '--server='])).status, 2);
  assert.equal((await ccdt(['--server=', 'mcp', 'list'])).status, 2);

  // 7. Unknown or ambiguous --server matches top-level `--server` errors and exit code 1.
  for (const args of [
    ['mcp', 'list', '--server', 'osaka'],
    ['--server', 'osaka', 'mcp', 'list'],
    ['mcp', 'add', '--server', 'osaka', 'x', 'http://127.0.0.1:3000/mcp'],
  ]) {
    const res = await ccdt(args);
    assert.equal(res.status, 1, res.stderr);
    assert.match(res.stderr, /没有登录过 osaka/);
  }
  for (const args of [
    ['mcp', 'list', '--server', 'tokyo'],
    ['--server', 'tokyo', 'mcp', 'enable', 'browser'],
  ]) {
    const res = await ccdt(args);
    assert.equal(res.status, 1, res.stderr);
    assert.match(res.stderr, /有几个服务端都符合 tokyo/);
  }

  // config.json's current server was never touched.
  assert.equal(JSON.parse(readFileSync(join(paths.cli, 'config.json'), 'utf8')).current, tokyo1Url);
});
