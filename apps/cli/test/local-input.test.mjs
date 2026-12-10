import './zh.mjs';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import headless from '@xterm/headless';
import { Draft, layout, PASTE_END, PASTE_START } from '../src/compose.mjs';
import { t } from '../src/i18n.mjs';
import { RESTORE, relay } from '../src/terminal.mjs';
import { TerminalScreen } from '../src/terminal-screen.mjs';

const id = { sessionId: 's', terminalId: 't' };
const rule = '─'.repeat(56);
const status = '  ⏵⏵ auto mode on (shift+tab to cycle)';
const placeholder = 'Try asking Claude to fix a test';
const cup = (row, col = 0) => `\x1b[${row + 1};${col + 1}H`;
const classic = (row = 3, cursor = row) =>
  '\x1b[2J' +
  cup(row - 2) +
  '◐ Thinking' +
  cup(row - 1) +
  rule +
  cup(row) +
  '❯ \x1b[2m' +
  placeholder +
  '\x1b[22m' +
  cup(row + 1) +
  rule +
  cup(row + 2) +
  '\x1b[35m' +
  status +
  '\x1b[0m' +
  cup(cursor, 2);

async function fixture(context, { localInput, tty = true } = {}) {
  const service = new EventEmitter();
  const sent = [];
  const requests = [];
  const writes = [];
  const flushed = [];
  const input = new PassThrough();
  input.isTTY = tty;
  input.setRawMode = (on) => (input.raw = on);
  const output = Object.assign(new EventEmitter(), { columns: 64, rows: 12, isTTY: tty });
  const actual = new headless.Terminal({
    cols: output.columns,
    rows: output.rows,
    allowProposedApi: true,
  });
  output.write = (chunk, written) => {
    writes.push(chunk);
    if (written) flushed.push(written);
    actual.write(chunk);
  };
  service.send = (message) => sent.push(message);
  service.request = (command) => {
    requests.push(command);
    return command.type === 'terminal.send' ? service.submit(command) : Promise.resolve();
  };
  service.submit = () => Promise.resolve();
  const done = relay(service, id.sessionId, {}, input, output, { localInput });
  service.emit('message', { type: 'terminal.opened', ...id });
  context.after(async () => {
    service.emit('end');
    await done;
    actual.dispose();
  });
  const frame = (data) =>
    service.emit('message', {
      type: 'terminal.data',
      ...id,
      data,
      bytes: Buffer.byteLength(data),
    });
  // The real terminal is also an emulator here: assert on rendered cells, not on escape strings.
  const settled = async () => {
    await delay(10);
    await new Promise((resolve) => actual.write('', resolve));
  };
  const remote = async (data) => {
    frame(data);
    await settled();
  };
  const send = async (data) => {
    input.write(data);
    await settled();
  };
  const line = (row) => actual.buffer.active.getLine(actual.buffer.active.baseY + row);
  return {
    service,
    input,
    output,
    actual,
    line,
    writes,
    sent,
    flushed,
    frame,
    remote,
    settled,
    send,
    done,
    typed: () =>
      sent
        .filter(({ type }) => type === 'terminal.input')
        .map(({ data }) => data)
        .join(''),
    submits: () => requests.filter(({ type }) => type === 'terminal.send'),
    row: (row) => line(row).translateToString(true),
    cursor: () => [actual.buffer.active.cursorY, actual.buffer.active.cursorX],
    resize: (cols, rows) => {
      actual.resize(cols, rows);
      Object.assign(output, { columns: cols, rows }).emit('resize');
    },
  };
}

