import './zh.mjs';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createHash } from 'node:crypto';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { Config, directories, sameService, serviceKey } from '../src/config.mjs';
import { proxyFor } from '../src/connection.mjs';
import {
  confirmBypassPermissions,
  target,
  validateInteractivePermissionMode,
} from '../src/main.mjs';
import { RESTORE, relay, standby } from '../src/terminal.mjs';
import { readKeys } from '../src/keys.mjs';
import { fit } from '../src/picker.mjs';
import { packageName } from '../src/runtime.mjs';
import { protect, reveal, revealLater } from '../src/secret.mjs';
import { choices, entries, parse, readRemote, save, shown } from '../src/settings.mjs';
import { download, install } from '../src/upgrade.mjs';
import { ccdtProcess } from './fixtures/ccdt.mjs';

test('settings live where each system keeps them, beside the desktop client’s', () => {
  assert.deepEqual(directories({ APPDATA: 'C:\\A' }, 'win32', 'C:\\H'), {
    cli: join('C:\\A', 'ccdt'),
    desktop: join('C:\\A', 'CC Desk Tunnel'),
  });
  assert.equal(
    directories({}, 'darwin', '/h').cli,
    join('/h', 'Library', 'Application Support', 'ccdt'),
  );
  assert.equal(directories({}, 'linux', '/h').desktop, join('/h', '.config', 'CC Desk Tunnel'));
  assert.equal(directories({ CCDT_CONFIG_DIR: '/c' }, 'linux', '/h').cli, '/c');
});

// Agents run several ccdt at once, and each one notes the service it used. On Windows, a file being replaced by one
// process cannot be replaced by another in the same instant.
test('several ccdt saving their settings at once all succeed and leave whole settings', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'ccdt-config-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const paths = { cli: join(root, 'cli'), desktop: join(root, 'desktop') };
  new Config(paths).remember({ url: 'wss://a/ws', fingerprint: '' });
  const module = new URL('../src/config.mjs', import.meta.url).href;
  const script = `const { Config } = await import(${JSON.stringify(module)});
for (let i = 0; i < 40; i++) new Config(${JSON.stringify(paths)}).use('wss://a/ws');`;
  const codes = await Promise.all(
    Array.from(
      { length: 8 },
      () =>
        new Promise((resolve) => {
          const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
            stdio: ['ignore', 'ignore', 'pipe'],
          });
          let error = '';
          child.stderr.on('data', (data) => (error += data));
          child.on('exit', (code) => resolve(code ? error : 0));
        }),
    ),
  );
  assert.deepEqual(codes, Array(8).fill(0));
  assert.equal(new Config(paths).server().url, 'wss://a/ws');
});

test('the desktop client’s device ID is the computer’s; without one ccdt keeps its own', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'ccdt-config-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const paths = { cli: join(root, 'cli'), desktop: join(root, 'desktop') };
  const own = new Config(paths).device();
  assert.equal(new Config(paths).device(), own);
  if (process.platform !== 'win32')
    assert.equal(statSync(join(paths.cli, 'config.json')).mode & 0o777, 0o600);
  mkdirSync(paths.desktop);
  const desktop = '11111111-2222-4333-8444-555555555555';
  writeFileSync(join(paths.desktop, 'settings.json'), JSON.stringify({ deviceId: desktop }));
  assert.equal(new Config(paths).device(), desktop);
  const config = new Config(paths);
  config.remember({ url: 'wss://a/ws', fingerprint: '' });
  config.remember({ url: 'wss://b/ws', fingerprint: '' });
  assert.equal(new Config(paths).server().url, 'wss://b/ws');
  config.forget('wss://b/ws');
  assert.equal(new Config(paths).server().url, 'wss://a/ws');
  assert.equal(
    JSON.parse(readFileSync(join(paths.cli, 'config.json'), 'utf8')).current,
    'wss://a/ws',
  );
});

test('a proxy from the environment, except for loopback and no_proxy addresses', () => {
  const env = { https_proxy: 'http://127.0.0.1:7890', no_proxy: 'internal.example,.lan' };
  assert.equal(proxyFor('wss://example.com/ws', env), 'PROXY 127.0.0.1:7890');
  assert.equal(proxyFor('wss://a.internal.example/ws', env), 'DIRECT');
  assert.equal(proxyFor('wss://box.lan/ws', env), 'DIRECT');
  assert.equal(proxyFor('wss://127.0.0.1:8787/ws', env), 'DIRECT');
  assert.equal(
    proxyFor('wss://example.com/ws', { https_proxy: 'socks5://127.0.0.1:1080' }),
    'DIRECT',
  );
  assert.equal(proxyFor('wss://example.com/ws', {}), 'DIRECT');
});

function fakes() {
  const service = new EventEmitter();
  const sent = [];
  const requests = [];
  service.send = (message) => sent.push(message);
  service.request = async (command) => {
    requests.push(command);
    return { type: 'response', ok: true };
  };
  const input = new PassThrough();
  input.setRawMode = (on) => (input.raw = on);
  const output = new PassThrough();
  output.columns = 120;
  output.rows = 30;
  let shown = '';
  output.on('data', (chunk) => (shown += chunk));
  return { service, sent, requests, input, output, shown: () => shown };
}

test('a named service’s terminal is titled with its name, and the CLI’s titles keep it in front', async () => {
  const f = fakes();
  f.output.isTTY = true;
  const ended = relay(f.service, 's', {}, f.input, f.output, { name: 'M2-开发' });
  await new Promise((resolve) => setImmediate(resolve));
  f.service.emit('message', { type: 'terminal.opened', sessionId: 's', terminalId: 't' });
  f.service.emit('message', {
    type: 'terminal.data',
    sessionId: 's',
    terminalId: 't',
    data: '\x1b]0;✳ 修复\x07画面',
    bytes: 18,
  });
  await new Promise((resolve) => setImmediate(resolve));
  f.service.emit('message', {
    type: 'terminal.closed',
    sessionId: 's',
    terminalId: 't',
    exitCode: 0,
  });
  await ended;
  assert.equal(f.shown(), `\x1b]0;M2-开发\x07\x1b]0;M2-开发 · ✳ 修复\x07画面${RESTORE}`);
  // The service is told what was written, whatever the title made of it.
  assert.deepEqual(
    f.sent.filter((message) => message.type === 'terminal.ack'),
    [{ type: 'terminal.ack', sessionId: 's', terminalId: 't', bytes: 18 }],
  );
});

test('the terminal is shown as it is: output acknowledged once written, keys and size passed on', async () => {
  const f = fakes();
  const sessionId = 's';
  const ended = relay(f.service, sessionId, {}, f.input, f.output);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(f.requests[0], {
    type: 'terminal.open',
    sessionId,
    cols: 120,
    rows: 30,
  });
  assert.equal(f.input.raw, true);
  f.service.emit('message', {
    type: 'terminal.data',
    sessionId,
    terminalId: 'early',
    data: 'x',
    bytes: 1,
  });
  f.service.emit('message', { type: 'terminal.opened', sessionId, terminalId: 't' });
  f.service.emit('message', {
    type: 'terminal.data',
    sessionId,
    terminalId: 't',
    data: '画面',
    bytes: 6,
  });
  f.input.write('hi');
  f.output.columns = 100;
  f.output.emit('resize');
  await new Promise((resolve) => setImmediate(resolve));
  f.service.emit('message', { type: 'terminal.closed', sessionId, terminalId: 't', exitCode: 3 });
  assert.deepEqual(await ended, { how: 'exited', code: 3 });
  assert.equal(f.shown(), `画面${RESTORE}`);
  // The acknowledgment follows the write, so it may come after what was typed meanwhile.
  const byType = (a, b) => a.type.localeCompare(b.type);
  assert.deepEqual(f.sent.toSorted(byType), [
    { type: 'terminal.ack', sessionId, terminalId: 't', bytes: 6 },
    { type: 'terminal.input', sessionId, terminalId: 't', data: 'hi' },
    { type: 'terminal.resize', sessionId, terminalId: 't', cols: 100, rows: 30 },
  ]);
  assert.equal(f.input.raw, false);
});

