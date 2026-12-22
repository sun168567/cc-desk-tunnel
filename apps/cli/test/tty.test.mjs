import './zh.mjs';
import assert from 'node:assert/strict';
import { randomUUID, X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:https';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { test } from 'node:test';

const require = createRequire(import.meta.url);
const terminal = pathToFileURL(join(import.meta.dirname, '../src/terminal.mjs')).href;
const secret = pathToFileURL(join(import.meta.dirname, '../src/secret.mjs')).href;

// What only a real terminal shows, on Linux and macOS: keys arrive as they are typed, Ctrl+C among them as a key for
// Claude Code rather than a signal that ends ccdt, and a change of the window's size is passed on. The terminal shown
// is a stand-in service's. Windows' console was checked end to end instead.
test(
  'in a real terminal, keys go through raw and a resize is passed on',
  { skip: process.platform === 'win32' },
  async (t) => {
    const pty = require('node-pty');
    // npm unpacks node-pty 1.1.0's helper for macOS without its execute bit, and spawning fails without it.
    if (process.platform === 'darwin')
      for (const folder of ['prebuilds/darwin-arm64', 'prebuilds/darwin-x64', 'build/Release'])
        try {
          chmodSync(
            join(dirname(require.resolve('node-pty/package.json')), folder, 'spawn-helper'),
            0o755,
          );
        } catch {}
    const directory = mkdtempSync(join(tmpdir(), 'ccdt-tty-'));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const sent = join(directory, 'sent.jsonl');
    const script = join(directory, 'shown.mjs');
    writeFileSync(
      script,
      `import { appendFileSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { relay } from ${JSON.stringify(terminal)};
const service = new EventEmitter();
const at = { sessionId: 's', terminalId: 't' };
service.send = (message) => {
  appendFileSync(${JSON.stringify(sent)}, JSON.stringify(message) + '\\n');
  if (message.type === 'terminal.input' && message.data.includes('q'))
    service.emit('message', { type: 'terminal.closed', ...at, exitCode: 0 });
};
service.request = async (command) => {
  service.emit('message', { type: 'terminal.opened', ...at });
  service.emit('message', { type: 'terminal.data', ...at, data: 'READY\\r\\n', bytes: 7 });
  return { type: 'response', ok: true };
};
const result = await relay(service, 's');
process.stdout.write('DONE ' + result.how + '\\r\\n');
`,
    );
    const child = pty.spawn(process.execPath, [script], {
      cols: 80,
      rows: 24,
      cwd: directory,
      env: process.env,
      name: 'xterm-256color',
    });
    let screen = '';
    child.onData((data) => (screen += data));
    const exited = new Promise((resolve) => child.onExit(resolve));
    // A test that fails part way leaves no terminal behind to keep the run going.
    t.after(() => child.kill('SIGKILL'));
    const until = async (pattern) => {
      for (let i = 0; i < 100 && !pattern.test(screen); i++)
        await new Promise((r) => setTimeout(r, 100));
      assert.match(screen, pattern);
    };
    // READY is on the screen before ccdt has sent anything: until it does, there is no file of what it sent.
    const sentOf = () => {
      let text;
      try {
        text = readFileSync(sent, 'utf8');
      } catch (error) {
        if (error.code === 'ENOENT') return [];
        throw error;
      }
      return text
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
    };
    await until(/READY/);
    child.write('a');
    child.write('\x03');
    child.resize(100, 30);
    for (let i = 0; i < 50 && !sentOf().some((m) => m.type === 'terminal.resize'); i++)
      await new Promise((r) => setTimeout(r, 100));
    child.write('q');
    await until(/DONE exited/);
    assert.equal((await exited).exitCode, 0);
    const messages = sentOf();
    const typed = messages.filter((m) => m.type === 'terminal.input').map((m) => m.data);
    // Keys typed together may arrive together.
    assert.equal(typed.join(''), 'a\x03q');
    assert.ok(messages.some((m) => m.type === 'terminal.ack' && m.bytes === 7));
    assert.ok(
      messages.some((m) => m.type === 'terminal.resize' && m.cols === 100 && m.rows === 30),
    );
  },
);

// Closing the window sends SIGHUP more than once: from the terminal program, and again from the kernel as the shell
// that started ccdt ends. The service is asked to end the terminal all the same, and answers before ccdt ends. The
// service is a stand-in, a simulated one, which ccdt needs no command channel for.
test(
  'closing the window ends the terminal, however often the hangup is told',
  { skip: process.platform === 'win32' },
  async (t) => {
    const pty = require('node-pty');
    const { WebSocketServer } = await import('ws');
    const { PROTOCOL_VERSION } = await import('@cc-desk-tunnel/protocol');
    const { defaultCertificate } = await import('../../server/test/fixtures/web-certificates.ts');
    const sessionId = randomUUID();
    const at = { sessionId, terminalId: randomUUID() };
    const https = createServer(defaultCertificate);
    const wss = new WebSocketServer({ server: https, path: '/ws' });
    https.listen(0, '127.0.0.1');
    await once(https, 'listening');
    t.after(() => {
      for (const client of wss.clients) client.terminate();
      wss.close();
      https.close();
    });
    let child;
    let answered = false;
    wss.on('connection', (socket) => {
      const send = (message) => socket.send(JSON.stringify(message));
      socket.on('message', async (raw) => {
        const message = JSON.parse(raw);
        if (message.type === 'device') {
          send({
            type: 'ready',
            protocolVersion: PROTOCOL_VERSION,
            connectionId: randomUUID(),
            adapter: 'simulation',
            version: '0.3.31',
            sessions: [
              {
                id: sessionId,
                title: 'closed',
                projectPath: '/work',
                createdAt: '2026-12-01T00:00:00.000Z',
                updatedAt: '2026-12-01T00:00:00.000Z',
                activeRun: null,
              },
            ],
            projects: [],
            serverDeviceId: randomUUID(),
          });
          send({ type: 'devices', devices: [{ id: message.id, name: 'here', ready: true }] });
        } else if (message.type === 'terminal.open') {
          send({ type: 'terminal.opened', ...at });
          send({ type: 'response', requestId: message.requestId, ok: true });
          send({ type: 'terminal.data', ...at, data: 'READY\r\n', bytes: 7 });
        } else if (message.type === 'terminal.close') {
          // The hangup again, while ccdt waits for the answer.
          process.kill(child.pid, 'SIGHUP');
          await new Promise((resolve) => setTimeout(resolve, 200));
          answered = socket.readyState === socket.OPEN;
          if (!answered) return;
          send({ type: 'terminal.closed', ...at, exitCode: 0 });
          send({ type: 'response', requestId: message.requestId, ok: true });
        } else if (message.requestId)
          send({ type: 'response', requestId: message.requestId, ok: true });
      });
    });
    const directory = mkdtempSync(join(tmpdir(), 'ccdt-hangup-'));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const url = `wss://127.0.0.1:${https.address().port}/ws`;
    writeFileSync(
      join(directory, 'config.json'),
      JSON.stringify({
        servers: [
          {
            url,
            fingerprint: new X509Certificate(defaultCertificate.cert).fingerprint256,
            token: { store: 'file', data: 'token' },
          },
        ],
        current: url,
      }),
    );
    child = pty.spawn(
      process.execPath,
      [join(import.meta.dirname, '../bin/ccdt.mjs'), 'open', sessionId],
      {
        cols: 80,
        rows: 24,
        cwd: directory,
        env: {
          ...process.env,
          HOME: directory,
          XDG_CONFIG_HOME: directory,
          CCDT_CONFIG_DIR: directory,
          CCDT_TOKEN: '',
          CC_DESK_TUNNEL_SERVICE: '',
        },
        name: 'xterm-256color',
      },
    );
    let screen = '';
    child.onData((data) => (screen += data));
    const exited = new Promise((resolve) => child.onExit(resolve));
    // A test that fails part way leaves no terminal behind to keep the run going.
    t.after(() => child.kill('SIGKILL'));
    for (let i = 0; i < 100 && !/READY/.test(screen); i++)
      await new Promise((resolve) => setTimeout(resolve, 100));
    assert.match(screen, /READY/);
    process.kill(child.pid, 'SIGHUP');
    const { signal } = await exited;
    assert.ok(!signal, `ended by signal ${signal}`);
    assert.ok(answered);
  },
);

// `ccdt config` in a terminal, without a service to reach: this computer's settings are gone through with the arrow
// keys, a wait typed in and kept.
test(
  'in a real terminal, ccdt config changes a setting typed in',
  { skip: process.platform === 'win32' },
  async (t) => {
    const pty = require('node-pty');
    const directory = mkdtempSync(join(tmpdir(), 'ccdt-config-'));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const child = pty.spawn(
      process.execPath,
      [join(import.meta.dirname, '../bin/ccdt.mjs'), 'config'],
      {
        cols: 110,
        rows: 20,
        cwd: directory,
        env: { ...process.env, CCDT_CONFIG_DIR: directory, CCDT_TOKEN: '' },
        name: 'xterm-256color',
      },
    );
    let screen = '';
    child.onData((data) => (screen += data));
    const exited = new Promise((resolve) => child.onExit(resolve));
    // A test that fails part way leaves no terminal behind to keep the run going.
    t.after(() => child.kill('SIGKILL'));
    const until = async (pattern) => {
      for (let i = 0; i < 100 && !pattern.test(screen); i++)
        await new Promise((r) => setTimeout(r, 100));
      assert.match(screen, pattern);
    };
    await until(/ccdt 设置/);
    assert.match(screen, /只能改本机的设置/);
    // Down past ccdt's language, the compose box's two settings and the wait for the server, to the wait for this
    // computer's SSH service.
    for (let i = 0; i < 4; i++) {
      child.write('\x1b[B');
      await new Promise((r) => setTimeout(r, 200));
    }
    child.write('\r');
    await until(/本机 SSH 服务启动（写 default/);
    child.write('30');
    await new Promise((r) => setTimeout(r, 200));
    child.write('\r');
    await until(/30 秒/);
    child.write('\x1b');
    assert.equal((await exited).exitCode, 0);
    assert.deepEqual(JSON.parse(readFileSync(join(directory, 'config.json'), 'utf8')).waits, {
      ssh: 30,
    });
  },
);

// The login keychain of a macOS machine on GitHub, which the token goes to and comes back from. Not run on a
// developer's Mac, to leave its keychain alone.
test(
  'on macOS the token goes to the keychain and back',
  {
    skip: process.platform !== 'darwin' || !process.env.CI,
  },
  async () => {
    const { protect, reveal, discard } = await import(secret);
    const server = `wss://ccdt-test-${process.pid}.invalid/ws`;
    const kept = protect(server, 'keychain-token');
    try {
      assert.deepEqual(kept, { store: 'keychain' });
      assert.equal(reveal(server, kept), 'keychain-token');
    } finally {
      discard(server, kept);
    }
    assert.equal(reveal(server, kept), undefined);
  },
);
