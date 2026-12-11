import './zh.mjs';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import xterm from '@xterm/headless';
import { composeSupported } from '../src/compose-bar.mjs';
import { Config } from '../src/config.mjs';
import { RESTORE, relay } from '../src/terminal.mjs';
import { ccdtProcess } from './fixtures/ccdt.mjs';

const ESC = '\x1b';
const CSI = ESC + '[';
const toggle = '\x1d';
const at = (row, col = 1) => `${CSI}${row};${col}H`;
const atTerminal = { sessionId: 's', terminalId: 't' };
const size = (cols, rows) => ({ type: 'terminal.resize', ...atTerminal, cols, rows });
const defaults = { cols: 100, rows: 12 };
const terminal = (cols, rows) => new xterm.Terminal({ cols, rows, allowProposedApi: true });
const lineAt = (terminal, y) => {
  const active = terminal.buffer.active;
  return active.getLine(active.baseY + y);
};
const line = (terminal, y) => lineAt(terminal, y)?.translateToString(true) ?? '';
const cursor = (terminal) => [terminal.buffer.active.cursorX, terminal.buffer.active.cursorY];
const bottom = (terminal) => line(terminal, terminal.rows - 1);
const drain = (...terminals) =>
  Promise.all(terminals.map((terminal) => new Promise((resolve) => terminal.write('', resolve))));
const turns = () => new Promise((resolve) => setImmediate(resolve));

function peer(t, { composeBar, signal, shown = {}, ...window } = {}) {
  const { cols, rows } = { ...defaults, ...window };
  const outer = terminal(cols, rows);
  const service = new EventEmitter();
  const input = new EventEmitter();
  const output = new EventEmitter();
  const frames = [];
  const requests = [];
  const writes = [];
  const state = {};
  const emit = (message) => service.emit('message', { ...atTerminal, ...message });
  const type = (data) => input.emit('data', data);
  Object.assign(input, {
    isTTY: true,
    setRawMode: (raw) => (input.raw = raw),
    setEncoding: () => {},
    resume: () => {},
    pause: () => {},
  });
  Object.assign(output, {
    isTTY: true,
    columns: cols,
    rows,
    write: (data, done) => {
      writes.push(data);
      outer.write(data, done);
    },
  });
  service.sessions = new Map();
  service.request = async (request) => {
    requests.push(request);
    if (request.type === 'terminal.open') emit({ type: 'terminal.opened' });
    if (request.type === 'terminal.send') await state.submit?.(request);
    return { type: 'response', ok: true };
  };
  service.send = (message) => frames.push(message);
  const ended = relay(service, 's', shown, input, output, { composeBar, signal });
  const disconnect = () => {
    service.ended = true;
    service.emit('end');
  };
  t.after(async () => {
    disconnect();
    await ended;
    outer.dispose();
  });
  return {
    outer,
    service,
    frames,
    requests,
    writes,
    state,
    input,
    output,
    ended,
    emit,
    type,
    disconnect,
    remote(data, bytes = Buffer.byteLength(data)) {
      emit({ type: 'terminal.data', data, bytes });
    },
    resize(cols, rows) {
      outer.resize(cols, rows);
      output.columns = cols;
      output.rows = rows;
      output.emit('resize');
    },
    typed: () =>
      frames.filter((message) => message.type === 'terminal.input').map(({ data }) => data),
    sizes: () => frames.filter((message) => message.type === 'terminal.resize'),
  };
}

function matchTop(outer, ref) {
  assert.equal(outer.buffer.active.type, ref.buffer.active.type);
  for (let y = 0; y < ref.rows; y++) {
    assert.equal(line(outer, y), line(ref, y), `row ${y + 1}`);
    for (let x = 0; x < ref.cols; x++) {
      const cell = (term) => {
        const c = lineAt(term, y).getCell(x);
        return [c.getChars(), c.getWidth(), c.getFgColor(), c.getBgColor(), c.isBold()];
      };
      assert.deepEqual(cell(outer), cell(ref), `cell ${y + 1}:${x + 1}`);
    }
  }
}

