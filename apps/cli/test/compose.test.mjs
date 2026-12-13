import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import headless from '@xterm/headless';
import { followLanguage } from '../../desktop/electron/words.mjs';
import { Draft, OPENERS, keyOf, stops } from '../src/compose.mjs';
const isOpener = OPENERS['ctrl+]'].is;
import { relay } from '../src/terminal.mjs';

followLanguage('en');

test('Ctrl+] opens the box as terminals send it, plain or in the keyboard protocols Claude Code may switch on', () => {
  for (const key of ['\x1d', '\x1b[93;5u', '\x1b[93;69u', '\x1b[93;5:1u', '\x1b[27;5;93~'])
    assert.ok(isOpener(key), JSON.stringify(key));
  for (const key of [']', '\x1b[93;5:3u', '\x1b[93;7u', 'x\x1d']) assert.ok(!isOpener(key));
  // F2, where it is the key chosen: as xterm, the kitty protocol, older terminals and the Linux console send it.
  for (const key of [
    '\x1bOQ',
    '\x1b[Q',
    '\x1b[1;1Q',
    '\x1b[1;65:1Q',
    '\x1b[12~',
    '\x1b[12;1~',
    '\x1b[[B',
  ])
    assert.ok(OPENERS.f2.is(key), JSON.stringify(key));
  // Not F2 with Shift or Ctrl held, its release, F1 or F3, or F2 among other input.
  for (const key of [
    '\x1b[1;2Q',
    '\x1b[1;5Q',
    '\x1b[1;1:3Q',
    '\x1bOP',
    '\x1bOR',
    '\x1b[13~',
    'a\x1bOQ',
    '\x1d',
  ])
    assert.ok(!OPENERS.f2.is(key), JSON.stringify(key));
  assert.equal(keyOf('\x1b[97;5u'), 'home');
  assert.equal(keyOf('\x1b[27;5;106~'), 'newline');
  assert.equal(keyOf('\x1b[13;3u'), 'newline');
  assert.equal(keyOf('\x1b[27u'), 'escape');
  assert.equal(keyOf('\x1b[127u'), 'backspace');
});

test('the draft edits by graphemes and lays out wide characters in two cells', () => {
  const draft = new Draft();
  draft.insert('中文👍🏽 ok');
  draft.edit('backspace');
  draft.edit('killWord');
  assert.equal(draft.text, '中文👍🏽 ');
  draft.edit('left');
  draft.edit('backspace');
  assert.equal(draft.text, '中文 ');
  draft.set('');
  draft.insert('一二三四五\r\nab');
  // Nine cells to a line: the fifth character goes to the next one.
  assert.deepEqual(draft.layout(12, 3), {
    lines: ['> 一二三四', '  五', '  ab'],
    col: 5,
    row: 3,
    at: 4,
  });
  assert.deepEqual(draft.layout(12, 2).lines, ['  五', '  ab']);
});

test('output stopping inside an escape sequence is told from output between them', () => {
  assert.equal(stops(0, 'text\x1b[3'), 2);
  assert.equal(stops(2, '1mmore'), 0);
  assert.equal(stops(0, '\x1b]0;ti'), 3);
  assert.equal(stops(3, 'tle\x07'), 0);
  assert.equal(stops(0, '\x1b]8;;x\x1b'), 4);
  assert.equal(stops(4, '\\done'), 0);
  assert.equal(stops(0, '\x1b'), 1);
  assert.equal(stops(1, '(B'), 0);
});

function fakes(refuse) {
  const service = new EventEmitter();
  const sent = [];
  const requests = [];
  service.send = (message) => sent.push(message);
  service.request = async (command) => {
    requests.push(command);
    if (command.type === 'terminal.send' && refuse) throw new Error(refuse);
    return {};
  };
  const input = new PassThrough();
  input.setRawMode = () => {};
  const output = new PassThrough();
  Object.assign(output, { columns: 40, rows: 12 });
  const screen = new headless.Terminal({ cols: 40, rows: 12, allowProposedApi: true });
  output.on('data', (chunk) => screen.write(String(chunk)));
  const lines = () =>
    new Promise((resolve) => screen.write('', resolve)).then(() => {
      const buffer = screen.buffer.active;
      return Array.from({ length: 12 }, (_, row) =>
        buffer
          .getLine(buffer.viewportY + row)
          .translateToString(true)
          .trimEnd(),
      );
    });
  const remote = (data) =>
    service.emit('message', {
      type: 'terminal.data',
      sessionId: 's',
      terminalId: 't',
      data,
      bytes: data.length,
    });
  const last = (type) => sent.filter((message) => message.type === type).at(-1);
  return { service, sent, last, requests, input, output, screen, lines, remote };
}
const tick = () => new Promise((resolve) => setImmediate(resolve));
const press = async (f, ...keys) => {
  for (const key of keys) {
    f.input.write(key);
    await tick();
  }
};

