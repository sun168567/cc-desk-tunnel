import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import {
  MAX_MCP_ERROR_LENGTH,
  MAX_MCP_SERVERS,
  checkMcpServer,
  expandTemplate,
  getMcpServer,
  importMcpJson,
  isValidMcpName,
  listMcpServers,
  mcpFile,
  normalizeMcpServer,
  parseMcpJson,
  readMcpConfig,
  redactMcpServer,
  redactMcpUrl,
  removeMcpServer,
  resolveMcpServer,
  sanitizeMcpError,
  saveMcpServer,
  setMcpServerEnabled,
  watchMcpConfig,
} from '../electron/mcp-config.mjs';

function makeBase(t) {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-config-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('server names allow ASCII identifiers up to 48 chars and forbid consecutive underscores', () => {
  for (const valid of ['a', 'playwright', 'my-tool_1', 'A9_b-2', 'x'.repeat(48)]) {
    assert.equal(isValidMcpName(valid), true, valid);
  }
  for (const invalid of [
    '',
    '-leading',
    '_leading',
    'has space',
    'a.b',
    'a/b',
    'a__b',
    'foo__',
    'a___b',
    'x'.repeat(49),
    '中文',
    null,
    123,
  ]) {
    assert.equal(isValidMcpName(invalid), false, String(invalid));
  }
});

test('CRUD persists per-computer mcp.json, infers transport types, and preserves future fields', (t) => {
  const base = makeBase(t);
  assert.deepEqual(readMcpConfig(base), { mcpServers: {} });
  assert.deepEqual(listMcpServers(base), []);

  // Type omitted: inferred from command / url; streamable-http normalized to http.
  const pw = saveMcpServer(base, 'playwright', {
    command: 'npx',
    args: ['-y', '@playwright/mcp@latest'],
    env: { DISPLAY: ':0' },
    cwd: '/tmp/work',
    shared: 'workspace',
  });
  assert.deepEqual(pw, {
    shared: 'workspace',
    type: 'stdio',
    command: 'npx',
    args: ['-y', '@playwright/mcp@latest'],
    env: { DISPLAY: ':0' },
    cwd: '/tmp/work',
    enabled: true,
  });

  const figma = saveMcpServer(base, 'figma', {
    type: 'streamable-http',
    url: 'http://127.0.0.1:${FIGMA_PORT:-3845}/mcp',
    headers: { Authorization: 'Bearer ${FIGMA_TOKEN}' },
  });
  assert.deepEqual(figma, {
    type: 'http',
    url: 'http://127.0.0.1:${FIGMA_PORT:-3845}/mcp',
    headers: { Authorization: 'Bearer ${FIGMA_TOKEN}' },
    enabled: true,
  });

  const legacySse = saveMcpServer(base, 'legacy-sse', {
    type: 'sse',
    url: 'http://127.0.0.1:4000/sse',
    headers: { Authorization: 'Bearer ${SSE_TOKEN}' },
  });
  assert.deepEqual(legacySse, {
    type: 'sse',
    url: 'http://127.0.0.1:4000/sse',
    headers: { Authorization: 'Bearer ${SSE_TOKEN}' },
    enabled: true,
  });

  assert.deepEqual(getMcpServer(base, 'playwright'), pw);
  assert.equal(
    listMcpServers(base)
      .map((item) => item.name)
      .join(','),
    'playwright,figma,legacy-sse',
  );

  // Toggle enabled and verify unknown top-level keys survive rewrites.
  const raw = JSON.parse(readFileSync(mcpFile(base), 'utf8'));
  raw.futureMeta = { version: 3 };
  writeFileSync(mcpFile(base), JSON.stringify(raw, null, 2));

  const disabled = setMcpServerEnabled(base, 'playwright', false);
  assert.equal(disabled.enabled, false);
  assert.equal(disabled.shared, 'workspace');
  assert.equal(setMcpServerEnabled(base, 'missing', true), undefined);

  const afterToggle = JSON.parse(readFileSync(mcpFile(base), 'utf8'));
  assert.deepEqual(afterToggle.futureMeta, { version: 3 });

  // Switching an entry from stdio to http drops stale stdio fields cleanly.
  const switched = saveMcpServer(base, 'playwright', {
    type: 'http',
    url: 'https://example.invalid/mcp',
  });
  assert.equal(switched.type, 'http');
  assert.equal('command' in switched, false);
  assert.equal('args' in switched, false);

  assert.equal(removeMcpServer(base, 'figma'), true);
  assert.equal(removeMcpServer(base, 'figma'), false);
  assert.deepEqual(Object.keys(readMcpConfig(base).mcpServers), ['playwright', 'legacy-sse']);
});

test('validation enforces server count cap, transport support, and name rules', (t) => {
  const base = makeBase(t);
  assert.throws(
    () => checkMcpServer(base, 'bad__name', { command: 'node' }),
    (error) => error.code === 'INVALID_NAME',
  );
  assert.throws(
    () => checkMcpServer(base, 'legacy', { type: 'ws', url: 'ws://127.0.0.1:3000/mcp' }),
    (error) => error.code === 'UNSUPPORTED_TRANSPORT' && error.transport === 'ws',
  );
  assert.throws(
    () => checkMcpServer(base, 'badurl', { type: 'http', url: 'file:///etc/passwd' }),
    (error) => error.code === 'INVALID_CONFIG',
  );
  assert.throws(
    () =>
      checkMcpServer(base, 'badhdr', {
        type: 'http',
        url: 'http://127.0.0.1:3000/mcp',
        headers: { 'X-Bad': 'line1\r\nInjected: 1' },
      }),
    (error) => error.code === 'INVALID_CONFIG',
  );
  assert.throws(
    () => checkMcpServer(base, 'badenabled', { command: 'node', enabled: 'yes' }),
    (error) => error.code === 'INVALID_CONFIG',
  );

  for (let i = 0; i < MAX_MCP_SERVERS; i++) {
    saveMcpServer(base, `srv-${i}`, { command: 'node', args: [`${i}.js`] });
  }
  // Updating an existing entry at the cap is allowed; adding a 33rd is refused.
  saveMcpServer(base, 'srv-0', { command: 'node', args: ['updated.js'] });
  assert.throws(
    () => saveMcpServer(base, 'overflow', { command: 'node' }),
    (error) => error.code === 'TOO_MANY' && error.count === MAX_MCP_SERVERS,
  );
});

test('hand-edited mcp.json skips invalid or unsupported entries while keeping valid ones', (t) => {
  const base = makeBase(t);
  writeFileSync(
    mcpFile(base),
    JSON.stringify({
      mcpServers: {
        good: { command: 'node', args: ['server.js'] },
        bad__double: { command: 'node' },
        unsupported_ws: { type: 'ws', url: 'ws://127.0.0.1:3000/ws' },
        broken: { url: 'ftp://example.invalid/mcp' },
        good_http: { url: 'https://example.invalid/mcp' },
        good_sse: { type: 'sse', url: 'http://127.0.0.1:4000/sse' },
      },
    }),
  );
  const skipped = [];
  const config = readMcpConfig(base, {
    onSkip: (name, code) => skipped.push({ name, code }),
  });
  assert.deepEqual(Object.keys(config.mcpServers), ['good', 'good_http', 'good_sse']);
  assert.deepEqual(skipped, [
    { name: 'bad__double', code: 'INVALID_NAME' },
    { name: 'unsupported_ws', code: 'UNSUPPORTED_TRANSPORT' },
    { name: 'broken', code: 'INVALID_CONFIG' },
  ]);

  // Corrupt JSON falls back cleanly without throwing.
  writeFileSync(mcpFile(base), '{ not valid json');
  assert.deepEqual(readMcpConfig(base), { mcpServers: {} });
  saveMcpServer(base, 'recovered', { command: 'node' });
  assert.deepEqual(Object.keys(readMcpConfig(base).mcpServers), ['recovered']);
});

test('template expansion resolves ${VAR} and ${VAR:-default} in memory without modifying disk', (t) => {
  const base = makeBase(t);
  assert.equal(expandTemplate('a-${FOO}-b', { FOO: '123' }), 'a-123-b');
  assert.equal(expandTemplate('${MISSING}', {}), '');
  assert.equal(expandTemplate('${MISSING:-fallback}', {}), 'fallback');
  assert.equal(expandTemplate('${EMPTY:-fallback}', { EMPTY: '' }), 'fallback');
  assert.equal(expandTemplate('${EMPTY}', { EMPTY: '' }), '');
  // Single-pass: values containing ${OTHER} are not recursively expanded.
  assert.equal(expandTemplate('${A}', { A: '${B}', B: 'secret' }), '${B}');

  saveMcpServer(base, 'figma', {
    type: 'http',
    url: 'http://127.0.0.1:${PORT:-3845}/mcp',
    headers: { Authorization: 'Bearer ${FIGMA_TOKEN}' },
  });
  saveMcpServer(base, 'local-tool', {
    type: 'stdio',
    command: '${BIN:-node}',
    args: ['--token=${SECRET}'],
    env: { API_KEY: '${SECRET}', FALLBACK: '${UNSET:-ok}' },
    cwd: '${WORK_DIR:-/tmp}',
  });

  const env = {
    FIGMA_TOKEN: 'tok_live_987654',
    SECRET: 'my-secret-value',
    WORK_DIR: '/projects/demo',
  };
  const resolvedHttp = resolveMcpServer(getMcpServer(base, 'figma'), env);
  assert.equal(resolvedHttp.url, 'http://127.0.0.1:3845/mcp');
  assert.equal(resolvedHttp.headers.Authorization, 'Bearer tok_live_987654');

  const resolvedStdio = resolveMcpServer(getMcpServer(base, 'local-tool'), env);
  assert.equal(resolvedStdio.command, 'node');
  assert.deepEqual(resolvedStdio.args, ['--token=my-secret-value']);
  assert.deepEqual(resolvedStdio.env, { API_KEY: 'my-secret-value', FALLBACK: 'ok' });
  assert.equal(resolvedStdio.cwd, '/projects/demo');

  // The file on disk must never receive expanded secrets.
  const onDisk = readFileSync(mcpFile(base), 'utf8');
  assert.ok(onDisk.includes('${FIGMA_TOKEN}'));
  assert.ok(onDisk.includes('${SECRET}'));
  assert.equal(onDisk.includes('tok_live_987654'), false);
  assert.equal(onDisk.includes('my-secret-value'), false);

  // Runtime validation catches env values that produce invalid URLs or CRLF header injection.
  assert.throws(
    () =>
      resolveMcpServer(
        { type: 'http', url: '${BAD_URL:-https://ok.invalid/mcp}' },
        { BAD_URL: 'file:///etc/passwd' },
      ),
    (error) => error.code === 'INVALID_CONFIG',
  );
  assert.throws(
    () =>
      resolveMcpServer(
        {
          type: 'http',
          url: 'https://ok.invalid/mcp',
          headers: { Authorization: 'Bearer ${TOK}' },
        },
        { TOK: 'abc\r\nX-Evil: 1' },
      ),
    (error) => error.code === 'INVALID_CONFIG',
  );
});

test('sanitizeMcpError strips URL secrets, query strings, header/env values, and caps length', () => {
  const config = {
    type: 'http',
    url: 'https://alice:hunter2@api.example.invalid:8443/mcp?api_key=querySecret99#frag',
    headers: {
      Authorization: 'Bearer tok_header_secret_12345',
      'X-Custom': 'hdr-value-9999',
    },
    env: {
      DB_PASS: 'env-secret-pw-777',
      DISPLAY: ':0',
    },
  };
  const message =
    'Request to https://alice:hunter2@api.example.invalid:8443/mcp?api_key=querySecret99#frag failed:\n' +
    'Authorization: Bearer tok_header_secret_12345; X-Custom=hdr-value-9999; ' +
    'DB_PASS=env-secret-pw-777; raw=querySecret99; extra=Bearer anotherSecretToken999; DISPLAY=:0';

  const sanitized = sanitizeMcpError(new Error(message), config);
  assert.match(sanitized, /https:\/\/api\.example\.invalid:8443\/mcp\b/);
  for (const leaked of [
    'alice',
    'hunter2',
    'querySecret99',
    'frag',
    'tok_header_secret_12345',
    'hdr-value-9999',
    'env-secret-pw-777',
    'anotherSecretToken999',
  ]) {
    assert.equal(sanitized.includes(leaked), false, `should redact ${leaked}: ${sanitized}`);
  }
  // Short non-secret values like ":0" are not over-redacted.
  assert.ok(sanitized.includes('DISPLAY=:0'));
  assert.equal(sanitized.includes('\n'), false);

  const long = sanitizeMcpError('x'.repeat(500));
  assert.equal(long.length, MAX_MCP_ERROR_LENGTH);
  assert.ok(long.endsWith('…'));
});

test('parseMcpJson and importMcpJson handle wrapped, bare-map, and single-server snippets', (t) => {
  const base = makeBase(t);

  // Standard { mcpServers } with a mix of valid (including sse) and skipped entries.
  const wrapped = parseMcpJson(
    JSON.stringify({
      mcpServers: {
        pw: { command: 'npx', args: ['-y', '@playwright/mcp'] },
        old_sse: { type: 'sse', url: 'http://127.0.0.1:4000/sse' },
        bad__id: { command: 'node' },
        old_ws: { type: 'ws', url: 'ws://127.0.0.1:4000/ws' },
      },
    }),
  );
  assert.deepEqual(Object.keys(wrapped.servers), ['pw', 'old_sse']);
  assert.equal(wrapped.skipped.length, 2);

  // Bare map without outer mcpServers wrapper.
  const bare = parseMcpJson(
    JSON.stringify({
      figma: { url: 'http://127.0.0.1:3845/mcp' },
    }),
  );
  assert.deepEqual(Object.keys(bare.servers), ['figma']);

  // Single server object without a name is rejected unless singleName is given.
  assert.throws(
    () => parseMcpJson(JSON.stringify({ command: 'node', args: ['a.js'] })),
    (error) => error.code === 'INVALID_CONFIG',
  );
  const single = parseMcpJson(JSON.stringify({ command: 'node', args: ['a.js'] }), {
    singleName: 'one',
  });
  assert.equal(single.servers.one.type, 'stdio');

  // Importing merges and reports added vs updated.
  const first = importMcpJson(
    base,
    JSON.stringify({
      mcpServers: {
        pw: { command: 'npx', args: ['-y', '@playwright/mcp'] },
        old_ws: { type: 'ws', url: 'ws://127.0.0.1:4000/ws' },
      },
    }),
  );
  assert.deepEqual(first.added, ['pw']);
  assert.deepEqual(first.updated, []);
  assert.equal(first.skipped.length, 1);

  const second = importMcpJson(
    base,
    JSON.stringify({
      pw: { command: 'node', args: ['pw.js'] },
      figma: { url: 'http://127.0.0.1:3845/mcp' },
    }),
  );
  assert.deepEqual(second.added, ['figma']);
  assert.deepEqual(second.updated, ['pw']);
  assert.equal(getMcpServer(base, 'pw').command, 'node');

  assert.throws(
    () =>
      importMcpJson(
        base,
        JSON.stringify({ mcpServers: { bad: { type: 'ws', url: 'ws://127.0.0.1:1' } } }),
      ),
    (error) => error.code === 'NO_SERVERS' && error.skipped.length === 1,
  );
  assert.throws(
    () => parseMcpJson('not json'),
    (error) => error.code === 'INVALID_JSON',
  );

  // normalizeMcpServer preserves safe extra keys and ignores prototype pollution keys.
  const safe = normalizeMcpServer(
    JSON.parse('{"command":"node","__proto__":{"polluted":true},"shared":true}'),
  );
  assert.equal(safe.server.shared, true);
  assert.equal({}.polluted, undefined);
});

test('watchMcpConfig notifies after atomic writes, debounces bursts, and ignores unrelated files', async (t) => {
  const base = makeBase(t);
  let notifications = 0;
  const stop = watchMcpConfig(base, () => notifications++, { debounceMs: 50 });
  t.after(stop);

  // Give fs.watch a brief moment to attach on Windows.
  await delay(50);

  // Unrelated file writes should not trigger notifications.
  writeFileSync(join(base, 'other.json'), '{}');
  await delay(140);
  assert.equal(notifications, 0);

  // Rapid burst of writes to mcp.json should coalesce into a single notification.
  saveMcpServer(base, 'one', { command: 'node', args: ['1.js'] });
  saveMcpServer(base, 'two', { command: 'node', args: ['2.js'] });

  const deadline = Date.now() + 2000;
  while (notifications === 0 && Date.now() < deadline) await delay(20);
  assert.equal(notifications, 1);

  // After stop(), further writes trigger nothing.
  stop();
  saveMcpServer(base, 'three', { command: 'node', args: ['3.js'] });
  await delay(140);
  assert.equal(notifications, 1);
});

test('redactMcpUrl and redactMcpServer mask env, headers, URL credentials, and query values', () => {
  assert.equal(redactMcpUrl('http://127.0.0.1:3845/mcp'), 'http://127.0.0.1:3845/mcp');
  assert.equal(
    redactMcpUrl('https://alice:hunter2@api.example.com:8443/mcp?api_key=sec1&mode=ro#frag'),
    'https://***@api.example.com:8443/mcp?api_key=***&mode=***#***',
  );
  assert.equal(
    redactMcpUrl('http://user:pw@127.0.0.1:${PORT}/mcp?token=sec2'),
    'http://***@127.0.0.1:${PORT}/mcp?token=***',
  );

  const redactedStdio = redactMcpServer({
    type: 'stdio',
    command: 'npx',
    args: ['-y', '@playwright/mcp@latest'],
    env: { API_KEY: 'sk-secret', DISPLAY: ':0' },
    enabled: true,
    shared: 'team',
  });
  assert.deepEqual(redactedStdio, {
    type: 'stdio',
    command: 'npx',
    args: ['-y', '@playwright/mcp@latest'],
    env: { API_KEY: '***', DISPLAY: '***' },
    enabled: true,
    shared: 'team',
  });

  const redactedHttp = redactMcpServer({
    type: 'http',
    url: 'https://u:p@api.example.com/mcp?key=secret',
    headers: { Authorization: 'Bearer tok-123', 'X-Org': 'acme' },
    enabled: false,
  });
  assert.deepEqual(redactedHttp, {
    type: 'http',
    url: 'https://***@api.example.com/mcp?key=***',
    headers: { Authorization: '***', 'X-Org': '***' },
    enabled: false,
  });
});