test('closed and disabled relays preserve input and output chunks, even inside split CSI, title and paste', async (t) => {
  for (const composeBar of [true, false]) {
    const f = peer(t, { composeBar });
    const remote = [
      CSI + '?20',
      '04h' + ESC + ']0;working',
      '…\x07' + CSI + 'r',
      ESC,
      '7',
      ESC + '8',
    ];
    for (const data of remote) f.remote(data);
    const typed = [ESC, '[', 'D', CSI + '200', '~中' + toggle + '\r', CSI + '20', '1~', '\x03'];
    if (!composeBar) typed.push(toggle);
    for (const chunk of typed) f.type(chunk);
    await drain(f.outer);
    assert.deepEqual(f.writes, remote);
    assert.deepEqual(f.typed(), typed);
    assert.deepEqual(f.sizes(), []);
    assert.deepEqual(
      f.frames.filter(({ type }) => type === 'terminal.ack').map(({ bytes }) => bytes),
      remote.map((data) => Buffer.byteLength(data)),
    );
    f.emit({ type: 'terminal.closed', exitCode: 0 });
    assert.deepEqual(await f.ended, { how: 'exited', code: 0 });
    assert.equal(f.writes.at(-1), RESTORE);
  }
  assert.equal(composeSupported({ isTTY: true }, { isTTY: true }, 'win32'), false);
  assert.equal(composeSupported({ isTTY: true }, { isTTY: false }, 'linux'), false);
});

test('toggle paints in the same key event; Escape clears a draft before it closes the bar', async (t) => {
  const f = peer(t);
  f.type(toggle);
  assert.match(f.writes.at(-1), /ccdt 输入栏.*Alt\+Enter.*Ctrl\+G.*Esc/);
  assert.deepEqual(f.sizes(), [size(100, 10)]);
  f.type('中英a');
  f.type(CSI + 'D');
  await drain(f.outer);
  assert.equal(bottom(f.outer), ' > 中英a');
  assert.deepEqual(cursor(f.outer), [7, 11]);
  assert.equal(f.outer.modes.bracketedPasteMode, true);
  f.type(ESC);
  await delay(55);
  await drain(f.outer);
  assert.equal(bottom(f.outer), ' > ');
  assert.equal(f.sizes().length, 1);
  f.type(ESC);
  await delay(55);
  await drain(f.outer);
  assert.equal(bottom(f.outer), '');
  assert.equal(f.outer.modes.bracketedPasteMode, false);
  assert.deepEqual(f.sizes(), [size(100, 10), size(100, 12)]);
  assert.deepEqual(f.typed(), []);
  f.type(toggle + 'keep' + toggle + toggle);
  await drain(f.outer);
  assert.equal(bottom(f.outer), ' > keep');
});

test('UTF-8 editing, framed multiline paste, line controls, history and terminal.send rejection', async (t) => {
  const f = peer(t);
  let accept;
  let reject;
  f.state.submit = () =>
    new Promise((resolve, fail) => {
      accept = resolve;
      reject = fail;
    });
  f.type(toggle + 'ab中文cd');
  f.type(CSI + 'H' + CSI + '3~' + CSI + 'C' + '\x7f');
  f.type(CSI + 'F' + '\x17' + '开 终');
  f.type('\x01' + CSI + 'C' + '\x0b');
  f.type('\x05' + '前文' + '\x15' + 'draft');
  f.type(ESC);
  f.type('\r下一行');
  f.type(CSI + '20');
  f.type('0~\r\n猫\r\n\t狗' + toggle + CSI + '201');
  f.type('~');
  await drain(f.outer);
  assert.deepEqual(f.sizes(), [size(100, 10), size(100, 9), size(100, 8)]);
  assert.equal(line(f.outer, 9), ' > 下一行');
  assert.equal(line(f.outer, 10), ' > 猫');
  assert.equal(bottom(f.outer), ' >     狗');
  assert.deepEqual(cursor(f.outer), [9, 11]);
  f.type('\r\r');
  assert.deepEqual(
    f.requests.filter(({ type }) => type === 'terminal.send'),
    [{ type: 'terminal.send', ...atTerminal, text: 'draft\n下一行\n猫\n\t狗' }],
  );
  assert.deepEqual(f.typed(), []);
  f.remote(at(3) + 'STREAMING');
  await drain(f.outer);
  assert.equal(line(f.outer, 2), 'STREAMING');
  assert.equal(line(f.outer, 8), '正在发送…');
  reject(new Error('终端在等确认，先在终端里处理。'));
  await turns();
  await drain(f.outer);
  assert.match(line(f.outer, 8), /未发送：终端在等确认/);
  assert.equal(bottom(f.outer), ' >     狗');
  assert.equal(f.sizes().length, 3);

  f.type('\r');
  accept();
  await turns();
  await drain(f.outer);
  assert.equal(bottom(f.outer), ' > ');
  assert.match(line(f.outer, 10), /ccdt 输入栏/);
  assert.deepEqual(f.sizes().at(-1), size(100, 10));
  f.type('新' + CSI + 'A');
  await drain(f.outer);
  assert.equal(bottom(f.outer), ' >     狗');
  f.type(ESC + 'OB');
  await drain(f.outer);
  assert.equal(bottom(f.outer), ' > 新');
});

