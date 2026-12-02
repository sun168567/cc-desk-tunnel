import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createI18n } from '@cc-desk-tunnel/i18n';
import { createMcpFailureTracker, createMcpIpc } from '../electron/mcp-ipc.mjs';
import { mcpFile, saveMcpServer } from '../electron/mcp-config.mjs';
import { McpHub } from '../electron/mcp-hub.mjs';

// The service of the window the settings page is in.
const SERVICE = 'wss://one.example.com/';

function makeBase() {
  return mkdtempSync(join(tmpdir(), 'ccdt-mcp-ipc-'));
}

function waitFor(predicate, { timeoutMs = 4000, intervalMs = 25 } = {}) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const tick = () => {
      try {
        if (predicate()) return resolve();
      } catch (error) {
        return reject(error);
      }
      if (Date.now() >= deadline) return reject(new Error('Timed out waiting for condition'));
      setTimeout(tick, intervalMs);
    };
    tick();
  });
}

test('createMcpIpc redacts every secret across load, save, previewJson, and importJson', () => {
  const base = makeBase();
  const ipc = createMcpIpc({ base, notifyDebounceMs: 0 });
  try {
    const savedStdio = ipc.save(SERVICE, 'notes', {
      type: 'stdio',
      command: 'node',
      args: ['server.js'],
      env: { API_TOKEN: 'secret-env-value-111' },
    });
    const savedHttp = ipc.save(SERVICE, 'remote', {
      type: 'http',
      url: 'https://alice:secret-pass-222@mcp.example.com/v1?api_key=secret-query-333#secret-frag-444',
      headers: { Authorization: 'Bearer secret-header-555' },
    });

    const loaded = ipc.load(SERVICE);
    assert.equal(loaded.file, mcpFile(base));
    assert.equal(loaded.servers.length, 2);

    const preview = ipc.previewJson(
      JSON.stringify({
        mcpServers: {
          docs: {
            type: 'sse',
            url: 'https://bob:secret-preview-666@docs.example.com/sse?key=secret-preview-777',
            headers: { 'X-Token': 'secret-preview-888' },
          },
          bad__name: { command: 'echo' },
          wsServer: { type: 'ws', url: 'ws://127.0.0.1:9000' },
        },
      }),
    );
    assert.equal(preview.servers.length, 1);
    assert.equal(preview.servers[0].name, 'docs');
    assert.equal(preview.servers[0].transport, 'sse');
    assert.equal(preview.servers[0].url, 'https://***@docs.example.com/sse?key=***');
    assert.deepEqual(preview.servers[0].headerKeys, ['X-Token']);
    assert.deepEqual(preview.skipped, [
      { name: 'bad__name', code: 'INVALID_NAME' },
      { name: 'wsServer', code: 'UNSUPPORTED_TRANSPORT' },
    ]);

    const imported = ipc.importJson(
      SERVICE,
      JSON.stringify({
        mcpServers: {
          docs: {
            type: 'sse',
            url: 'https://bob:secret-import-999@docs.example.com/sse?key=secret-import-000',
            headers: { 'X-Token': 'secret-import-aaa' },
          },
        },
      }),
    );
    assert.deepEqual(imported, { added: ['docs'], updated: [], skipped: [] });

    const serialized = JSON.stringify([
      savedStdio,
      savedHttp,
      loaded,
      preview,
      imported,
      ipc.load(SERVICE),
    ]);
    for (const secret of [
      'secret-env-value-111',
      'secret-pass-222',
      'secret-query-333',
      'secret-frag-444',
      'secret-header-555',
      'secret-preview-666',
      'secret-preview-777',
      'secret-preview-888',
      'secret-import-999',
      'secret-import-000',
      'secret-import-aaa',
    ]) {
      assert.equal(serialized.includes(secret), false, `Secret leaked across IPC: ${secret}`);
    }

    // Verify expected redacted metadata is preserved for UI rendering.
    assert.deepEqual(savedStdio.envKeys, ['API_TOKEN']);
    assert.equal(savedHttp.url, 'https://***@mcp.example.com/v1?api_key=***#***');
    assert.deepEqual(savedHttp.headerKeys, ['Authorization']);

    // Verify real secrets were written intact to disk.
    const onDisk = JSON.parse(readFileSync(mcpFile(base), 'utf8'));
    assert.equal(onDisk.mcpServers.notes.env.API_TOKEN, 'secret-env-value-111');
    assert.equal(onDisk.mcpServers.remote.headers.Authorization, 'Bearer secret-header-555');
  } finally {
    ipc.dispose();
    rmSync(base, { recursive: true, force: true });
  }
});