test('Claude Code goes on above the open box, and a message written there is sent whole', async () => {
  const f = fakes();
  const draft = new Draft();
  const ended = relay(f.service, 's', {}, f.input, f.output, { draft });
  await tick();
  f.service.emit('message', { type: 'terminal.opened', sessionId: 's', terminalId: 't' });
  f.remote('> ');
  await press(f, '\x1d');
  // Claude Code is told of the rows it keeps.
  assert.deepEqual(f.last('terminal.resize'), {
    type: 'terminal.resize',
    sessionId: 's',
    terminalId: 't',
    cols: 40,
    rows: 8,
  });
  // Its output scrolls in the rows above the box, an escape sequence split across two pieces included.
  for (let i = 1; i <= 10; i++) f.remote(`\r\nline ${i}`);
  f.remote('\x1b[3');
  f.remote('1mred\x1b[0m');
  await press(f, '中文', '\x7f', '字', '\x1b\r', 'ok');
  let screen = await f.lines();
  assert.deepEqual(screen.slice(0, 8), [
    'line 3',
    'line 4',
    'line 5',
    'line 6',
    'line 7',
    'line 8',
    'line 9',
    'line 10red',
  ]);
  assert.match(screen[8], /^ ccdt compose · Enter send/);
  assert.deepEqual(screen.slice(9), ['> 中字', '  ok', '']);
  // The real cursor stands at the draft's, for an input method's window to follow.
  assert.deepEqual([f.screen.buffer.active.cursorY, f.screen.buffer.active.cursorX], [10, 4]);
  // Mouse reports still reach Claude Code, for scrolling its view.
  await press(f, '\x1b[<65;10;5M');
  assert.equal(f.last('terminal.input').data, '\x1b[<65;10;5M');
  await press(f, '\r');
  assert.deepEqual(f.requests.at(-1), {
    type: 'terminal.send',
    sessionId: 's',
    terminalId: 't',
    text: '中字\nok',
  });
  assert.equal(draft.text, '');
  // Closed, the region and the box are gone, Claude Code's cursor back where its output left it and its rows given
  // back.
  await press(f, '\x1d');
  assert.equal(f.last('terminal.resize').rows, 12);
  f.remote('\r\nafter');
  screen = await f.lines();
  assert.deepEqual(screen.slice(6, 12), ['line 9', 'line 10red', 'after', '', '', '']);
  f.service.emit('message', { type: 'terminal.closed', sessionId: 's', terminalId: 't' });
  await ended;
});

test('a message the service refuses stays in the box with why; Esc empties it, then closes', async () => {
  const f = fakes('it waits');
  const draft = new Draft();
  const ended = relay(f.service, 's', {}, f.input, f.output, { draft });
  f.service.emit('message', { type: 'terminal.opened', sessionId: 's', terminalId: 't' });
  await press(f, '\x1b[93;5u', 'hello', '\r');
  await tick();
  const screen = await f.lines();
  assert.match(screen[8], /^ Not sent: it waits · ccdt compose/);
  assert.equal(screen[9], '> hello');
  assert.equal(draft.text, 'hello');
  await press(f, '\x1b');
  assert.equal(draft.text, '');
  await press(f, '\x1b');
  assert.equal(f.last('terminal.resize').rows, 12);
  // Ended while open, the box is cleared too.
  await press(f, '\x1d', 'again');
  f.service.emit('message', { type: 'terminal.closed', sessionId: 's', terminalId: 't' });
  await ended;
  assert.deepEqual((await f.lines()).slice(8), ['', '', '', '']);
  assert.equal(draft.text, 'again');
});

test('with the box switched off, Ctrl+] is passed on like any key', async () => {
  const f = fakes();
  const ended = relay(f.service, 's', {}, f.input, f.output);
  f.service.emit('message', { type: 'terminal.opened', sessionId: 's', terminalId: 't' });
  await press(f, '\x1d');
  assert.deepEqual(f.last('terminal.input'), {
    type: 'terminal.input',
    sessionId: 's',
    terminalId: 't',
    data: '\x1d',
  });
  f.service.emit('message', { type: 'terminal.closed', sessionId: 's', terminalId: 't' });
  await ended;
});

