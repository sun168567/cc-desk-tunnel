import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import headless from '@xterm/headless';
import { followLanguage } from '../../desktop/electron/words.mjs';
import {
  MACOS_SCRIPT,
  WINDOWS_SCRIPT,
  isPasteImageKey,
  parseClipboardOutput,
  pasteClipboardImage,
  readClipboardImage,
} from '../src/clipboard.mjs';
import { Draft } from '../src/compose.mjs';
import { PASTED_LIMIT, clearPastedImages, writePasted } from '../src/pasted.mjs';
import { relay } from '../src/terminal.mjs';

followLanguage('en');

const PNG_SAMPLE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

test('isPasteImageKey matches standalone Ctrl+V and Alt+V in plain, kitty and modifyOtherKeys encodings', () => {
  for (const key of [
    '\x16',
    '\x1bv',
    '\x1bV',
    '\x1b[118;5u',
    '\x1b[86;5u',
    '\x1b[118;69u',
    '\x1b[118;5:1u',
    '\x1b[27;5;118~',
    '\x1b[118;3u',
    '\x1b[86;3u',
    '\x1b[118;67u',
    '\x1b[118;3:1u',
    '\x1b[27;3;118~',
  ])
    assert.ok(isPasteImageKey(key), JSON.stringify(key));

  for (const key of [
    'v',
    'V',
    'a\x16',
    '\x16a',
    'a\x1bv',
    '\x1b[118;5:3u',
    '\x1b[118;3:3u',
    '\x1b[118;6u',
    '\x1b[118;7u',
    '\x1b[118u',
    '\x1b[93;5u',
  ])
    assert.ok(!isPasteImageKey(key), JSON.stringify(key));
});

test('parseClipboardOutput handles image bytes, file lists, size limits, and empty or unsafe output', () => {
  assert.equal(parseClipboardOutput(''), null);
  assert.equal(parseClipboardOutput('   '), null);
  assert.equal(parseClipboardOutput('UNKNOWN:abc'), null);
  assert.throws(() => parseClipboardOutput('TOO_LARGE'), /20 MB/);

  const parsed = parseClipboardOutput(`PNG:${PNG_SAMPLE.toString('base64')}`);
  assert.equal(parsed?.kind, 'bytes');
  assert.equal(parsed?.extension, 'png');
  assert.deepEqual(parsed?.bytes, PNG_SAMPLE);

  // Single file string (PowerShell 5.1 ConvertTo-Json single-item form) and arrays with mixed file types.
  assert.deepEqual(parseClipboardOutput('FILES:"C:\\\\shot.PNG"'), {
    kind: 'files',
    paths: ['C:\\shot.PNG'],
  });
  assert.deepEqual(
    parseClipboardOutput(
      `FILES:${JSON.stringify([
        '/tmp/a.jpg',
        '/tmp/notes.txt',
        '/tmp/bad"name.png',
        '/tmp/escape\x1b[201~break.png',
        'relative/shot.png',
        '/tmp/b.webp',
      ])}`,
    ),
    { kind: 'files', paths: ['/tmp/a.jpg', '/tmp/b.webp'] },
  );
  assert.equal(parseClipboardOutput(`FILES:${JSON.stringify(['/tmp/notes.txt'])}`), null);
  // macOS JXA returns its value to stdout (never console.log which writes to stderr) and checks Finder file copies
  // before public.tiff so Finder file icons are not mistaken for pasted images.
  assert.ok(!MACOS_SCRIPT.includes('console.log'));
  assert.ok(
    MACOS_SCRIPT.indexOf("'NSFilenamesPboardType'") < MACOS_SCRIPT.indexOf("'public.tiff'"),
  );
});