test('a lost connection, a terminal taken elsewhere and output left behind end the showing, not the terminal', async () => {
  const lost = fakes();
  const one = relay(lost.service, 's', {}, lost.input, lost.output);
  lost.service.emit('end', true);
  assert.deepEqual(await one, { how: 'lost' });
  const taken = fakes();
  const two = relay(taken.service, 's', {}, taken.input, taken.output);
  taken.service.emit('message', { type: 'terminal.opened', sessionId: 's', terminalId: 't' });
  taken.service.emit('message', {
    type: 'terminal.detached',
    sessionId: 's',
    terminalId: 't',
    reason: 'taken',
    by: { name: '家里电脑' },
  });
  assert.deepEqual(await two, { how: 'taken', by: { name: '家里电脑' } });
  const stalled = fakes();
  const three = relay(stalled.service, 's', {}, stalled.input, stalled.output);
  stalled.service.emit('message', { type: 'terminal.opened', sessionId: 's', terminalId: 't' });
  stalled.service.emit('message', {
    type: 'terminal.detached',
    sessionId: 's',
    terminalId: 'other',
    reason: 'stalled',
  });
  stalled.service.emit('message', {
    type: 'terminal.detached',
    sessionId: 's',
    terminalId: 't',
    reason: 'stalled',
  });
  assert.deepEqual(await three, { how: 'stalled' });
});

test('a terminal shown before is opened again by its ID, and one ended elsewhere says by whom', async () => {
  const f = fakes();
  const shown = { terminalId: 't' };
  const ended = relay(f.service, 's', shown, f.input, f.output);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(f.requests[0], {
    type: 'terminal.open',
    sessionId: 's',
    terminalId: 't',
    cols: 120,
    rows: 30,
  });
  f.service.emit('message', { type: 'terminal.opened', sessionId: 's', terminalId: 't' });
  f.service.emit('message', {
    type: 'terminal.closed',
    sessionId: 's',
    terminalId: 't',
    exitCode: 0,
    by: { name: 'Browser', browser: true },
  });
  assert.deepEqual(await ended, {
    how: 'exited',
    code: 0,
    by: { name: 'Browser', browser: true },
  });
});

test('standing by, Enter opens the session again, s picks another, q quits, and a lost connection ends it', async () => {
  for (const [key, how] of [
    ['\r', 'open'],
    ['s', 'pick'],
    ['q', 'quit'],
    ['\x03', 'quit'],
  ]) {
    const f = fakes();
    const chosen = standby(
      f.service,
      '会话已转到 浏览器 · 本机在线',
      '⏎ 重新打开',
      f.input,
      f.output,
    );
    assert.equal(f.input.raw, true);
    f.input.write('x');
    f.input.write(key);
    assert.equal(await chosen, how);
    assert.equal(f.input.raw, false);
    assert.equal(f.shown(), '\r\n会话已转到 浏览器 · 本机在线\r\n⏎ 重新打开\r\n');
    assert.equal(f.service.listenerCount('end'), 0);
  }
  const f = fakes();
  const chosen = standby(f.service, '终端已结束 · 本机在线', '', f.input, f.output);
  f.service.emit('end', true);
  assert.equal(await chosen, 'lost');
  assert.equal(f.input.listenerCount('data'), 0);
});

test('ccdt login offers the services the desktop client signs in to, by their names or addresses, without their tokens', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'ccdt-logins-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const paths = { cli: join(root, 'cli'), desktop: join(root, 'desktop') };
  mkdirSync(join(paths.desktop, 'connections', 'abcdefgh'), { recursive: true });
  mkdirSync(join(paths.desktop, 'shared'), { recursive: true });
  const login = (url, fingerprint) =>
    JSON.stringify({ login: { url, fingerprint, token: 'encrypted' } });
  writeFileSync(join(paths.desktop, 'settings.json'), login('wss://main/ws', 'AA:BB'));
  writeFileSync(
    join(paths.desktop, 'connections', 'abcdefgh', 'settings.json'),
    login('wss://other/ws', ''),
  );
  // The same service written another way, and one not signed in to yet, are not offered again.
  for (const [id, settings] of [
    ['ijklmnop', { login: { url: 'wss://OTHER:443/ws', fingerprint: '' } }],
    ['qrstuvwx', { login: { url: 'wss://typo/ws', fingerprint: '' }, pending: 1 }],
  ]) {
    mkdirSync(join(paths.desktop, 'connections', id), { recursive: true });
    writeFileSync(
      join(paths.desktop, 'connections', id, 'settings.json'),
      JSON.stringify(settings),
    );
  }
  writeFileSync(
    join(paths.desktop, 'shared', 'connections.json'),
    JSON.stringify([{ id: 'abcdefgh', name: '家里' }]),
  );
  const config = new Config(paths);
  assert.deepEqual(config.desktopLogins(), [
    { url: 'wss://main/ws', fingerprint: 'AA:BB', name: 'main/ws' },
    { url: 'wss://other/ws', fingerprint: '', name: '家里' },
  ]);
  // Its names are found by the service, however the address is written.
  assert.equal(config.names().get(serviceKey('wss://Other:443/ws')), '家里');
  assert.ok(sameService('wss://Other:443/ws', 'wss://other/ws'));
  assert.ok(!sameService('wss://other/a/ws', 'wss://other/b/ws'));
});