test('with F2 chosen it opens and closes the box, and Ctrl+] goes to Claude Code', async () => {
  const f = fakes();
  const ended = relay(f.service, 's', {}, f.input, f.output, { draft: new Draft(), key: 'f2' });
  await tick();
  f.service.emit('message', { type: 'terminal.opened', sessionId: 's', terminalId: 't' });
  await press(f, '\x1d');
  assert.equal(f.last('terminal.input').data, '\x1d');
  assert.equal(f.last('terminal.resize'), undefined);
  await press(f, '\x1bOQ', 'hi');
  assert.equal(f.last('terminal.resize').rows, 8);
  const screen = await f.lines();
  assert.match(screen[8], /F2 close/);
  assert.equal(screen[9], '> hi');
  // In the open box Ctrl+] is no key of the draft's, and is not passed on.
  await press(f, '\x1d', '\x1bOQ');
  assert.equal(f.last('terminal.resize').rows, 12);
  assert.equal(f.sent.filter((message) => message.type === 'terminal.input').length, 1);
  f.service.emit('message', { type: 'terminal.closed', sessionId: 's', terminalId: 't' });
  await ended;
});

test('opened from the start, the terminal is made with the rows the box leaves, and the key closes it', async () => {
  const f = fakes();
  const draft = new Draft();
  const ended = relay(f.service, 's', {}, f.input, f.output, { draft, open: true });
  await tick();
  assert.deepEqual(f.requests[0], { type: 'terminal.open', sessionId: 's', cols: 40, rows: 8 });
  // Nothing is said of a size before there is a terminal.
  assert.equal(f.last('terminal.resize'), undefined);
  f.service.emit('message', { type: 'terminal.opened', sessionId: 's', terminalId: 't' });
  // What the service sends on showing a terminal: the screen cleared, then as it stands.
  f.remote('\x1b[2J\x1b[H● ready\r\n> ');
  await press(f, 'first');
  let screen = await f.lines();
  assert.deepEqual(screen.slice(0, 2), ['● ready', '>']);
  assert.match(screen[8], /^ ccdt compose · Enter send/);
  assert.equal(screen[9], '> first');
  await press(f, '\x1d');
  assert.equal(f.last('terminal.resize').rows, 12);
  screen = await f.lines();
  assert.deepEqual(screen.slice(8), ['', '', '', '']);
  assert.equal(draft.text, 'first');
  f.service.emit('message', { type: 'terminal.closed', sessionId: 's', terminalId: 't' });
  await ended;
});

// Claude Code's output as it came from a real one (CLI 2.1.321, a session typed in, a reply, a menu), and keys of
// every kind but Ctrl+] alone.
const recorded = JSON.parse(
  readFileSync(new URL('./fixtures/claude-output.json', import.meta.url), 'utf8'),
);
const KEYS = [
  'h',
  '中文',
  '\x1b[A',
  '\x1b',
  '\x1b[200~粘贴\r\n两行\x1b[201~',
  '\x1b[<65;10;5M',
  '\x1b[',
  'Z',
  '\x1b[93;5',
  'u',
  'x\x1d',
  '\x1d\x1d',
  '\x7f',
  '\r',
];
async function session(draft, chunks) {
  const f = fakes();
  const written = [];
  f.output.on('data', (chunk) => written.push(String(chunk)));
  const ended = relay(f.service, 's', {}, f.input, f.output, draft ? { draft } : {});
  f.service.emit('message', { type: 'terminal.opened', sessionId: 's', terminalId: 't' });
  for (const [index, chunk] of chunks.entries()) {
    f.remote(chunk);
    if (index % 3 === 0) f.input.emit('data', KEYS[(index / 3) % KEYS.length]);
    if (index === 10) {
      f.output.rows = 20;
      f.output.emit('resize');
    }
    if (index % 5 === 0) await tick();
  }
  await tick();
  f.service.emit('message', { type: 'terminal.closed', sessionId: 's', terminalId: 't' });
  await ended;
  return { written, sent: f.sent, requests: f.requests };
}

test('closed, the box changes nothing: the same output written, the same messages sent as without it', async () => {
  const whole = recorded.join('');
  const every = (size) =>
    Array.from({ length: Math.ceil(whole.length / size) }, (_, i) =>
      whole.slice(i * size, (i + 1) * size),
    );
  // Cut two characters into each escape sequence, and between the halves of each character outside the BMP.
  const at = (pattern, offset) => {
    const cuts = [...whole.matchAll(pattern)].map((match) => match.index + offset);
    return [0, ...cuts]
      .map((from, i) => whole.slice(from, cuts[i] ?? whole.length))
      .filter(Boolean);
  };
  for (const chunks of [recorded, every(7), every(1000), at(/\x1b/g, 2), at(/[\ud800-\udbff]/g, 1)])
    assert.deepEqual(await session(new Draft(), chunks), await session(undefined, chunks));
});