test('readClipboardImage dispatches per platform and fails softly when no image or tool is present', async () => {
  // Windows
  const winCalls = [];
  const winImg = await readClipboardImage({
    platform: 'win32',
    run: async (file, args) => {
      winCalls.push([file, args]);
      return `PNG:${PNG_SAMPLE.toString('base64')}`;
    },
  });
  assert.equal(winCalls[0][0], 'powershell.exe');
  assert.ok(winCalls[0][1].includes('-STA'));
  assert.ok(winCalls[0][1].includes('-EncodedCommand'));
  assert.ok(!winCalls[0][1].includes('-Command'));
  const encodedIdx = winCalls[0][1].indexOf('-EncodedCommand');
  const decodedScript = Buffer.from(winCalls[0][1][encodedIdx + 1], 'base64').toString('utf16le');
  assert.ok(decodedScript.includes('Clipboard]::ContainsImage()'));
  assert.ok(decodedScript.includes('"PNG:"'));
  assert.ok(!/;\s*else\b/.test(decodedScript));
  assert.deepEqual(winImg, { kind: 'bytes', bytes: PNG_SAMPLE, extension: 'png' });

  // macOS
  const macCalls = [];
  const macImg = await readClipboardImage({
    platform: 'darwin',
    run: async (file, args) => {
      macCalls.push([file, args]);
      return `JPG:${PNG_SAMPLE.toString('base64')}`;
    },
  });
  assert.equal(macCalls[0][0], 'osascript');
  assert.deepEqual(macImg, { kind: 'bytes', bytes: PNG_SAMPLE, extension: 'jpg' });

  // Linux Wayland
  const waylandImg = await readClipboardImage({
    platform: 'linux',
    env: { WAYLAND_DISPLAY: 'wayland-0' },
    run: async (file, args) => {
      assert.equal(file, 'wl-paste');
      if (args.includes('--list-types')) return 'text/plain\nimage/webp\n';
      assert.deepEqual(args, ['--no-newline', '--type', 'image/webp']);
      return PNG_SAMPLE;
    },
  });
  assert.deepEqual(waylandImg, { kind: 'bytes', bytes: PNG_SAMPLE, extension: 'webp' });

  // Linux X11
  const x11Img = await readClipboardImage({
    platform: 'linux',
    env: { DISPLAY: ':0' },
    run: async (file, args) => {
      assert.equal(file, 'xclip');
      if (args.includes('TARGETS')) return 'UTF8_STRING\nimage/png\n';
      assert.deepEqual(args, ['-selection', 'clipboard', '-t', 'image/png', '-o']);
      return PNG_SAMPLE;
    },
  });
  assert.deepEqual(x11Img, { kind: 'bytes', bytes: PNG_SAMPLE, extension: 'png' });

  // Linux headless (no display server) or missing tool returns null.
  assert.equal(
    await readClipboardImage({
      platform: 'linux',
      env: {},
      run: async () => assert.fail('should not run without display'),
    }),
    null,
  );
  assert.equal(
    await readClipboardImage({
      platform: 'linux',
      env: { DISPLAY: ':0' },
      run: async () => {
        throw Object.assign(new Error('not found'), { code: 'ENOENT' });
      },
    }),
    null,
  );
  // Linux maxBuffer overflow surfaces size error.
  await assert.rejects(
    readClipboardImage({
      platform: 'linux',
      env: { WAYLAND_DISPLAY: 'wayland-0' },
      run: async (_file, args) => {
        if (args.includes('--list-types')) return 'image/png\n';
        throw Object.assign(new Error('maxBuffer'), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' });
      },
    }),
    /20 MB/,
  );
});

test('pasteClipboardImage writes bytes to pasted/, cleans expired files, formats remote suffix, and enforces size limit', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ccdt-pasted-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const oldFile = writePasted(dir, PNG_SAMPLE, '.png');
  const freshFile = writePasted(dir, PNG_SAMPLE, '.png');
  const tenDaysAgo = new Date(Date.now() - 10 * 24 * 3600 * 1000);
  utimesSync(oldFile, tenDaysAgo, tenDaysAgo);

  const pasted = await pasteClipboardImage({
    pastedDir: dir,
    where: ' (on the computer “laptop”)',
    read: async () => ({ kind: 'bytes', bytes: PNG_SAMPLE, extension: 'png' }),
    clear: clearPastedImages,
    write: writePasted,
  });
  assert.equal(pasted?.count, 1);
  assert.equal(existsSync(oldFile), false);
  assert.equal(existsSync(freshFile), true);
  const match = /^"(.+\.png)" \(on the computer “laptop”\)$/.exec(pasted.text);
  assert.ok(match, pasted.text);
  assert.deepEqual(readFileSync(match[1]), PNG_SAMPLE);

  // Copied image file paths are quoted directly without re-writing.
  const direct = await pasteClipboardImage({
    pastedDir: dir,
    read: async () => ({ kind: 'files', paths: ['/tmp/shot.png', '/tmp/doc.pdf'] }),
  });
  assert.deepEqual(direct, { text: '"/tmp/shot.png"', count: 1 });

  // Oversized image is rejected.
  await assert.rejects(
    pasteClipboardImage({
      pastedDir: dir,
      read: async () => ({
        kind: 'bytes',
        bytes: Buffer.alloc(PASTED_LIMIT + 1),
        extension: 'png',
      }),
    }),
    /20 MB/,
  );

  // Empty clipboard returns null.
  assert.equal(await pasteClipboardImage({ pastedDir: dir, read: async () => null }), null);
});

