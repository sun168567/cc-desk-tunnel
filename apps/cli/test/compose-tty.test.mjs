import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import xterm from '@xterm/headless';
import { composeService } from './fixtures/compose-service.mjs';

const require = createRequire(import.meta.url);
const entry = join(import.meta.dirname, '../bin/ccdt.mjs');

test(
  'real TTY: ccdt handles SIGWINCH, termination and JS crash; both opt-outs pass Ctrl+] to the wire',
  {
    skip: process.platform === 'win32',
  },
  async (t) => {
    const pty = require('node-pty');
    if (process.platform === 'darwin')
      for (const folder of ['prebuilds/darwin-arm64', 'prebuilds/darwin-x64', 'build/Release'])
        try {
          chmodSync(
            join(dirname(require.resolve('node-pty/package.json')), folder, 'spawn-helper'),
            0o755,
          );
        } catch {}
    const root = mkdtempSync(join(tmpdir(), 'ccdt-compose-tty-'));
    const crash = join(root, 'crash.mjs');
    // Throw once SIGUSR2 arrives, without using ccdt's asynchronous signal cleanup.
    writeFileSync(crash, "process.once('SIGUSR2', () => { throw Error('fixture crash'); });\n");
    const seen = [];
    const server = await composeService(root, (frame, { terminal, answer }) => {
      seen.push(frame);
      if (frame.type === 'terminal.open') {
        terminal('terminal.opened');
        terminal('terminal.data', { data: 'FIXTURE READY', bytes: 13 });
        answer();
      } else if (frame.type === 'terminal.close') {
        terminal('terminal.closed', { exitCode: 0 });
        answer();
      } else if (frame.type === 'terminal.input' && frame.data.includes('q')) {
        terminal('terminal.closed', { exitCode: 0 });
      }
    });
    t.after(async () => {
      await server.close();
      rmSync(root, { recursive: true, force: true });
    });

    for (const scenario of ['signal', 'flag', 'config', 'crash']) {
      await t.test(scenario, async (t) => {
        const disabled = scenario === 'flag' || scenario === 'config';
        server.config(scenario === 'config' ? { composeBar: false } : {});
        const frames = () => seen.slice(start);
        const start = seen.length;
        const child = pty.spawn(
          process.execPath,
          [
            ...(scenario === 'crash' ? ['--import', crash] : []),
            entry,
            'open',
            server.sessionId,
            ...(scenario === 'flag' ? ['--no-compose-bar'] : []),
          ],
          { cwd: root, env: server.env, cols: 96, rows: 18, name: 'xterm-256color' },
        );
        const outer = new xterm.Terminal({ cols: 96, rows: 18, allowProposedApi: true });
        let raw = '';
        let exited = false;
        const exit = new Promise((resolve) =>
          child.onExit((event) => {
            exited = true;
            resolve(event);
          }),
        );
        child.onData((data) => {
          raw += data;
          outer.write(data);
        });
        t.after(() => {
          if (!exited) child.kill('SIGKILL');
          outer.dispose();
        });
        const until = async (description, matches) => {
          const end = Date.now() + 5000;
          while (Date.now() < end) {
            await new Promise((resolve) => outer.write('', resolve));
            if (matches()) return;
            await delay(20);
          }
          assert.fail(`${description}: ${JSON.stringify(raw)} / ${JSON.stringify(frames())}`);
        };
        const lastLine = () => {
          const b = outer.buffer.active;
          return b.getLine(b.baseY + outer.rows - 1)?.translateToString(true);
        };
        await until('ready', () => raw.includes('FIXTURE READY'));
        child.write('\x1d');
        if (disabled) {
          await until('raw Ctrl+]', () =>
            frames().some((m) => m.type === 'terminal.input' && m.data === '\x1d'),
          );
          child.write('q');
          assert.equal((await exit).exitCode, 0);
          assert.doesNotMatch(raw, /ccdt 输入栏/);
          assert.equal(
            frames().some((m) => m.type === 'terminal.resize'),
            false,
          );
        } else {
          child.write('真实 TTY');
          await until('bar opened', () => lastLine() === ' > 真实 TTY');
          assert.ok(frames().some((m) => m.type === 'terminal.resize' && m.rows === 16));
          outer.resize(84, 22);
          child.resize(84, 22); // Real SIGWINCH through node:tty.
          await until(
            'bar followed SIGWINCH',
            () =>
              lastLine() === ' > 真实 TTY' &&
              outer.buffer.active.cursorY === 21 &&
              frames().some((m) => m.type === 'terminal.resize' && m.cols === 84 && m.rows === 20),
          );
          child.kill(scenario === 'crash' ? 'SIGUSR2' : 'SIGTERM');
          assert.equal((await exit).exitCode, scenario === 'crash' ? 1 : 129);
          await until('full height on the wire', () =>
            frames().some((m) => m.type === 'terminal.resize' && m.cols === 84 && m.rows === 22),
          );
          if (scenario === 'signal')
            assert.deepEqual(
              frames()
                .filter((m) => ['terminal.close', 'terminal.resize'].includes(m.type))
                .slice(-2)
                .map((m) => m.type),
              ['terminal.resize', 'terminal.close'],
            );
          assert.match(raw, /\x1b\[r/);
          assert.notEqual(lastLine(), ' > 真实 TTY');
          assert.equal(outer.modes.bracketedPasteMode, false);
        }
      });
    }
  },
);