test('Ctrl+G obeys remote (not local) bracketed paste and hands off without Enter', async (t) => {
  const f = peer(t);
  f.type(toggle + '/原生\n@here');
  f.type('\x07');
  await drain(f.outer);
  assert.match(line(f.outer, 9), /未开启括号粘贴/);
  assert.deepEqual(f.typed(), []);
  f.remote(CSI + '?25;200');
  f.remote('4h');
  f.service.sessions.set('s', { activeRun: { activity: 'waiting' } });
  f.type('\x07');
  assert.deepEqual(f.typed(), []);
  f.service.sessions.clear();
  f.type('\x07');
  assert.deepEqual(f.typed(), [CSI + '200~/原生\n@here' + CSI + '201~']);
  assert.deepEqual(f.frames.slice(-2), [
    { type: 'terminal.input', ...atTerminal, data: f.typed()[0] },
    size(100, 12),
  ]);
  await drain(f.outer);
  assert.equal(bottom(f.outer), '');
  assert.equal(f.outer.modes.bracketedPasteMode, true);
  assert.deepEqual(
    f.requests.map(({ type }) => type),
    ['terminal.open'],
  );
});

test('streaming output scrolls like a short terminal while the real cursor follows a wide draft', async (t) => {
  const f = peer(t);
  const ref = terminal(100, 10);
  t.after(() => ref.dispose());
  f.type(toggle + '草稿');
  const both = (data) => {
    f.remote(data);
    ref.write(data);
  };
  both(at(10) + CSI + '1;31m' + '开始');
  for (let n = 0; n < 25; n++) {
    both('\r\n' + `消息 ${n}`);
    if (n === 8) f.type(CSI + 'D' + '中');
    if (n === 18) f.type(CSI + 'C' + '末');
    if (n % 5 === 0) {
      await drain(f.outer, ref);
      matchTop(f.outer, ref);
      assert.equal(f.outer.buffer.active.baseY, ref.buffer.active.baseY);
    }
  }
  await drain(f.outer, ref);
  assert.equal(bottom(f.outer), ' > 草中稿末');
  assert.deepEqual(cursor(f.outer), [11, 11]);
  matchTop(f.outer, ref);
  assert.deepEqual(f.frames.filter(({ type }) => type === 'terminal.ack').length, 26);
});

test('opening at the bottom of a 12-row terminal preserves output before the resize redraw', async (t) => {
  for (const row of [12, 11, 10]) {
    const f = peer(t);
    const content = Array.from({ length: row }, (_, i) => `line ${i + 1}`);
    f.remote(at(1) + CSI + '31m' + content.join('\r\n'));
    f.type(toggle + 'draft');
    f.remote(' continued');
    await drain(f.outer);

    const { active } = f.outer.buffer;
    assert.equal(line(f.outer, 9), content.at(-1) + ' continued', `started on row ${row}`);
    assert.equal(active.baseY, row - 10);
    assert.deepEqual(
      content.map((_, i) => active.getLine(i).translateToString(true)),
      [...content.slice(0, -1), content.at(-1) + ' continued'],
    );
    assert.equal(lineAt(f.outer, 9).getCell(content.at(-1).length).getFgColor(), 1);
    assert.equal(bottom(f.outer), ' > draft');
    assert.deepEqual(f.sizes(), [size(100, 10)]);
  }
});

test('opening follows a split cursor move and a wide character that wraps onto row 12', async (t) => {
  const f = peer(t);
  f.remote(at(10, 100) + CSI + '1');
  f.remote('B字'); // The move ends in the last column of row 11; 字 needs two cells.
  f.type(toggle);
  f.remote(' continued');
  await drain(f.outer);

  assert.equal(line(f.outer, 9), '字 continued');
  assert.equal(f.outer.buffer.active.baseY, 2);
  assert.equal(bottom(f.outer), ' > ');
});