test('text is drawn right after the real prompt, with its grapheme cursor; relative remote output still uses the remote cursor', async (context) => {
  const f = await fixture(context);
  await f.remote(classic());
  await f.send('中👩‍💻e\u0301');
  assert.equal(f.row(3), '❯ 中👩‍💻e\u0301');
  assert.deepEqual(f.cursor(), [3, 7]);
  assert.equal(!!f.line(3).getCell(2).isDim(), false);
  assert.equal(f.typed(), '');
  await f.send('\x1b[Dz\n尾');
  assert.equal(f.row(3), '❯ 中👩‍💻z');
  assert.equal(f.row(4), '  尾e\u0301');
  await f.remote('\x1b[2A\r◒ Thinking\x1b[2B\x1b[3G');
  assert.equal(f.row(1), '◒ Thinking');
  assert.equal(f.row(4), '  尾e\u0301');
  await f.remote(classic(5));
  assert.equal(f.row(5), '❯ 中👩‍💻z');
  assert.equal(f.row(6), '  尾e\u0301');
  assert.deepEqual(f.cursor(), [6, 4]);
  assert.equal(f.actual.buffer.active.baseY, 0);
});

test('slash and non-text keys use the remote CLI, including slash-menu keys typed before any echo', async (context) => {
  const f = await fixture(context);
  await f.remote(classic());
  const controls = '\x1b[A\t\x03\r\x1bOP\x1b[<0;3;4M';
  await f.send(controls);
  await f.send('/');
  await f.send('he\t');
  assert.equal(f.typed(), controls + '/he\t');
  await f.remote('\x1b[2J\x1b[H  /help   Show help');
  await f.send('\x1b[B\x1b');
  await f.remote(classic());
  await f.send('本地');
  assert.equal(f.typed(), controls + '/he\t\x1b[B\x1b');
  assert.equal(f.row(3), '❯ 本地');
});

test('Enter sends the exact draft once, including CJK and split bracketed paste; success restores the rows and SGR', async (context) => {
  const f = await fixture(context);
  await f.remote(classic() + '\x1b[32m');
  await f.send('!中文\n第二');
  f.input.write(PASTE_START.slice(0, 3));
  f.input.write(PASTE_START.slice(3) + '贴\r\n第三' + PASTE_END.slice(0, 4));
  await f.send(PASTE_END.slice(4) + '\x1b\r末');
  assert.equal(f.row(5), '  第三');
  assert.equal(f.row(6), '  末');
  await f.send('\r');
  assert.deepEqual(f.submits(), [
    { type: 'terminal.send', ...id, text: '!中文\n第二贴\n第三\n末' },
  ]);
  assert.equal(f.typed(), '');
  assert.equal(f.row(3), '❯ ' + placeholder);
  assert.equal(f.row(4), rule);
  assert.equal(f.row(5), status);
  assert.equal(f.line(5).getCell(2).getFgColor(), 5);
  await f.remote('\x1b[1;1HX');
  assert.equal(f.line(0).getCell(0).getFgColor(), 2);
});

test('a refusal keeps the draft, shows the localized server message and clears it on a key or after four seconds', async (context) => {
  const f = await fixture(context);
  const reason = t('service:terminal.waiting');
  f.service.submit = () => Promise.reject(new Error(reason));
  await f.remote(classic());
  await f.send('留着\r');
  assert.equal(f.row(3), '❯ 留着');
  assert.equal(f.row(4).trim(), reason);
  await f.send('\x1b[D');
  assert.equal(f.row(4), rule);
  await f.send('\r');
  assert.equal(f.row(4).trim(), reason);
  await delay(4000);
  await f.settled();
  assert.equal(f.row(4), rule);
  assert.equal(f.row(3), '❯ 留着');
});

test('a menu hides a multi-line draft, restores covered rows, and routes keys until a new prompt returns', async (context) => {
  const f = await fixture(context);
  await f.remote(classic());
  await f.send('草稿\n还没发\n第三行');
  // The remote only rewrites the input row, not the rule or status that the draft had covered.
  await f.remote(cup(3) + '\x1b[2K  ❯ 1. Approve this tool?');
  assert.equal(f.row(3), '  ❯ 1. Approve this tool?');
  assert.equal(f.row(4), rule);
  assert.equal(f.row(5), status);
  await f.send('\x1b[B\r');
  assert.equal(f.typed(), '\x1b[B\r');
  assert.deepEqual(f.submits(), []);
  await f.remote(classic(4));
  assert.equal(f.row(4), '❯ 草稿');
  assert.equal(f.row(5), '  还没发');
  assert.equal(f.row(6), '  第三行');
});