// Three services signed in to, the desktop client calling one of them 公司.
function signedIn(t) {
  const root = mkdtempSync(join(tmpdir(), 'ccdt-servers-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const paths = { cli: join(root, 'cli'), desktop: join(root, 'desktop') };
  mkdirSync(paths.cli, { recursive: true });
  mkdirSync(join(paths.desktop, 'shared'), { recursive: true });
  writeFileSync(
    join(paths.desktop, 'settings.json'),
    JSON.stringify({ login: { url: 'wss://tunnel.example.com/ws', fingerprint: '' } }),
  );
  writeFileSync(
    join(paths.desktop, 'shared', 'connections.json'),
    JSON.stringify([{ id: '', name: '公司' }]),
  );
  // Written by a ccdt before services said when they were last used.
  writeFileSync(
    join(paths.cli, 'config.json'),
    JSON.stringify({
      servers: [
        { url: 'wss://tunnel.example.com/ws', fingerprint: '' },
        { url: 'wss://tokyo.example.net/ws', fingerprint: '' },
        { url: 'wss://tokyo-2.example.net/ws', fingerprint: '' },
      ],
      current: 'wss://tokyo.example.net/ws',
    }),
  );
  return paths;
}

test('a service is named by its address, the desktop client’s name for it or its host, or a part that tells it apart', (t) => {
  const config = new Config(signedIn(t));
  const urls = (wanted) => config.find(wanted).map((server) => server.url);
  assert.deepEqual(urls('公司'), ['wss://tunnel.example.com/ws']);
  assert.deepEqual(urls('TUNNEL'), ['wss://tunnel.example.com/ws']);
  assert.deepEqual(urls('tokyo.example.net'), ['wss://tokyo.example.net/ws']);
  assert.deepEqual(urls('wss://tokyo-2.example.net/ws'), ['wss://tokyo-2.example.net/ws']);
  assert.deepEqual(urls('tokyo'), ['wss://tokyo.example.net/ws', 'wss://tokyo-2.example.net/ws']);
  assert.deepEqual(urls('osaka'), []);
});

test('the service connected to last is the one used when none is named, whatever another ccdt wrote meanwhile', (t) => {
  const paths = signedIn(t);
  const config = new Config(paths);
  assert.equal(config.server().url, 'wss://tokyo.example.net/ws');
  const other = new Config(paths);
  other.remember({ url: 'wss://osaka.example.net/ws', fingerprint: '' });
  config.use('wss://tunnel.example.com/ws');
  const read = new Config(paths);
  assert.equal(read.server().url, 'wss://tunnel.example.com/ws');
  assert.ok(read.find('osaka').length, 'a service another ccdt signed in to meanwhile is kept');
  assert.ok(read.find('tunnel')[0].usedAt);
  read.use('wss://tokyo-2.example.net/ws', false);
  const chosen = new Config(paths);
  assert.equal(chosen.server().url, 'wss://tokyo-2.example.net/ws');
  assert.equal(chosen.find('tokyo-2')[0].usedAt, undefined, 'chosen, not yet connected to');
});

test('naming a service none or several answer, or choosing one away from a terminal, stops before connecting', async (t) => {
  const paths = signedIn(t);
  const run = ccdtProcess(t);
  const ccdt = (...args) =>
    run(args, {
      env: {
        CCDT_CONFIG_DIR: paths.cli,
        APPDATA: join(paths.desktop, '..'),
        CC_DESK_TUNNEL_SERVICE: '',
      },
    });
  const none = await ccdt('sessions', '--server', 'osaka');
  assert.equal(none.status, 1);
  assert.match(none.stderr, /没有登录过 osaka/);
  assert.match((await ccdt('sessions', '--server', 'tokyo')).stderr, /有几个服务端都符合 tokyo/);
  assert.match((await ccdt('-s')).stderr, /选服务端需要在终端里运行/);
  const listed = await ccdt('server');
  assert.equal(listed.status, 0);
  assert.match(listed.stderr, /tokyo\.example\.net .*（当前）/);
});

test('upgrading with no service saved says to log in, rather than failing inside the upgrade', () => {
  const root = mkdtempSync(join(tmpdir(), 'ccdt-upgrade-cli-'));
  try {
    const result = spawnSync(process.execPath, ['apps/cli/bin/ccdt.mjs', 'upgrade'], {
      encoding: 'utf8',
      input: '',
      env: { ...process.env, CCDT_CONFIG_DIR: join(root, 'cli'), APPDATA: join(root, 'appdata') },
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr + result.stdout, /还没有登录服务端/);
    assert.doesNotMatch(result.stderr + result.stdout, /before initialization/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a token handed over by the desktop client is saved without connecting to check it', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'ccdt-handover-'));
  try {
    const run = ccdtProcess(t);
    const ccdt = (args, input = '') =>
      run(args, {
        input,
        env: { CCDT_CONFIG_DIR: join(root, 'cli'), APPDATA: join(root, 'appdata') },
      });
    // An address that resolves nowhere: connecting to it could only fail.
    const login = await ccdt(
      ['login', 'wss://nowhere.invalid/ws', '--token-stdin', '--no-verify', '--no-save'],
      's'.repeat(32),
    );
    assert.equal(login.status, 0, login.stderr);
    assert.match(login.stderr, /已登录 wss:\/\/nowhere\.invalid\/ws/);
    assert.doesNotMatch(login.stderr, /正在验证/);
    assert.match((await ccdt(['server'])).stderr, /nowhere\.invalid/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('reading keys leaves the input open for the terminal shown next', async () => {
  const input = new PassThrough();
  input.setRawMode = (on) => (input.raw = on);
  const reading = readKeys(input, (key) => (key === '\r' ? 'chosen' : undefined));
  input.write('a');
  input.write('\r');
  assert.equal(await reading, 'chosen');
  assert.equal(input.raw, false);
  assert.equal(input.destroyed, false);
  const again = readKeys(input, (key) => key);
  input.write('b');
  assert.equal(await again, 'b');
});

// A Linux server over SSH has the Secret Service's command at times, but no desktop session for it to work in.
test(
  'a token goes to the Secret Service where it works, and to the settings file where it does not',
  {
    skip: process.platform === 'win32',
  },
  async (t) => {
    const directory = mkdtempSync(join(tmpdir(), 'ccdt-secret-'));
    const path = process.env.PATH;
    t.after(() => {
      process.env.PATH = path;
      rmSync(directory, { recursive: true, force: true });
    });
    const tool = join(directory, 'secret-tool');
    process.env.PATH = `${directory}:${path}`;
    writeFileSync(
      tool,
      '#!/bin/sh\necho "Cannot autolaunch D-Bus without X11 $DISPLAY" >&2\nexit 1\n',
    );
    chmodSync(tool, 0o755);
    assert.deepEqual(protect('wss://a.test/ws', 'token-1', 'linux'), {
      store: 'file',
      data: 'token-1',
    });
    const kept = join(directory, 'kept');
    writeFileSync(
      tool,
      `#!/bin/sh\ncase "$1" in store) cat > '${kept}';; lookup) cat '${kept}';; esac\n`,
    );
    const stored = protect('wss://a.test/ws', 'token-2', 'linux');
    assert.deepEqual(stored, { store: 'secret-service' });
    assert.equal(reveal('wss://a.test/ws', stored), 'token-2');
    // Read without holding ccdt up, the same.
    assert.equal(await revealLater('wss://a.test/ws', stored), 'token-2');
    assert.equal(
      await revealLater('wss://a.test/ws', { store: 'file', data: 'token-3' }),
      'token-3',
    );
    writeFileSync(tool, '#!/bin/sh\nexit 1\n');
    assert.equal(await revealLater('wss://a.test/ws', stored), undefined);
  },
);

test('a list entry is cut to the terminal, Chinese taking two columns and colours none', () => {
  assert.equal(fit('今天 10:00  会话', 40), '今天 10:00  会话');
  assert.equal(fit('项目项目项目', 8), '项目项\x1b[0m…');
  assert.equal(fit('ab\x1b[2mcdef\x1b[0m', 5), 'ab\x1b[2mcd\x1b[0m…');
});

test('each system has the ccdt package of its own name on the release page', () => {
  assert.equal(packageName('0.3.9', 'win32-x64'), 'ccdt-0.3.9-windows-x64.zip');
  assert.equal(packageName('0.3.9', 'darwin-arm64'), 'ccdt-0.3.9-mac-arm64.tar.gz');
  assert.equal(packageName('0.3.9', 'linux-arm64'), 'ccdt-0.3.9-linux-arm64.tar.gz');
  assert.equal(packageName('0.3.9', 'win32-arm64'), undefined);
});

test("a downloaded package is used only when it matches the release's checksum", async () => {
  const body = Buffer.from('package');
  const name = 'ccdt-0.3.9-linux-x64.tar.gz';
  const sum = createHash('sha256').update(body).digest('hex');
  const asked = [];
  const release =
    (sums, served = body) =>
    async (url) => {
      asked.push(url);
      return url.endsWith('/SHA256SUMS')
        ? new Response(sums)
        : url.endsWith(`/${name}`)
          ? new Response(served)
          : new Response('', { status: 404 });
    };
  const fetched = await download('0.3.9', {
    system: 'linux-x64',
    get: release(`${'0'.repeat(64)}  other.zip\n${sum}  ${name}\n`),
  });
  assert.equal(fetched.name, name);
  assert.deepEqual(fetched.body, body);
  assert.match(asked[0], /\/releases\/download\/v0\.3\.9\/SHA256SUMS$/);
  await assert.rejects(
    download('0.3.9', { system: 'linux-x64', get: release(`${sum}  ${name}\n`, 'tampered') }),
    /校验不符/,
  );
  await assert.rejects(
    download('0.3.9', { system: 'linux-x64', get: release(`${sum}  other.zip\n`) }),
    /没有/,
  );
  await assert.rejects(
    download('0.3.9', { system: 'win32-arm64', get: release('') }),
    /没有这个系统/,
  );
});

test('the package is put in place by the install script it carries', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'ccdt-upgrade-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const marker = join(root, 'installed');
  mkdirSync(join(root, 'ccdt'));
  const windows = process.platform === 'win32';
  const tar = windows
    ? join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe')
    : 'tar';
  const name = windows ? 'ccdt.zip' : 'ccdt.tar.gz';
  // A stand-in for the script, which tells how it was run.
  if (windows)
    writeFileSync(
      join(root, 'ccdt', 'install.ps1'),
      `Set-Content -LiteralPath '${marker.replaceAll("'", "''")}' -Value ran`,
    );
  else {
    writeFileSync(join(root, 'ccdt', 'install.sh'), `#!/bin/sh\necho ran > '${marker}'\n`);
    chmodSync(join(root, 'ccdt', 'install.sh'), 0o755);
  }
  execFileSync(
    tar,
    windows
      ? ['-a', '-cf', join(root, name), '-C', root, 'ccdt']
      : ['-czf', join(root, name), '-C', root, 'ccdt'],
  );
  install({ name, body: readFileSync(join(root, name)) });
  assert.equal(readFileSync(marker, 'utf8').trim(), 'ran');
  // A script that fails says so.
  if (windows) writeFileSync(join(root, 'ccdt', 'install.ps1'), "throw 'in use'");
  else writeFileSync(join(root, 'ccdt', 'install.sh'), "#!/bin/sh\necho 'in use' >&2\nexit 1\n");
  rmSync(join(root, name));
  execFileSync(
    tar,
    windows
      ? ['-a', '-cf', join(root, name), '-C', root, 'ccdt']
      : ['-czf', join(root, name), '-C', root, 'ccdt'],
  );
  assert.throws(
    () => install({ name, body: readFileSync(join(root, name)) }),
    /没有装上：[\s\S]*in use/,
  );
});

test('ccdt’s settings: its own waits, the service’s and Claude Code’s with the desktop client’s words', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'ccdt-settings-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const config = new Config({ cli: join(root, 'cli'), desktop: join(root, 'desktop') });
  const remote = {
    compaction: { enabled: false, afterMinutes: 50, minTokens: 100_000 },
    cli: {
      autoCompactEnabled: null,
      autoCompactWindow: 250_000,
      fastMode: null,
      fallbackModel: ['sonnet'],
      toolSearch: null,
      todoTools: null,
    },
    web: { enabled: true, url: 'https://work.example.com/desk/' },
  };
  const list = entries({ waits: { ssh: 20 }, ...remote });
  const named = (name) => list.find((entry) => entry.name === name);
  // The groups in the desktop client's order, each item once, and what is not here yet said so.
  assert.deepEqual(
    [...new Set(list.map((entry) => entry.group.split(' · ')[0]))],
    ['本机', '服务端', 'Claude Code'],
  );
  assert.equal(new Set(list.map((entry) => entry.name)).size, list.length);
  assert.equal(shown(named('connection.ssh')), '20 秒');
  assert.equal(shown(named('connection.ready')), '45 秒（默认）');
  assert.equal(shown(named('compaction.enabled')), '关闭');
  assert.equal(shown(named('compaction.minTokens')), '100K tokens');
  assert.equal(shown(named('web.enabled')), '开启');
  assert.equal(shown(named('cli.autoCompactEnabled')), '默认（开启）');
  assert.equal(shown(named('cli.fastMode')), '默认（关闭）');
  assert.equal(shown(named('cli.toolSearch')), '默认（自动）');
  // A value set by hand that is not among the choices is still one of them.
  assert.equal(shown(named('cli.autoCompactWindow')), '250K tokens');
  assert.equal(shown(named('cli.fallbackModel')), 'sonnet');
  assert.equal(shown(named('cli.instructions')), '暂不支持');
  assert.deepEqual(choices(named('cli.autoCompactEnabled')), [
    [null, '默认（开启）'],
    [true, '开启'],
    [false, '关闭'],
  ]);
  assert.deepEqual(choices(named('cli.fastMode'))[0], [null, '默认（关闭）']);
  // What is written on the command line, in either language, and what will not do.
  assert.equal(parse(named('compaction.enabled'), 'on'), true);
  assert.equal(parse(named('cli.autoCompactEnabled'), '关闭'), false);
  assert.equal(parse(named('cli.autoCompactEnabled'), 'default'), null);
  assert.equal(parse(named('compaction.afterMinutes'), '45'), 45);
  assert.equal(parse(named('connection.ssh'), '30'), 30);
  assert.deepEqual(parse(named('cli.fallbackModel'), 'sonnet， haiku'), ['sonnet', 'haiku']);
  assert.throws(() => parse(named('compaction.enabled'), 'default'), /on 或 off/);
  assert.throws(() => parse(named('connection.ssh'), '3'), /5–600/);
  assert.throws(() => parse(named('compaction.afterMinutes'), '42'), /可选/);
  assert.throws(() => parse(named('cli.instructions'), 'x'), /\/memory/);
  // ccdt keeps its waits; the rest goes to the service as the desktop client sends it.
  const requests = [];
  const service = { request: async (command) => (requests.push(command), { type: 'response' }) };
  await save(named('connection.connect'), 30, { config, service });
  await save(named('connection.connect'), null, { config, service });
  await save(named('connection.ready'), 90, { config, service });
  assert.deepEqual(JSON.parse(readFileSync(config.path, 'utf8')).waits, { ready: 90 });
  // ccdt's language is its own too, the system's until one is chosen, and is taken at once.
  assert.equal(shown(named('ccdt.language')), '跟随系统');
  assert.deepEqual(choices(named('ccdt.language')), [
    [null, '跟随系统'],
    ['zh-CN', '简体中文'],
    ['en', 'English'],
  ]);
  assert.equal(parse(named('ccdt.language'), 'EN'), 'en');
  assert.equal(parse(named('ccdt.language'), 'default'), null);
  await save(named('ccdt.language'), 'en', { config, service });
  assert.equal(new Config(config.paths).language, 'en');
  assert.equal(shown(entries({ language: 'en' })[0]), 'English');
  assert.equal(entries()[0].title, 'ccdt language');
  await save(named('ccdt.language'), null, { config, service });
  assert.equal(JSON.parse(readFileSync(config.path, 'utf8')).language, undefined);
  assert.equal(entries()[0].title, 'ccdt 的语言');
  // The compose box is on until switched off, and only off is kept.
  await save(named('ccdt.compose'), parse(named('ccdt.compose'), 'off'), { config, service });
  assert.equal(new Config(config.paths).compose, false);
  // Another key for it is kept by its name, Ctrl+] as nothing; and so is starting with the box open.
  await save(named('ccdt.compose'), parse(named('ccdt.compose'), 'F2'), { config, service });
  assert.equal(new Config(config.paths).compose, 'f2');
  assert.equal(
    shown(entries({ compose: 'f2' }).find((entry) => entry.name === 'ccdt.compose')),
    'F2',
  );
  await save(named('ccdt.compose'), parse(named('ccdt.compose'), 'ctrl+]'), { config, service });
  assert.equal(JSON.parse(readFileSync(config.path, 'utf8')).compose, undefined);
  await save(named('ccdt.composeOpen'), parse(named('ccdt.composeOpen'), 'on'), {
    config,
    service,
  });
  assert.equal(new Config(config.paths).composeOpen, true);
  await save(named('ccdt.composeOpen'), false, { config, service });
  assert.equal(JSON.parse(readFileSync(config.path, 'utf8')).composeOpen, undefined);
  await save(named('compaction.afterMinutes'), 45, { config, service });
  await save(named('web.enabled'), false, { config, service });
  await save(named('cli.autoCompactEnabled'), null, { config, service });
  assert.deepEqual(requests, [
    { type: 'compaction.update', values: { afterMinutes: 45 } },
    { type: 'web.settings.update', values: { enabled: false } },
    { type: 'settings.update', values: { autoCompactEnabled: null } },
  ]);
  // Without a service only this computer's settings are listed.
  assert.deepEqual(
    entries({})
      .filter((entry) => entry.kind !== 'pending')
      .map((entry) => entry.name),
    [
      'ccdt.language',
      'ccdt.compose',
      'ccdt.composeOpen',
      'ccdt.bypassPermissions',
      'connection.connect',
      'connection.ssh',
      'connection.ready',
    ],
  );
});

test('ccdt offers the shell Claude should prefer on Windows, Git Bash once the computer has it', async () => {
  const here = { id: 'x', name: 'pc', ready: true, shells: ['pwsh', 'bash'] };
  const shell = (device) =>
    entries({ here: device }).find((entry) => entry.name === 'device.shell');
  assert.equal(shell({ ...here, platform: 'darwin', shells: ['zsh'] }), undefined);
  assert.equal(shell(undefined), undefined);
  // Without Git Bash it is listed as not found, and choosing it says how to get it.
  const alone = shell({ ...here, shells: ['pwsh'] });
  assert.deepEqual(
    choices(alone).map(([, words]) => words),
    ['不指定', 'PowerShell 7', 'Git Bash（未检测到）'],
  );
  const asked = [];
  const quiet = { request: async (command) => (asked.push(command), { type: 'response' }) };
  await assert.rejects(save(alone, 'bash', { service: quiet }), /安装 Git for Windows/);
  await save(alone, 'pwsh', { service: quiet });
  assert.deepEqual(asked, [{ type: 'device.shell', shell: 'pwsh' }]);
  const entry = shell(here);
  assert.equal(entry.group, '本机');
  assert.equal(shown(entry), '不指定');
  assert.equal(shown(shell({ ...here, shell: 'bash' })), 'Git Bash');
  assert.deepEqual(
    choices(entry).map(([value]) => value),
    [null, 'pwsh', 'bash'],
  );
  assert.equal(parse(entry, 'bash'), 'bash');
  assert.equal(parse(entry, 'PowerShell 7'), 'pwsh');
  assert.equal(parse(entry, 'default'), null);
  assert.throws(() => parse(entry, 'zsh'), /可选：pwsh、bash、default/);
  // It goes to the service, which keeps it for this computer.
  const requests = [];
  const service = { request: async (command) => (requests.push(command), { type: 'response' }) };
  await save(entry, 'bash', { service });
  await save(entry, null, { service });
  assert.deepEqual(requests, [
    { type: 'device.shell', shell: 'bash' },
    { type: 'device.shell', shell: null },
  ]);
});

// A stand-in connection to the service: its channel fails to get ready unless `ready`; `drop` loses it. With
// `tunnel` false it opened no channel of its own.
function standIn(ready = true, tunnel = true) {
  let ended;
  const service = {
    tunnel,
    ended: false,
    closed: new Promise((resolve) => (ended = resolve)),
    channel: async () => {
      if (!ready) throw new Error('本机的执行通道没有就绪。');
    },
    drop: () => {
      service.ended = true;
      ended();
    },
    close: async () => service.drop(),
  };
  return service;
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
async function online(connect) {
  const { stayOnline } = await import('../src/online.mjs');
  const said = [];
  const marked = [];
  const watched = [];
  let stop;
  const done = stayOnline({
    connect,
    say: (line) => said.push(line),
    mark: (on) => marked.push(on),
    watch: (service) => (watched.push(service), () => watched.push('unwatched')),
    stop: new Promise((resolve) => (stop = resolve)),
    wait: async () => {},
    now: () => ({ toLocaleString: () => 'T' }),
  });
  return { said, marked, watched, stop: () => stop(), done };
}

test('ccdt online stays online without a terminal, signing in again after a loss until it is stopped', async () => {
  const given = [standIn(), standIn()];
  const asked = [];
  const run = await online(async (again) => {
    asked.push(again);
    // The network is away at the first try after the loss.
    if (asked.length === 2) throw new Error('连接失败。');
    return given[asked.length === 1 ? 0 : 1];
  });
  await settle();
  const here = /^T 已在线：Claude 可以在这台电脑（.+）上执行命令。$/;
  assert.match(run.said[0], here);
  given[0].drop();
  await settle();
  // Signed in again quietly, after the failed try.
  assert.deepEqual(asked, [false, true, true]);
  assert.equal(run.said[1], 'T 连接断开，正在重连……');
  assert.match(run.said[2], here);
  run.stop();
  assert.equal(await run.done, 0);
  assert.equal(given[1].ended, true);
  assert.equal(run.said.length, 3);
  // Said online while it was, for the windows of ccdt to use its channel.
  assert.deepEqual(run.marked, [true, false, true, false]);
});

test('ccdt online ends on a refused token, and where the channel does not get ready', async () => {
  const lost = standIn();
  const refused = await online(async (again) => {
    if (!again) return lost;
    throw Object.assign(new Error('服务凭据不正确。'), { code: 'unauthorized' });
  });
  await settle();
  lost.drop();
  await assert.rejects(refused.done, /服务凭据不正确/);
  const stuck = standIn(false);
  const unready = await online(async () => stuck);
  await assert.rejects(unready.done, /执行通道没有就绪/);
  assert.equal(stuck.ended, true);
});

test('ccdt online leaves the commands to the desktop client while it carries them, and takes them over after', async () => {
  const desktop = standIn(true, false);
  const own = standIn();
  const asked = [];
  const run = await online(async (again, mine) => {
    asked.push([again, mine]);
    return asked.length === 1 ? desktop : own;
  });
  await settle();
  assert.equal(
    run.said[0],
    'T 已在线（' + hostname() + '）：命令经桌面客户端执行，它断开后由这里接管。',
  );
  // Not said online for the windows of ccdt: they find the desktop client's channel themselves.
  assert.deepEqual(run.marked, []);
  assert.deepEqual(run.watched, [desktop]);
  // The desktop client went: the watch lets the connection go, and it is signed in again at once with a channel.
  desktop.handover = true;
  desktop.drop();
  await settle();
  assert.deepEqual(asked, [
    [false, false],
    [true, true],
  ]);
  assert.equal(run.said[1], 'T 桌面客户端已断开，正在接管执行通道……');
  assert.match(run.said[2], /^T 已在线：/);
  assert.deepEqual(run.marked, [false, true]);
  assert.deepEqual(run.watched, [desktop, 'unwatched']);
  run.stop();
  assert.equal(await run.done, 0);
  // Where the desktop client's channel is not up after all, ccdt online opens its own at once.
  const unready = standIn(false, false);
  const asked2 = [];
  const late = await online(async (again, mine) => {
    asked2.push([again, mine]);
    return asked2.length === 1 ? unready : standIn();
  });
  await settle();
  assert.equal(unready.ended, true);
  assert.deepEqual(asked2, [
    [false, false],
    [true, true],
  ]);
  assert.match(late.said.at(-1), /^T 已在线：/);
  late.stop();
  assert.equal(await late.done, 0);
});

test('ccdt sees the execution channel of a desktop client of this computer, for the same service alone', async (t) => {
  const { desktopCarries } = await import('../src/online.mjs');
  const connections = createRequire(import.meta.url)('../../desktop/electron/connections.cjs');
  const base = mkdtempSync(join(tmpdir(), 'ccdt-desktop-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const url = 'wss://example.invalid/ws';
  assert.equal(desktopCarries(base, url), false);
  mkdirSync(join(base, 'connections', 'abcd1234'), { recursive: true });
  mkdirSync(join(base, 'connections', 'efgh5678'), { recursive: true });
  assert.equal(desktopCarries(base, url), false);
  // Written as the desktop client writes it.
  connections.carrying(base, 'efgh5678', url, true);
  assert.equal(desktopCarries(base, url), true);
  assert.equal(
    desktopCarries(base, 'wss://EXAMPLE.invalid:443/ws'),
    sameService(url, 'wss://EXAMPLE.invalid:443/ws'),
  );
  assert.equal(desktopCarries(base, 'wss://other.invalid/ws'), false);
  connections.carrying(base, 'efgh5678', url, false);
  assert.equal(desktopCarries(base, url), false);
  // A desktop client that ended without saying so.
  const gone = spawnSync(process.execPath, ['-e', 'console.log(process.pid)'], {
    encoding: 'utf8',
  });
  writeFileSync(
    join(base, 'connections', 'abcd1234', 'online.json'),
    JSON.stringify({ pid: Number(gone.stdout.trim()), url }),
  );
  assert.equal(desktopCarries(base, url), false);
});

test('a window of ccdt uses the channel of ccdt online while that runs, for the same service alone', async (t) => {
  const { markOnline, onlineAt } = await import('../src/online.mjs');
  const directory = mkdtempSync(join(tmpdir(), 'ccdt-online-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'online.json');
  const url = 'wss://example.invalid/ws';
  assert.equal(onlineAt(path, url), false);
  const mark = markOnline(path, url);
  mark(true);
  assert.equal(onlineAt(path, url), true);
  assert.equal(onlineAt(path, 'wss://other.invalid/ws'), false);
  mark(false);
  assert.equal(onlineAt(path, url), false);
  // A process that is gone, and another's mark, which this one leaves alone.
  const gone = spawnSync(process.execPath, ['-e', 'console.log(process.pid)'], {
    encoding: 'utf8',
  });
  markOnline(path, url, Number(gone.stdout.trim()))(true);
  assert.equal(onlineAt(path, url), false);
  mark(false);
  assert.equal(existsSync(path), true);
});

test('target follows CC_DESK_TUNNEL_SERVICE when signed in, keeps --server/-s higher, and fails when not signed in', async (t) => {
  const paths = signedIn(t);
  const config = new Config(paths);

  // Unset or blank env uses the current server.
  assert.equal((await target(config, {}, {})).url, 'wss://tokyo.example.net/ws');
  assert.equal(
    (await target(config, {}, { CC_DESK_TUNNEL_SERVICE: '  ' })).url,
    'wss://tokyo.example.net/ws',
  );

  // Matching CC_DESK_TUNNEL_SERVICE (compared with sameService: case + default port) is chosen without changing current.
  const followed = await target(
    config,
    {},
    { CC_DESK_TUNNEL_SERVICE: 'wss://TUNNEL.example.com:443/ws' },
  );
  assert.equal(followed.url, 'wss://tunnel.example.com/ws');
  assert.equal(config.current, 'wss://tokyo.example.net/ws');

  // Explicit --server and -s still take precedence over CC_DESK_TUNNEL_SERVICE (signed in or not).
  assert.equal(
    (
      await target(
        config,
        { server: 'tokyo-2' },
        { CC_DESK_TUNNEL_SERVICE: 'wss://tunnel.example.com/ws' },
      )
    ).url,
    'wss://tokyo-2.example.net/ws',
  );
  assert.equal(
    (
      await target(
        config,
        { server: 'tokyo-2' },
        { CC_DESK_TUNNEL_SERVICE: 'wss://osaka.example.net/ws' },
      )
    ).url,
    'wss://tokyo-2.example.net/ws',
  );

  if (!process.stdin.isTTY) {
    await assert.rejects(
      target(config, { select: true }, { CC_DESK_TUNNEL_SERVICE: 'wss://tunnel.example.com/ws' }),
      /选服务端需要在终端里运行/,
    );
    await assert.rejects(
      target(config, { select: true }, { CC_DESK_TUNNEL_SERVICE: 'wss://osaka.example.net/ws' }),
      /选服务端需要在终端里运行/,
    );
  }

  // Unsigned-in CC_DESK_TUNNEL_SERVICE fails directly without falling back to current.
  await assert.rejects(
    target(config, {}, { CC_DESK_TUNNEL_SERVICE: 'wss://osaka.example.net/ws' }),
    /ccdt 没有登录 osaka\.example\.net：用 --server 指定要用的服务端/,
  );

  // When the desktop client has a name for the unsigned-in caller service, the error uses that name.
  mkdirSync(join(paths.desktop, 'connections', 'osaka-conn'), { recursive: true });
  writeFileSync(
    join(paths.desktop, 'connections', 'osaka-conn', 'settings.json'),
    JSON.stringify({ login: { url: 'wss://osaka.example.net/ws', fingerprint: '' } }),
  );
  writeFileSync(
    join(paths.desktop, 'shared', 'connections.json'),
    JSON.stringify([
      { id: '', name: '公司' },
      { id: 'osaka-conn', name: '大阪' },
    ]),
  );
  await assert.rejects(
    target(config, {}, { CC_DESK_TUNNEL_SERVICE: 'wss://osaka.example.net/ws' }),
    /ccdt 没有登录 大阪：用 --server 指定要用的服务端/,
  );
});

test('ccdt bin follows CC_DESK_TUNNEL_SERVICE without overwriting current, respects --server, and fails when caller is not signed in', async (t) => {
  const { X509Certificate, randomUUID } = await import('node:crypto');
  const { once } = await import('node:events');
  const { createServer: createHttpsServer } = await import('node:https');
  const { WebSocketServer } = await import('ws');
  const { PROTOCOL_VERSION } = await import('@cc-desk-tunnel/protocol');
  const { defaultCertificate } = await import('../../server/test/fixtures/web-certificates.ts');

  const fingerprint = new X509Certificate(defaultCertificate.cert).fingerprint256;

  async function startMock(label) {
    const https = createHttpsServer(defaultCertificate);
    const wss = new WebSocketServer({ server: https, path: '/ws' });
    https.listen(0, '127.0.0.1');
    await once(https, 'listening');
    const port = https.address().port;
    const url = `wss://127.0.0.1:${port}/ws`;
    const hits = [];
    wss.on('connection', (socket) => {
      hits.push(label);
      socket.once('message', () => {
        socket.send(
          JSON.stringify({
            type: 'ready',
            protocolVersion: PROTOCOL_VERSION,
            connectionId: randomUUID(),
            adapter: 'claude-code',
            version: '0.3.25',
            sessions: [
              {
                id: randomUUID(),
                title: `session-${label}`,
                projectPath: '/work',
                createdAt: '2026-12-01T00:00:00.000Z',
                updatedAt: '2026-12-01T00:00:00.000Z',
                activeRun: null,
              },
            ],
            projects: [],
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
    return { url, port, hits };
  }

  const serverA = await startMock('alpha');
  const serverB = await startMock('beta');

  const root = mkdtempSync(join(tmpdir(), 'ccdt-follow-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const paths = directories(
    { APPDATA: root, XDG_CONFIG_HOME: root, CCDT_CONFIG_DIR: join(root, 'ccdt') },
    process.platform,
    root,
  );
  mkdirSync(paths.cli, { recursive: true });
  mkdirSync(join(paths.desktop, 'connections', 'conn-b'), { recursive: true });
  mkdirSync(join(paths.desktop, 'shared'), { recursive: true });
  writeFileSync(
    join(paths.desktop, 'settings.json'),
    JSON.stringify({ login: { url: serverA.url, fingerprint } }),
  );
  writeFileSync(
    join(paths.desktop, 'connections', 'conn-b', 'settings.json'),
    JSON.stringify({ login: { url: serverB.url, fingerprint } }),
  );
  writeFileSync(
    join(paths.desktop, 'shared', 'connections.json'),
    JSON.stringify([
      { id: '', name: 'alpha-srv' },
      { id: 'conn-b', name: 'beta-srv' },
    ]),
  );
  writeFileSync(
    join(paths.cli, 'config.json'),
    JSON.stringify({
      servers: [
        { url: serverA.url, fingerprint, token: { store: 'file', data: 'tok-a' } },
        { url: serverB.url, fingerprint, token: { store: 'file', data: 'tok-b' } },
      ],
      current: serverA.url,
      language: 'zh-CN',
    }),
  );

  const run = ccdtProcess(t);
  const runCcdt = (args, extraEnv = {}) =>
    run(args, {
      env: {
        APPDATA: root,
        XDG_CONFIG_HOME: root,
        HOME: root,
        USERPROFILE: root,
        CCDT_CONFIG_DIR: paths.cli,
        CC_DESK_TUNNEL_SERVICE: '',
        ...extraEnv,
      },
    });

  const savedCurrent = () =>
    JSON.parse(readFileSync(join(paths.cli, 'config.json'), 'utf8')).current;

  // 1. Without CC_DESK_TUNNEL_SERVICE: connects to current (A).
  const plain = await runCcdt(['sessions', '--all', '--json']);
  assert.equal(plain.status, 0, plain.stderr);
  assert.equal(JSON.parse(plain.stdout)[0].title, 'session-alpha');
  assert.equal(plain.stderr, '');
  assert.equal(savedCurrent(), serverA.url);

  // 2. With CC_DESK_TUNNEL_SERVICE=B (signed in): connects to B and does NOT overwrite current (stays A).
  const followB = await runCcdt(['sessions', '--all', '--json'], {
    CC_DESK_TUNNEL_SERVICE: `WSS://127.0.0.1:${serverB.port}/ws`,
  });
  assert.equal(followB.status, 0, followB.stderr);
  assert.equal(JSON.parse(followB.stdout)[0].title, 'session-beta');
  assert.equal(followB.stderr, '');
  assert.equal(savedCurrent(), serverA.url);

  // 3. With CC_DESK_TUNNEL_SERVICE=B and explicit --server alpha-srv: --server wins, current stays A.
  const overrideA = await runCcdt(['--server', 'alpha-srv', 'sessions', '--all', '--json'], {
    CC_DESK_TUNNEL_SERVICE: serverB.url,
  });
  assert.equal(overrideA.status, 0, overrideA.stderr);
  assert.equal(JSON.parse(overrideA.stdout)[0].title, 'session-alpha');
  assert.equal(overrideA.stderr, '');
  assert.equal(savedCurrent(), serverA.url);

  // 4. With CC_DESK_TUNNEL_SERVICE=A and explicit --server beta-srv: connects to B, current still stays A.
  const overrideB = await runCcdt(['--server', 'beta-srv', 'sessions', '--all', '--json'], {
    CC_DESK_TUNNEL_SERVICE: serverA.url,
  });
  assert.equal(overrideB.status, 0, overrideB.stderr);
  assert.equal(JSON.parse(overrideB.stdout)[0].title, 'session-beta');
  assert.equal(overrideB.stderr, '');
  assert.equal(savedCurrent(), serverA.url);

  // 5. With unsigned-in CC_DESK_TUNNEL_SERVICE: fails directly without connecting or touching config.json.
  const configBefore = readFileSync(join(paths.cli, 'config.json'), 'utf8');
  const hitsABefore = serverA.hits.length;
  const hitsBBefore = serverB.hits.length;

  const unlogged = await runCcdt(['sessions', '--all', '--json'], {
    CC_DESK_TUNNEL_SERVICE: 'wss://unlogged.example.net/ws',
  });
  assert.equal(unlogged.status, 1);
  assert.equal(unlogged.stdout, '');
  assert.match(
    unlogged.stderr,
    /ccdt 没有登录 unlogged\.example\.net：用 --server 指定要用的服务端/,
  );
  assert.equal(serverA.hits.length, hitsABefore);
  assert.equal(serverB.hits.length, hitsBBefore);
  assert.equal(readFileSync(join(paths.cli, 'config.json'), 'utf8'), configBefore);

  // Agent commands exit with code 5 (EXIT.connection), matching cli:server.noneLogin, and make no connection.
  const unloggedAgent = await runCcdt(['status', 'abcd1234'], {
    CC_DESK_TUNNEL_SERVICE: 'wss://unlogged.example.net/ws',
  });
  assert.equal(unloggedAgent.status, 5);
  assert.equal(unloggedAgent.stdout, '');
  assert.match(
    unloggedAgent.stderr,
    /ccdt 没有登录 unlogged\.example\.net：用 --server 指定要用的服务端/,
  );
  assert.equal(serverA.hits.length, hitsABefore);
  assert.equal(serverB.hits.length, hitsBBefore);
  assert.equal(readFileSync(join(paths.cli, 'config.json'), 'utf8'), configBefore);

  // Explicit --server still works when CC_DESK_TUNNEL_SERVICE is unsigned-in, without touching config.json.
  const overrideUnlogged = await runCcdt(['--server', 'alpha-srv', 'sessions', '--all', '--json'], {
    CC_DESK_TUNNEL_SERVICE: 'wss://unlogged.example.net/ws',
  });
  assert.equal(overrideUnlogged.status, 0, overrideUnlogged.stderr);
  assert.equal(JSON.parse(overrideUnlogged.stdout)[0].title, 'session-alpha');
  assert.equal(overrideUnlogged.stderr, '');
  assert.equal(readFileSync(join(paths.cli, 'config.json'), 'utf8'), configBefore);

  // 6. Without CC_DESK_TUNNEL_SERVICE and with --server beta-srv: normal terminal behavior updates current to B.
  const normalSwitch = await runCcdt(['--server', 'beta-srv', 'sessions', '--all', '--json']);
  assert.equal(normalSwitch.status, 0, normalSwitch.stderr);
  assert.equal(JSON.parse(normalSwitch.stdout)[0].title, 'session-beta');
  assert.equal(savedCurrent(), serverB.url);
});

test('ccdt installs, chooses and uninstalls the custom Claude Code, waiting for the service as the desktop client does', async () => {
  const state = (change = {}) => ({
    type: 'claude.versions',
    available: true,
    bundled: '2.1.321',
    latest: '2.1.337',
    uses: { chat: 'bundled', terminal: 'bundled' },
    state: 'idle',
    ...change,
  });
  // A service that answers at once and tells every connection how an installation ends.
  const service = new EventEmitter();
  const requests = [];
  let after = [];
  service.request = async (command) => {
    requests.push(command);
    if (command.type === 'claude.versions.get') {
      setTimeout(() => service.emit('message', state({ custom: '2.1.330' })), 5);
      return state({ state: 'checking', latest: undefined, custom: '2.1.330' });
    }
    if (command.type === 'claude.versions.install')
      setTimeout(() => after.forEach((message) => service.emit('message', message)), 5);
    return state({ state: 'installing', custom: '2.1.330' });
  };
  // The newest published version is waited for, briefly.
  const remote = await readRemote(service);
  assert.equal(remote.claude.latest, '2.1.337');
  assert.deepEqual(
    requests.splice(0).find((command) => command.type.startsWith('claude.')),
    { type: 'claude.versions.get', check: true },
  );
  const list = entries({ claude: remote.claude });
  const named = (name) => list.find((entry) => entry.name === name);
  assert.deepEqual(
    list.filter((entry) => entry.name.startsWith('claude.')).map((entry) => entry.group),
    ['Claude Code · 版本', 'Claude Code · 版本', 'Claude Code · 版本'],
  );
  assert.equal(shown(named('claude.custom')), '2.1.330');
  assert.match(named('claude.custom').detail, /2\.1\.321.*2\.1\.337/);
  assert.equal(shown(named('claude.chat')), '自带 2.1.321');
  assert.deepEqual(choices(named('claude.terminal')), [
    ['bundled', '自带 2.1.321'],
    ['custom', '自定义 2.1.330'],
  ]);
  // A version, the newest or none; nothing else.
  const custom = named('claude.custom');
  assert.equal(parse(custom, '2.1.300'), '2.1.300');
  assert.equal(parse(custom, 'Latest'), 'latest');
  assert.equal(parse(custom, 'none'), null);
  assert.equal(parse(custom, '卸载'), null);
  assert.throws(() => parse(custom, '2.1'), /latest 或 none/);
  assert.equal(parse(named('claude.chat'), '自定义 2.1.330'), 'custom');
  assert.throws(() => parse(named('claude.chat'), 'newest'), /bundled、custom/);
  // Installing the newest waits for the version it turned out to be.
  const told = [];
  after = [
    state({ state: 'installing', target: '2.1.337', custom: '2.1.330' }),
    state({ custom: '2.1.337' }),
  ];
  assert.equal(
    await save(custom, 'latest', { service, tell: (text) => told.push(text) }),
    '2.1.337',
  );
  assert.equal(told.length, 1);
  // Messages of other kinds and other services' are passed over; a failure says why.
  after = [
    { type: 'session.updated' },
    state({
      state: 'failed',
      custom: '2.1.337',
      detail: {
        key: 'service:claudeVersions.installFailed',
        params: { version: '9.9.9', reason: 'notarget No matching version' },
      },
    }),
  ];
  await assert.rejects(save(custom, '9.9.9', { service }), /9\.9\.9[\s\S]*notarget/);
  assert.equal(service.listenerCount('message'), 0);
  await save(named('claude.terminal'), 'custom', { service });
  await save(custom, null, { service });
  assert.deepEqual(requests, [
    { type: 'claude.versions.install', version: 'latest' },
    { type: 'claude.versions.install', version: '9.9.9' },
    { type: 'claude.versions.use', uses: { terminal: 'custom' } },
    { type: 'claude.versions.remove' },
  ]);
  // Without a custom version only the bundled one is offered; where none can be installed it says so.
  const none = entries({ claude: state() });
  assert.equal(shown(none.find((entry) => entry.name === 'claude.custom')), '未安装');
  assert.deepEqual(
    choices(none.find((entry) => entry.name === 'claude.chat')).map(([value]) => value),
    ['bundled'],
  );
  const fixed = entries({ claude: state({ available: false }) }).filter((entry) =>
    entry.name.startsWith('claude.'),
  );
  assert.deepEqual(
    fixed.map((entry) => [entry.name, entry.kind]),
    [['claude.custom', 'pending']],
  );
  assert.throws(() => parse(fixed[0], 'latest'), /只能使用自带版本/);
  // A service before custom versions lists none of them.
  assert.equal(
    entries({ claude: { error: 'unknown command' } }).some((entry) =>
      entry.name.startsWith('claude.'),
    ),
    false,
  );
});

test('ccdt.bypassPermissions setting persists locally and gates interactive bypassPermissions mode', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'ccdt-bypass-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const paths = { cli: join(root, 'cli'), desktop: join(root, 'desktop') };
  const config = new Config(paths);
  assert.equal(config.bypassPermissions, undefined);
  const entry = () =>
    entries({ bypassPermissions: config.bypassPermissions }).find(
      (item) => item.name === 'ccdt.bypassPermissions',
    );
  assert.equal(shown(entry()), '关闭');
  assert.equal(validateInteractivePermissionMode(undefined, config), undefined);
  assert.equal(validateInteractivePermissionMode('acceptEdits', config), 'acceptEdits');
  assert.throws(() => validateInteractivePermissionMode('bogus', config), /不支持的审批模式/);
  assert.throws(
    () => validateInteractivePermissionMode('bypassPermissions', config),
    /ccdt config ccdt\.bypassPermissions on/,
  );

  await save(entry(), parse(entry(), 'on'), { config });
  assert.equal(new Config(paths).bypassPermissions, true);
  assert.equal(shown(entry()), '开启');
  assert.equal(validateInteractivePermissionMode('bypassPermissions', config), 'bypassPermissions');

  assert.equal(await confirmBypassPermissions({ yes: true }), true);
  await assert.rejects(
    confirmBypassPermissions({}, { input: { isTTY: false }, output: null, pick: async () => 1 }),
    /--yes/,
  );
  assert.equal(
    await confirmBypassPermissions(
      {},
      { input: { isTTY: true }, output: null, pick: async () => 0 },
    ),
    false,
  );
  assert.equal(
    await confirmBypassPermissions(
      {},
      { input: { isTTY: true }, output: null, pick: async () => 1 },
    ),
    true,
  );

  await save(entry(), parse(entry(), 'off'), { config });
  assert.equal(new Config(paths).bypassPermissions, undefined);
});

test('relay sends allowBypass on terminal.open only when explicitly enabled', async () => {
  const f = fakes();
  const ended = relay(f.service, 's', {}, f.input, f.output, { allowBypass: true });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(f.requests[0], {
    type: 'terminal.open',
    sessionId: 's',
    cols: 120,
    rows: 30,
    allowBypass: true,
  });
  f.service.emit('message', { type: 'terminal.opened', sessionId: 's', terminalId: 't' });
  f.service.emit('message', {
    type: 'terminal.closed',
    sessionId: 's',
    terminalId: 't',
    exitCode: 0,
  });
  await ended;
});

test('interactive ccdt --permission-mode enforces local opt-in, configures session, and forwards allowBypass', async (t) => {
  const { X509Certificate, randomUUID } = await import('node:crypto');
  const { once } = await import('node:events');
  const { createServer: createHttpsServer } = await import('node:https');
  const { WebSocketServer } = await import('ws');
  const { PROTOCOL_VERSION } = await import('@cc-desk-tunnel/protocol');
  const { defaultCertificate } = await import('../../server/test/fixtures/web-certificates.ts');

  const fingerprint = new X509Certificate(defaultCertificate.cert).fingerprint256;
  const existingId = randomUUID();
  const bypassId = randomUUID();
  const createdId = randomUUID();
  const commands = [];
  const https = createHttpsServer(defaultCertificate);
  const wss = new WebSocketServer({ server: https, path: '/ws' });
  https.listen(0, '127.0.0.1');
  await once(https, 'listening');
  t.after(async () => {
    for (const client of wss.clients) client.terminate();
    await new Promise((resolve) => wss.close(resolve));
    await new Promise((resolve) => https.close(resolve));
  });
  const url = `wss://127.0.0.1:${https.address().port}/ws`;
  const sessions = new Map([
    [
      existingId,
      {
        id: existingId,
        title: 'auto-session',
        projectPath: '/work',
        permissionMode: 'auto',
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
        activeRun: null,
      },
    ],
    [
      bypassId,
      {
        id: bypassId,
        title: 'already-bypass',
        projectPath: '/work',
        permissionMode: 'bypassPermissions',
        createdAt: '2026-12-01T00:00:00.000Z',
        updatedAt: '2026-12-01T00:00:00.000Z',
        activeRun: null,
      },
    ],
  ]);
  wss.on('connection', (socket) => {
    const send = (message) => socket.send(JSON.stringify(message));
    socket.on('message', (raw) => {
      const message = JSON.parse(raw);
      if (message.type === 'device') {
        send({
          type: 'ready',
          protocolVersion: PROTOCOL_VERSION,
          connectionId: randomUUID(),
          adapter: 'simulation',
          version: '0.3.33',
          sessions: [...sessions.values()],
          projects: [],
          serverDeviceId: randomUUID(),
        });
        send({ type: 'devices', devices: [{ id: message.id, name: 'here', ready: true }] });
        return;
      }
      if (message.type === 'auth') return;
      commands.push(message);
      if (message.type === 'session.create') {
        const created = {
          id: createdId,
          title: message.title,
          projectPath: message.projectPath,
          permissionMode: 'auto',
          createdAt: '2026-12-02T00:00:00.000Z',
          updatedAt: '2026-12-02T00:00:00.000Z',
          activeRun: null,
        };
        sessions.set(createdId, created);
        send({ type: 'session.updated', session: created });
        send({ type: 'response', requestId: message.requestId, ok: true, sessionId: createdId });
      } else if (message.type === 'session.configure') {
        const current = sessions.get(message.sessionId);
        const next = { ...current, permissionMode: message.permissionMode };
        sessions.set(message.sessionId, next);
        send({ type: 'session.updated', session: next });
        send({ type: 'response', requestId: message.requestId, ok: true });
      } else if (message.type === 'terminal.open') {
        const terminalId = randomUUID();
        send({ type: 'terminal.opened', sessionId: message.sessionId, terminalId });
        send({ type: 'response', requestId: message.requestId, ok: true });
        send({ type: 'terminal.closed', sessionId: message.sessionId, terminalId, exitCode: 0 });
      } else if (message.requestId) {
        send({ type: 'response', requestId: message.requestId, ok: true });
      }
    });
  });

  const root = mkdtempSync(join(tmpdir(), 'ccdt-mode-e2e-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const paths = directories(
    { APPDATA: root, XDG_CONFIG_HOME: root, CCDT_CONFIG_DIR: join(root, 'ccdt') },
    process.platform,
    root,
  );
  mkdirSync(paths.cli, { recursive: true });
  const writeConfig = (extra = {}) =>
    writeFileSync(
      join(paths.cli, 'config.json'),
      JSON.stringify({
        servers: [{ url, fingerprint, token: { store: 'file', data: 'tok' } }],
        current: url,
        language: 'zh-CN',
        ...extra,
      }),
    );
  const run = ccdtProcess(t);
  const runCcdt = (args) =>
    run(args, {
      env: {
        APPDATA: root,
        XDG_CONFIG_HOME: root,
        HOME: root,
        USERPROFILE: root,
        CCDT_CONFIG_DIR: paths.cli,
        CC_DESK_TUNNEL_SERVICE: '',
      },
    });

  // 1. Blocked before connecting when ccdt.bypassPermissions is off.
  writeConfig();
  const blocked = await runCcdt(['new', '--permission-mode', 'bypassPermissions', '--yes']);
  assert.equal(blocked.status, 1);
  assert.match(blocked.stderr, /ccdt config ccdt\.bypassPermissions on/);
  assert.equal(commands.length, 0);

  // 2. Non-bypass mode works without bypassPermissions opt-in and does not send allowBypass.
  const edits = await runCcdt(['open', existingId.slice(0, 8), '--permission-mode', 'acceptEdits']);
  assert.equal(edits.status, 0, edits.stderr);
  assert.deepEqual(
    commands.map((command) => [command.type, command.permissionMode, command.allowBypass]),
    [
      ['session.configure', 'acceptEdits', undefined],
      ['terminal.open', undefined, undefined],
    ],
  );
  commands.length = 0;

  // 3. Enabled locally: non-TTY without --yes refuses before creating a session.
  writeConfig({ bypassPermissions: true });
  const unconfirmed = await runCcdt(['new', 'demo', '--permission-mode', 'bypassPermissions']);
  assert.equal(unconfirmed.status, 1);
  assert.match(unconfirmed.stderr, /--yes/);
  assert.equal(commands.length, 0);

  // 4. Enabled locally with --yes: creates session, configures bypassPermissions, opens with allowBypass.
  const created = await runCcdt(['new', 'demo', '--permission-mode', 'bypassPermissions', '--yes']);
  assert.equal(created.status, 0, created.stderr);
  assert.match(created.stderr, /bypassPermissions/);
  assert.deepEqual(
    commands.map((command) => [command.type, command.permissionMode, command.allowBypass]),
    [
      ['session.create', undefined, undefined],
      ['session.configure', 'bypassPermissions', undefined],
      ['terminal.open', undefined, true],
    ],
  );
  commands.length = 0;

  // 5. Re-opening a session already in bypassPermissions needs no --yes or redundant session.configure.
  const reopened = await runCcdt([
    'open',
    bypassId.slice(0, 8),
    '--permission-mode',
    'bypassPermissions',
  ]);
  assert.equal(reopened.status, 0, reopened.stderr);
  assert.deepEqual(
    commands.map((command) => [command.type, command.permissionMode, command.allowBypass]),
    [['terminal.open', undefined, true]],
  );
});