function fakes() {
  const service = new EventEmitter();
  const sent = [];
  const requests = [];
  service.send = (message) => sent.push(message);
  service.request = async (command) => {
    requests.push(command);
    return {};
  };
  const input = new PassThrough();
  input.setRawMode = () => {};
  const output = new PassThrough();
  Object.assign(output, { columns: 60, rows: 12 });
  const screen = new headless.Terminal({ cols: 60, rows: 12, allowProposedApi: true });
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
  return { service, sent, requests, input, output, lines };
}
const tick = () => new Promise((resolve) => setImmediate(resolve));

test('relay pastes clipboard image via bracketed paste in passthrough mode, and falls back when clipboard has no image', async () => {
  const f = fakes();
  let nextResult = { text: '"C:\\pasted\\shot.png"', count: 1 };
  const ended = relay(f.service, 's', {}, f.input, f.output, {
    pasteImage: async () => nextResult,
  });
  await tick();
  f.service.emit('message', { type: 'terminal.opened', sessionId: 's', terminalId: 't' });

  // Alt+V with an image sends bracketed paste with quoted path + trailing space.
  f.input.write('\x1bv');
  await tick();
  assert.deepEqual(
    f.sent.filter((m) => m.type === 'terminal.input').map((m) => m.data),
    ['\x1b[200~"C:\\pasted\\shot.png" \x1b[201~'],
  );

  // Ctrl+V with no image passes the raw key through to Claude Code.
  nextResult = null;
  f.input.write('\x16');
  await tick();
  assert.deepEqual(
    f.sent.filter((m) => m.type === 'terminal.input').map((m) => m.data),
    ['\x1b[200~"C:\\pasted\\shot.png" \x1b[201~', '\x16'],
  );

  f.service.emit('message', {
    type: 'terminal.closed',
    sessionId: 's',
    terminalId: 't',
    exitCode: 0,
  });
  await ended;
});

test('relay with open compose box inserts pasted image path into draft and shows status', async () => {
  const f = fakes();
  const draft = new Draft();
  let mode = 'image';
  const ended = relay(f.service, 's', {}, f.input, f.output, {
    draft,
    pasteImage: async () => {
      if (mode === 'error') throw new Error('Only images up to 20 MB are supported.');
      if (mode === 'empty') return null;
      return { text: '"/tmp/shot.png"', count: 1 };
    },
  });
  await tick();
  f.service.emit('message', { type: 'terminal.opened', sessionId: 's', terminalId: 't' });

  // Open compose box and paste an image with Ctrl+V.
  f.input.write('\x1d');
  await tick();
  f.input.write('look ');
  await tick();
  f.input.write('\x16');
  await tick();
  assert.equal(draft.text, 'look "/tmp/shot.png" ');
  let screen = await f.lines();
  assert.match(screen[8], /^ Image pasted · ccdt compose/);

  // Oversized error shows in status bar without altering draft.
  mode = 'error';
  f.input.write('\x1bv');
  await tick();
  assert.equal(draft.text, 'look "/tmp/shot.png" ');
  screen = await f.lines();
  assert.match(screen[8], /^ Only images up to 20 MB are supported\./);

  // Empty clipboard leaves draft untouched.
  mode = 'empty';
  f.input.write('\x16');
  await tick();
  assert.equal(draft.text, 'look "/tmp/shot.png" ');

  f.service.emit('message', {
    type: 'terminal.closed',
    sessionId: 's',
    terminalId: 't',
    exitCode: 0,
  });
  await ended;
});