test('a bracketed paste starts a draft; encoded terminal keys edit it without going to the PTY', async (context) => {
  const f = await fixture(context);
  await f.remote(classic());
  await f.send(PASTE_START + '🍊\n尾' + PASTE_END);
  assert.equal(f.row(3), '❯ 🍊');
  assert.equal(f.row(4), '  尾');
  await f.send('\x1b[57356u\x1b[13;3u\x1b[106;5u\x1b[20320u');
  await f.send('\x1b[13u');
  assert.deepEqual(f.submits(), [{ type: 'terminal.send', ...id, text: '🍊\n\n\n你尾' }]);
  assert.equal(f.typed(), '');
});

test('Esc and Ctrl+C cancel, a second Ctrl+C passes through; Backspace on an empty draft ends editing', async (context) => {
  const f = await fixture(context);
  await f.remote(classic());
  await f.send('a\b');
  assert.equal(f.row(3).trimEnd(), '❯');
  await f.send('\x7f');
  assert.equal(f.row(3), '❯ ' + placeholder);
  await f.send('b\x03\x03');
  assert.equal(f.row(3), '❯ ' + placeholder);
  assert.equal(f.typed(), '\x03');
  await f.send('c\x1b');
  await delay(35);
  await f.settled();
  assert.equal(f.row(3), '❯ ' + placeholder);
  assert.equal(f.typed(), '\x03');
});

test('draft movement and deletion act on graphemes, logical lines and display columns', () => {
  const draft = new Draft();
  const type = (text) => draft.edit({ text });
  const key = (value) => draft.edit({ value });
  type('one two');
  key('\x17'); // Ctrl+W
  type('👩‍💻x');
  key('\x1b[D');
  key('\b');
  assert.equal(draft.text, 'one x');
  key('\x01'); // Ctrl+A
  key('\x1b[3~');
  key('\x1b[F');
  key('\x15'); // Ctrl+U
  assert.equal(draft.text, '');
  type('甲乙丙\nxyz');
  key('\x1b[A'); // 3 display columns -> stop after 甲
  assert.equal(draft.at, 1);
  key('\x1b[B');
  assert.equal(draft.at, draft.text.length);
  key('\x1b[H');
  key('\x0b'); // Ctrl+K
  key('\x1b[A');
  key('\x05'); // Ctrl+E
  assert.equal(draft.at, 3);
  assert.deepEqual(layout('abc中🙂e', 4, 4), {
    lines: ['abc', '中🙂', 'e'],
    cursor: { row: 1, col: 2 },
  });
});

test('keystrokes while sending are applied locally to the next draft on success or the original on refusal', async (context) => {
  const f = await fixture(context);
  let answer;
  f.service.submit = () => new Promise((resolve, reject) => (answer = { resolve, reject }));
  await f.remote(classic());
  await f.send('首条\r后');
  await f.remote(cup(3) + '\x1b[2K  Waiting for a choice');
  await f.send('续\x1b[D加');
  assert.equal(f.typed(), '');
  answer.resolve();
  await f.remote(classic());
  assert.equal(f.row(3), '❯ 后加续');
  await f.send('\r!');
  answer.reject(new Error(t('service:terminal.unready')));
  await f.settled();
  assert.equal(f.row(3), '❯ 后加!续');
  assert.equal(f.typed(), '');
  assert.deepEqual(
    f.submits().map(({ text }) => text),
    ['首条', '后加续'],
  );
});

test('resizing forwards the size, repaints the clean viewport and wraps the draft without scrolling', async (context) => {
  const f = await fixture(context);
  await f.remote(classic());
  await f.send('a'.repeat(38) + '中');
  f.resize(40, 10);
  await f.settled();
  assert.equal(f.row(4), '❯ ' + 'a'.repeat(37));
  assert.equal(f.row(5), '  a中');
  assert.deepEqual(f.cursor(), [5, 5]);
  assert.equal(f.actual.buffer.active.baseY, 0);
  assert.deepEqual(
    f.sent.find(({ type }) => type === 'terminal.resize'),
    {
      type: 'terminal.resize',
      ...id,
      cols: 40,
      rows: 10,
    },
  );
  await f.send('\x03');
  assert.equal(f.row(5), rule.slice(0, 40));
});