test('createMcpIpc overlays live hub statuses, sanitizes errors, and reacts to hub lifecycle', () => {
  const base = makeBase();
  let currentHub = null;
  let changes = 0;
  const listeners = new Set();
  const mockHub = {
    reloads: 0,
    statuses: [
      {
        name: 'ok',
        transport: 'stdio',
        enabled: true,
        state: 'ready',
        tools: 5,
      },
      {
        name: 'broken',
        transport: 'http',
        enabled: true,
        state: 'error',
        error:
          'POST https://u:pass-leak@host.local/mcp?token=query-leak failed: Bearer header-leak-secret',
      },
    ],
    getStatuses() {
      return this.statuses;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    reload() {
      this.reloads++;
    },
  };

  const ipc = createMcpIpc({
    base,
    getHub: () => currentHub,
    onChanged: () => {
      changes++;
    },
    notifyDebounceMs: 0,
  });

  try {
    ipc.save(SERVICE, 'ok', { type: 'stdio', command: 'node', args: ['ok.js'] });
    ipc.save(SERVICE, 'broken', {
      type: 'http',
      url: 'https://u:pass-leak@host.local/mcp?token=query-leak',
      headers: { Authorization: 'Bearer header-leak-secret' },
    });
    ipc.save(SERVICE, 'off', { type: 'stdio', command: 'node', enabled: false });

    // Before a hub exists, enabled servers fall back to idle and disabled stay disabled.
    const beforeHub = ipc.load(SERVICE);
    assert.equal(beforeHub.servers.find((s) => s.name === 'ok')?.state, 'idle');
    assert.equal(beforeHub.servers.find((s) => s.name === 'off')?.state, 'disabled');

    // Attach hub and verify live status + sanitized error.
    const beforeAttachChanges = changes;
    currentHub = mockHub;
    ipc.syncHub();
    assert.ok(changes > beforeAttachChanges);

    const withHub = ipc.load(SERVICE);
    const ok = withHub.servers.find((s) => s.name === 'ok');
    const broken = withHub.servers.find((s) => s.name === 'broken');
    assert.equal(ok?.state, 'ready');
    assert.equal(ok?.tools, 5);
    assert.equal(broken?.state, 'error');
    assert.ok(broken?.error && !broken.error.includes('pass-leak'));
    assert.ok(!broken.error.includes('query-leak'));
    assert.ok(!broken.error.includes('header-leak-secret'));

    // Hub status push triggers onChanged.
    const beforePush = changes;
    for (const listener of listeners) listener();
    assert.equal(changes, beforePush + 1);

    // Toggle and remove trigger hub.reload() and update state.
    assert.equal(ipc.setOpen(SERVICE, 'ok', false), true);
    assert.equal(mockHub.reloads, 1);
    assert.equal(ipc.load(SERVICE).servers.find((s) => s.name === 'ok')?.state, 'disabled');
    assert.equal(ipc.remove('broken'), true);
    assert.equal(mockHub.reloads, 2);
    assert.equal(
      ipc.load(SERVICE).servers.some((s) => s.name === 'broken'),
      false,
    );

    // Detach hub: listeners are unsubscribed cleanly.
    currentHub = null;
    ipc.syncHub();
    assert.equal(listeners.size, 0);
  } finally {
    ipc.dispose();
    rmSync(base, { recursive: true, force: true });
  }
});

test('createMcpIpc translates validation errors into localized desktop phrases in zh-CN and en', () => {
  const base = makeBase();
  const ipc = createMcpIpc({ base, notifyDebounceMs: 0 });
  const zh = createI18n('zh-CN').t;
  const en = createI18n('en').t;

  const expectPhrase = (fn, expectedKey) => {
    let caught;
    try {
      fn();
    } catch (error) {
      caught = error;
    }
    assert.ok(caught?.phrase, `Expected localized failure phrase for ${expectedKey}`);
    assert.equal(caught.phrase.key, expectedKey);
    const zhText = zh(caught.phrase.key, caught.phrase.values);
    const enText = en(caught.phrase.key, caught.phrase.values);
    assert.ok(zhText && zhText !== expectedKey);
    assert.ok(enText && enText !== expectedKey);
  };

  try {
    expectPhrase(
      () => ipc.save(SERVICE, 'bad__name', { command: 'node' }),
      'desktop:mcp.invalidName',
    );
    expectPhrase(
      () => ipc.save(SERVICE, 'demo', { type: 'http', url: 'ftp://x' }),
      'desktop:mcp.invalidUrl',
    );
    expectPhrase(
      () => ipc.save(SERVICE, 'demo', { type: 'stdio', command: '' }),
      'desktop:mcp.commandRequired',
    );
    expectPhrase(
      () => ipc.save(SERVICE, 'demo', { type: 'stdio', command: 'node', env: { 'BAD=KEY': '1' } }),
      'desktop:mcp.invalidEnv',
    );
    expectPhrase(
      () =>
        ipc.save(SERVICE, 'demo', {
          type: 'http',
          url: 'http://127.0.0.1:3000/mcp',
          headers: { 'Bad Header': '1' },
        }),
      'desktop:mcp.invalidHeader',
    );
    expectPhrase(
      () => ipc.save(SERVICE, 'demo', { type: 'ws', url: 'ws://127.0.0.1:9000' }),
      'desktop:mcp.unsupportedTransport',
    );
    expectPhrase(() => ipc.previewJson('{not-json'), 'desktop:mcp.invalidJson');
    expectPhrase(() => ipc.previewJson('{"command":"node"}'), 'desktop:mcp.jsonNeedName');
    expectPhrase(() => ipc.importJson(SERVICE, '{"mcpServers":{}}'), 'desktop:mcp.noServers');
  } finally {
    ipc.dispose();
    rmSync(base, { recursive: true, force: true });
  }
});

test('createMcpIpc notifies on external mcp.json edits and syncs a real McpHub', async () => {
  const base = makeBase();
  const hub = new McpHub(base, { eager: false, watch: false });
  let changes = 0;
  const ipc = createMcpIpc({
    base,
    getHub: () => hub,
    onChanged: () => {
      changes++;
    },
    notifyDebounceMs: 20,
  });

  try {
    // Load starts directory watch and hub subscription.
    assert.deepEqual(ipc.load(SERVICE).servers, []);

    // External edit (simulating `ccdt mcp add`) triggers reload and change notification.
    saveMcpServer(base, 'ext', { type: 'stdio', command: 'node', args: ['-v'] });
    await waitFor(() => changes > 0 && ipc.load(SERVICE).servers.some((s) => s.name === 'ext'));

    const snapshot = ipc.load(SERVICE);
    assert.equal(snapshot.servers.length, 1);
    assert.equal(snapshot.servers[0].name, 'ext');
    assert.equal(snapshot.servers[0].state, 'idle');
  } finally {
    ipc.dispose();
    await hub.close();
    rmSync(base, { recursive: true, force: true });
  }
});

test('createMcpFailureTracker notifies once on ready/newly-enabled failures and stays quiet during boot or retries', () => {
  const tracker = createMcpFailureTracker();

  // Initial boot snapshot: booting (`connecting`), already-failed (`error`), and `ready` servers.
  assert.deepEqual(
    tracker.observe([
      { name: 'boot-slow', enabled: true, state: 'connecting' },
      { name: 'pre-broken', enabled: true, state: 'error', error: 'still broken' },
      { name: 'healthy', enabled: true, state: 'ready', tools: 5 },
      { name: 'paused', enabled: false, state: 'disabled' },
    ]),
    [],
  );

  // Booting server failing during initial startup must NOT false-alarm; pre-broken changing error
  // text must NOT alarm either.
  assert.deepEqual(
    tracker.observe([
      { name: 'boot-slow', enabled: true, state: 'error', error: 'boot failed' },
      { name: 'pre-broken', enabled: true, state: 'error', error: 'different error text' },
      { name: 'healthy', enabled: true, state: 'ready', tools: 5 },
      { name: 'paused', enabled: false, state: 'disabled' },
    ]),
    [],
  );

  // A previously healthy server failing notifies ONCE.
  assert.deepEqual(
    tracker.observe([
      { name: 'boot-slow', enabled: true, state: 'error', error: 'boot failed' },
      { name: 'pre-broken', enabled: true, state: 'error', error: 'different error text' },
      { name: 'healthy', enabled: true, state: 'error', error: 'exit code 1' },
      { name: 'paused', enabled: false, state: 'disabled' },
    ]),
    [{ name: 'healthy', error: 'exit code 1' }],
  );

  // Error reason changing or reconnect retries (`error` -> `connecting` -> `error`) do NOT repeat.
  assert.deepEqual(
    tracker.observe([
      { name: 'healthy', enabled: true, state: 'error', error: 'connection reset' },
      { name: 'paused', enabled: false, state: 'disabled' },
    ]),
    [],
  );
  assert.deepEqual(
    tracker.observe([
      { name: 'healthy', enabled: true, state: 'connecting' },
      { name: 'paused', enabled: false, state: 'disabled' },
    ]),
    [],
  );
  assert.deepEqual(
    tracker.observe([
      { name: 'healthy', enabled: true, state: 'error', error: 'retry failed' },
      { name: 'paused', enabled: false, state: 'disabled' },
    ]),
    [],
  );

  // Recovery to `ready` rearms the server so a later failure notifies again.
  assert.deepEqual(
    tracker.observe([
      { name: 'healthy', enabled: true, state: 'ready', tools: 5 },
      { name: 'paused', enabled: false, state: 'disabled' },
    ]),
    [],
  );
  assert.deepEqual(
    tracker.observe([
      { name: 'healthy', enabled: true, state: 'error', error: 'crashed again' },
      { name: 'paused', enabled: false, state: 'disabled' },
    ]),
    [{ name: 'healthy', error: 'crashed again' }],
  );

  // Enabling a previously disabled server and adding a brand-new server: both notify once if they fail.
  assert.deepEqual(
    tracker.observe([
      { name: 'healthy', enabled: true, state: 'error', error: 'crashed again' },
      { name: 'paused', enabled: true, state: 'connecting' },
      { name: 'brand-new', enabled: true, state: 'connecting' },
    ]),
    [],
  );
  assert.deepEqual(
    tracker.observe([
      { name: 'healthy', enabled: true, state: 'error', error: 'crashed again' },
      { name: 'paused', enabled: true, state: 'error', error: 'bad url' },
      { name: 'brand-new', enabled: true, state: 'error', error: 'command not found' },
    ]),
    [
      { name: 'paused', error: 'bad url' },
      { name: 'brand-new', error: 'command not found' },
    ],
  );
});

test('two desktop MCP IPC controllers deduplicate notifications via shouldNotify without re-notifying after failover', () => {
  const base = makeBase();
  saveMcpServer(base, 'demo', { type: 'stdio', command: 'node', args: ['-v'] });

  let statuses = [{ name: 'demo', enabled: true, state: 'ready', tools: 2 }];
  const listeners = new Set();
  const fakeHub = {
    getStatuses: () => statuses,
    subscribe: (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    reload: () => {},
  };
  const emit = () => {
    for (const fn of listeners) fn();
  };

  let primary = 'win1';
  const win1Failed = [];
  const win2Failed = [];
  const ipc1 = createMcpIpc({
    base,
    getHub: () => fakeHub,
    shouldNotify: () => primary === 'win1',
    onFailed: (info) => win1Failed.push(info),
    notifyDebounceMs: 0,
  });
  const ipc2 = createMcpIpc({
    base,
    getHub: () => fakeHub,
    shouldNotify: () => primary === 'win2',
    onFailed: (info) => win2Failed.push(info),
    notifyDebounceMs: 0,
  });

  try {
    ipc1.syncHub();
    ipc2.syncHub();

    // `demo` drops from `ready` -> `error`: ONLY primary window (`win1`) notifies.
    statuses = [{ name: 'demo', enabled: true, state: 'error', error: 'process exited' }];
    emit();
    assert.deepEqual(win1Failed, [{ name: 'demo', error: 'process exited' }]);
    assert.deepEqual(win2Failed, []);

    // Primary window closes -> `win2` becomes primary. Because `win2` also tracked the ongoing
    // failure, a retry with a new error message must NOT re-notify for the same outage.
    primary = 'win2';
    ipc1.dispose();
    statuses = [{ name: 'demo', enabled: true, state: 'error', error: 'still failing' }];
    emit();
    assert.deepEqual(win2Failed, []);

    // Once `demo` recovers and later fails again, `win2` notifies once as the new primary.
    statuses = [{ name: 'demo', enabled: true, state: 'ready', tools: 2 }];
    emit();
    statuses = [{ name: 'demo', enabled: true, state: 'error', error: 'second crash' }];
    emit();
    assert.deepEqual(win2Failed, [{ name: 'demo', error: 'second crash' }]);
  } finally {
    ipc1.dispose();
    ipc2.dispose();
    rmSync(base, { recursive: true, force: true });
  }
});

test('createMcpIpc opens what a window adds to its service alone and switches it per service', () => {
  const base = makeBase();
  const other = 'wss://two.example.com:8443/';
  const third = 'wss://three.example.com/';
  const ipc = createMcpIpc({
    base,
    notifyDebounceMs: 0,
    knownServices: () => [SERVICE, other, third],
  });
  try {
    // An entry from before scopes is open to every service.
    saveMcpServer(base, 'legacy', { type: 'stdio', command: 'node' });
    const added = ipc.save(SERVICE, 'mine', { type: 'stdio', command: 'node' });
    assert.equal(added.enabled, true);
    assert.equal(added.otherServices, 0);
    ipc.importJson(SERVICE, JSON.stringify({ pasted: { url: 'https://mcp.example.com/' } }));

    const here = (url) =>
      Object.fromEntries(ipc.load(url).servers.map((item) => [item.name, item]));
    assert.equal(here(SERVICE).legacy.allServices, true);
    assert.equal(here(SERVICE).pasted.enabled, true);
    assert.equal(here(other).mine.enabled, false);
    assert.equal(here(other).mine.state, 'disabled');
    assert.equal(here(other).mine.otherServices, 1);
    assert.equal(here(other).legacy.enabled, true);

    // Closed on one service, an entry open to all stays open to the other services this computer knows.
    assert.equal(ipc.setOpen(other, 'legacy', false), true);
    const onDisk = () => JSON.parse(readFileSync(mcpFile(base), 'utf8')).mcpServers;
    assert.deepEqual(onDisk().legacy.services, [SERVICE, third]);
    assert.equal(here(other).legacy.enabled, false);
    assert.equal(here(SERVICE).legacy.otherServices, 1);

    // Saving an entry again keeps where it is open.
    ipc.save(other, 'mine', { type: 'stdio', command: 'node', args: ['v2'] });
    assert.deepEqual(onDisk().mine.services, [SERVICE]);
    assert.equal(ipc.setOpen(other, 'mine', true), true);
    assert.deepEqual(onDisk().mine.services, [SERVICE, other]);
    assert.equal(ipc.setOpen(SERVICE, 'missing', true), false);
  } finally {
    ipc.dispose();
    rmSync(base, { recursive: true, force: true });
  }
});