test('relay ignores late clipboard paste result if terminal closes while reading clipboard', async () => {
  const f = fakes();
  let resolvePaste;
  const ended = relay(f.service, 's', {}, f.input, f.output, {
    pasteImage: () => new Promise((resolve) => (resolvePaste = resolve)),
  });
  await tick();
  f.service.emit('message', { type: 'terminal.opened', sessionId: 's', terminalId: 't' });
  f.input.write('\x16');
  await tick();
  f.service.emit('message', {
    type: 'terminal.closed',
    sessionId: 's',
    terminalId: 't',
    exitCode: 0,
  });
  await ended;
  resolvePaste({ text: '"/tmp/late.png"', count: 1 });
  await tick();
  assert.deepEqual(
    f.sent.filter((m) => m.type === 'terminal.input'),
    [],
  );
});

test('in-flight clipboard paste does not race with compose submit or opening the compose box', async () => {
  // 1. Compose box: pressing Enter while paste is pending discards the stale paste result.
  const f1 = fakes();
  const draft1 = new Draft();
  let resolvePaste1;
  const ended1 = relay(f1.service, 's', {}, f1.input, f1.output, {
    draft: draft1,
    pasteImage: () => new Promise((resolve) => (resolvePaste1 = resolve)),
  });
  await tick();
  f1.service.emit('message', { type: 'terminal.opened', sessionId: 's', terminalId: 't' });
  f1.input.write('\x1d');
  await tick();
  f1.input.write('hello');
  await tick();
  f1.input.write('\x16');
  await tick();
  f1.input.write('\r');
  await tick();
  resolvePaste1({ text: '"/tmp/stale.png"', count: 1 });
  await tick();
  assert.equal(draft1.text, '');
  f1.service.emit('message', {
    type: 'terminal.closed',
    sessionId: 's',
    terminalId: 't',
    exitCode: 0,
  });
  await ended1;

  // 2. Passthrough: opening compose box while paste is pending suppresses late PTY injection.
  const f2 = fakes();
  let resolvePaste2;
  const ended2 = relay(f2.service, 's', {}, f2.input, f2.output, {
    draft: new Draft(),
    pasteImage: () => new Promise((resolve) => (resolvePaste2 = resolve)),
  });
  await tick();
  f2.service.emit('message', { type: 'terminal.opened', sessionId: 's', terminalId: 't' });
  f2.input.write('\x16');
  await tick();
  f2.input.write('\x1d');
  await tick();
  resolvePaste2({ text: '"/tmp/late.png"', count: 1 });
  await tick();
  assert.deepEqual(
    f2.sent.filter((m) => m.type === 'terminal.input'),
    [],
  );
  f2.service.emit('message', {
    type: 'terminal.closed',
    sessionId: 's',
    terminalId: 't',
    exitCode: 0,
  });
  await ended2;
});

test(
  'the Windows clipboard script parses in Windows PowerShell',
  { skip: process.platform !== 'win32' },
  () => {
    const wrapper =
      "$errors = $null; $tokens = $null; [void][System.Management.Automation.Language.Parser]::ParseInput($env:CCDT_SCRIPT, [ref]$tokens, [ref]$errors); if ($errors.Count) { $errors | ForEach-Object { $_.Message }; exit 1 }; 'OK'";
    const out = execFileSync(
      'powershell.exe',
      [
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-EncodedCommand',
        Buffer.from(wrapper, 'utf16le').toString('base64'),
      ],
      {
        env: { ...process.env, CCDT_SCRIPT: WINDOWS_SCRIPT },
        encoding: 'utf8',
        windowsHide: true,
      },
    );
    assert.equal(out.trim(), 'OK');
  },
);