test('a paste begun during a send stays local even if the reply and an approval arrive before its end', async (context) => {
  const f = await fixture(context);
  let resolve;
  f.service.submit = () => new Promise((done) => (resolve = done));
  await f.remote(classic());
  await f.send('首条\r' + PASTE_START + '还');
  resolve();
  await f.remote(cup(3) + '\x1b[2K  Waiting for a choice');
  await f.send('有\n一句' + PASTE_END);
  assert.equal(f.typed(), '');
  await f.remote(classic());
  assert.equal(f.row(3), '❯ 还有');
  assert.equal(f.row(4), '  一句');
});

test('a split control sequence following a draft has no local paint inserted in it', async (context) => {
  const f = await fixture(context);
  await f.remote(classic());
  await f.send('draft');
  await f.remote('\x1b[');
  assert.equal(f.writes.at(-1), '\x1b[');
  await f.send('x');
  assert.equal(f.typed(), 'x');
  await f.remote('0m');
  assert.equal(f.row(3), '❯ draft');
});

test('opt-out and a prompt without its cursor both keep the relay plain', async (context) => {
  for (const [options, cursor] of [
    [{ localInput: false }, 3],
    [{}, 5],
    [{ tty: false }, 3],
  ]) {
    const f = await fixture(context, options);
    const original = classic(3, cursor);
    await f.remote(original);
    await f.send('中\x1b[D\r');
    assert.equal(f.typed(), '中\x1b[D\r');
    assert.deepEqual(f.writes, [original]);
    assert.deepEqual(f.submits(), []);
  }
});

test('an actual detection error removes the overlay and falls back to byte-for-byte relay', async (context) => {
  const f = await fixture(context);
  await f.remote(classic());
  await f.send('草稿');
  context.mock.method(TerminalScreen.prototype, 'prompt', () => {
    throw new Error('no mirror');
  });
  await f.send('中\x1b[D\r');
  assert.equal(f.typed(), '中\x1b[D\r');
  assert.equal(f.row(3), '❯ ' + placeholder);
  await f.remote(classic());
  await f.send('仍然转发');
  assert.equal(f.typed(), '中\x1b[D\r仍然转发');
});

test('each remote frame is written and ACKed without waiting for the mirror or the overlay', async (context) => {
  const f = await fixture(context);
  const original = classic();
  f.frame(original);
  assert.deepEqual(f.writes, [original]);
  assert.deepEqual(f.sent, []);
  f.flushed.shift()();
  assert.deepEqual(f.sent, [{ type: 'terminal.ack', ...id, bytes: Buffer.byteLength(original) }]);
  await f.send('local');
  const remote = cup(1) + 'remote' + cup(3, 2);
  f.frame(remote);
  assert.equal(f.writes.at(-1), remote); // a repair only precedes the remote write
  f.flushed.shift()();
  assert.deepEqual(f.sent.at(-1), {
    type: 'terminal.ack',
    ...id,
    bytes: Buffer.byteLength(remote),
  });
  await f.settled();
  assert.equal(f.row(3), '❯ local');
});

test('ending repaints the draft and modes, with no late drawing from an outstanding send', async (context) => {
  const f = await fixture(context);
  let resolve;
  f.service.submit = () => new Promise((done) => (resolve = done));
  await f.remote(classic());
  await f.send('pending\r');
  f.service.emit('message', { type: 'terminal.detached', ...id, reason: 'taken' });
  assert.deepEqual(await f.done, { how: 'taken' });
  assert.equal(f.input.raw, false);
  assert.equal(f.writes.at(-1), RESTORE);
  resolve();
  await f.settled();
  assert.equal(f.writes.at(-1), RESTORE);
  assert.equal(f.row(3), '❯ ' + placeholder);
});