test('growing the draft scrolls remote content, not the old bar, before more remote output', async (t) => {
  const f = peer(t);
  f.type(toggle + 'draft');
  f.remote(CSI + '?6h' + at(9) + 'penultimate\r\nlast');
  f.type('\nsecond\nthird');
  f.remote(' continued');
  await drain(f.outer);

  assert.equal(line(f.outer, 7), 'last continued');
  assert.equal(line(f.outer, 6), 'penultimate');
  assert.equal(f.outer.buffer.active.baseY, 2);
  assert.match(line(f.outer, 8), /ccdt 输入栏/);
  assert.equal(line(f.outer, 9), ' > draft');
  assert.equal(line(f.outer, 10), ' > second');
  assert.equal(bottom(f.outer), ' > third');
  assert.deepEqual(f.sizes(), [size(100, 10), size(100, 9), size(100, 8)]);
});

test('opening on the alternate screen keeps its cursor above the bar and leaves normal history alone', async (t) => {
  const f = peer(t);
  f.remote(at(12) + 'normal' + CSI + '?1049h' + at(11) + 'previous\r\nalt');
  f.type(toggle + 'draft');
  f.remote(' continued');
  await drain(f.outer);

  assert.equal(f.outer.buffer.active.type, 'alternate');
  assert.equal(f.outer.buffer.active.baseY, 0);
  assert.equal(line(f.outer, 8), 'previous');
  assert.equal(line(f.outer, 9), 'alt continued');
  assert.equal(bottom(f.outer), ' > draft');
  assert.equal(f.outer.buffer.normal.baseY, 0);
  assert.equal(f.outer.buffer.normal.getLine(11).translateToString(true), 'normal');

  f.remote(CSI + '?1049l' + ' resumed');
  await drain(f.outer);
  assert.equal(f.outer.buffer.active.type, 'normal');
  assert.equal(line(f.outer, 9), 'normal resumed');
  assert.equal(bottom(f.outer), ' > draft');
});

test('a split remote save/reset/restore owns the cursor slot until restoration, including while typing', async (t) => {
  for (const [save, restore] of [
    [ESC + '7', ESC + '8'],
    [CSI + 's', CSI + 'u'],
  ]) {
    const f = peer(t);
    const ref = terminal(100, 10);
    t.after(() => ref.dispose());
    f.type(toggle + '中');
    const both = (data) => {
      f.remote(data);
      ref.write(data);
    };
    both(at(2) + save + at(4) + ESC + '[');
    const count = f.writes.length;
    f.type('文');
    assert.equal(f.writes.length, count);
    both('r');
    assert.equal(f.writes.at(-1), CSI + '1;10r');
    both(restore + 'SAVED');
    await drain(f.outer, ref);
    matchTop(f.outer, ref);
    assert.equal(line(f.outer, 1), 'SAVED');
    assert.equal(bottom(f.outer), ' > 中文');
    assert.deepEqual(f.frames.filter(({ type }) => type === 'terminal.ack').length, 3);
  }
});

test('when opened mid-save, resizing is immediate but first paint waits for remote restore', async (t) => {
  const f = peer(t);
  f.remote(at(2) + ESC + '7' + at(6));
  const count = f.writes.length;
  f.type(toggle + '中');
  assert.equal(f.writes.length, count);
  assert.deepEqual(f.sizes(), [size(100, 10)]);
  f.remote(ESC + '8' + 'SAVED');
  await drain(f.outer);
  assert.equal(line(f.outer, 1), 'SAVED');
  assert.equal(bottom(f.outer), ' > 中');
});

test('old tall frames are clipped, and every safe output repairs the bar after clears, RIS and alt transitions', async (t) => {
  const f = peer(t);
  const ref = terminal(100, 10);
  t.after(() => ref.dispose());
  f.type(toggle + 'draft');
  const both = async (data) => {
    f.remote(data);
    ref.write(data);
    await drain(f.outer, ref);
    matchTop(f.outer, ref);
    assert.equal(bottom(f.outer), ' > draft');
  };
  await both(at(12) + 'OLD-AT-FULL-HEIGHT');
  assert.equal(line(f.outer, 9), 'OLD-AT-FULL-HEIGHT');
  await both(CSI + '2J' + at(2) + 'CLEAR');
  await both(ESC + 'c' + at(10) + '\r\nRESET');
  await both(CSI + '?1049h' + at(10) + '\r\nALT');
  await both(CSI + '?1049l' + at(10) + '\r\nNORMAL');
  f.type('\n追加');
  ref.resize(100, 9);
  await drain(f.outer, ref);
  // A fullscreen old frame clears and then lays out against the former bottom row.
  const old = CSI + '2J' + at(10) + 'OLD-AT-TEN';
  f.remote(old);
  ref.write(old);
  await drain(f.outer, ref);
  matchTop(f.outer, ref);
  assert.equal(bottom(f.outer), ' > 追加');
  f.type(toggle);
  f.remote(at(12) + 'FULL-HEIGHT');
  await drain(f.outer);
  assert.equal(bottom(f.outer), 'FULL-HEIGHT');
});

test('split OSC stays intact and has no local drawing until ST, without delaying its ACK', async (t) => {
  const f = peer(t);
  const titles = [];
  f.outer.onTitleChange((title) => titles.push(title));
  f.remote(ESC + ']0;title');
  f.type(toggle + 'draft');
  f.remote(' here' + ESC);
  const count = f.writes.length;
  f.type('字');
  await drain(f.outer);
  assert.equal(f.writes.length, count);
  assert.equal(f.frames.filter(({ type }) => type === 'terminal.ack').length, 2);
  f.remote('\\' + at(2) + 'BODY');
  await drain(f.outer);
  assert.deepEqual(titles, ['title here']);
  assert.equal(bottom(f.outer), ' > draft字');
  assert.equal(line(f.outer, 1), 'BODY');
});

test('resize relocates the draft, wraps at the new width, then abort restores remote and local full height', async (t) => {
  const abort = new AbortController();
  const f = peer(t, { signal: abort.signal });
  f.type(toggle + '汉'.repeat(15));
  f.resize(24, 14);
  await drain(f.outer);
  assert.deepEqual(f.sizes().at(-1), size(24, 11));
  assert.equal(bottom(f.outer), ' > ' + '汉'.repeat(5));
  assert.deepEqual(cursor(f.outer), [13, 13]);

  abort.abort();
  assert.deepEqual(await f.ended, { how: 'closing' });
  assert.equal(f.input.raw, false);
  assert.deepEqual(f.sizes().at(-1), size(24, 14));
  assert.ok(f.writes.at(-1).endsWith(RESTORE + CSI + 'r'));
  await drain(f.outer);
  assert.equal(f.outer.modes.bracketedPasteMode, false);
  assert.equal(bottom(f.outer), '');
});

test('loss clears the local bar; reopening requests full height using the same terminal ID', async (t) => {
  const shown = {};
  const f = peer(t, { shown });
  f.type(toggle + '中');
  f.disconnect();
  assert.deepEqual(await f.ended, { how: 'lost' });
  await drain(f.outer);
  assert.equal(bottom(f.outer), '');
  assert.deepEqual(f.sizes(), [size(100, 10)]);
  const again = peer(t, { shown });
  assert.deepEqual(again.requests[0], { type: 'terminal.open', ...atTerminal, ...defaults });
  again.type('a');
  assert.deepEqual(again.typed(), ['a']);
});

test('CLI help and config expose --no-compose-bar and a local persistent opt-out in both languages', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'ccdt-compose-config-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const run = ccdtProcess(t);
  const cli = (args, lang = 'zh_CN.UTF-8') =>
    run(args, {
      env: {
        HOME: root,
        XDG_CONFIG_HOME: root,
        CCDT_CONFIG_DIR: root,
        LC_ALL: lang,
        CCDT_TOKEN: '',
      },
    });
  for (const [lang, shortcut] of [
    ['zh_CN.UTF-8', /Ctrl\+\].*本地输入栏/],
    ['en_US.UTF-8', /Ctrl\+\].*local compose bar/],
  ]) {
    const help = await cli(['--no-compose-bar', '--help'], lang);
    assert.equal(help.status, 0);
    assert.match(help.stderr, shortcut);
    assert.match(help.stderr, /--no-compose-bar.*ccdt config ccdt\.composeBar off/);
  }
  assert.match((await cli(['config'])).stderr, /ccdt\.composeBar.*默认（开启）/);
  const saved = await cli(['config', 'ccdt.composeBar', 'off'], 'en_US.UTF-8');
  assert.equal(saved.status, 0, saved.stderr);
  assert.match(saved.stderr, /ccdt compose bar: Off/);
  assert.equal(new Config({ cli: root }).composeBar, false);
  assert.match((await cli(['config', 'ccdt.composeBar'])).stderr, /底部输入栏：关闭/);
  await cli(['config', 'ccdt.composeBar', 'default']);
  assert.equal(new Config({ cli: root }).composeBar, undefined);
});
