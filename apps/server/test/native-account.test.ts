import assert from 'node:assert/strict';
import { test } from 'node:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  checkSetupToken,
  configureSetupToken,
  NativeLogin,
  savedTokenMalformed,
} from '../src/native-account.ts';
import type { TerminalSpawner } from '../src/native-terminal.ts';
import { setTimeout as delay } from 'node:timers/promises';
import { readNativeSettings, updateNativeSettings } from '../src/native-settings.ts';
import { saying, zhOf } from './fixtures/zh.ts';

// What a login reports once it is over, awaited rather than looked for after a guessed delay: on a busy machine the
// command's own timers fire late.
function reported<T>() {
  let report!: (value: T) => void;
  const value = new Promise<T>((resolve) => {
    report = resolve;
  });
  return { report, value };
}
async function eventually(check: () => boolean, ms = 5000) {
  for (const end = Date.now() + ms; !check(); await delay(10))
    if (Date.now() > end) throw new Error('timed out waiting');
}

test('setup token uses the CLI user settings, stays private and is removed without changing other settings', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'ccdt-account-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'settings.json');
  configureSetupToken(null, path);
  assert.equal(existsSync(path), false, 'ordinary logout does not create a settings file');
  writeFileSync(
    path,
    JSON.stringify({ env: { KEEP: 'yes' }, permissions: { allow: ['Read'] }, language: 'chinese' }),
  );
  const token = 'test-only-setup-token';
  configureSetupToken(token, path);
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), {
    env: { KEEP: 'yes', CLAUDE_CODE_OAUTH_TOKEN: token },
    permissions: { allow: ['Read'] },
    language: 'chinese',
  });
  if (process.platform !== 'win32') assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.equal(JSON.stringify(readNativeSettings(path)).includes(token), false);
  updateNativeSettings({ fastMode: true }, path);
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).env.CLAUDE_CODE_OAUTH_TOKEN, token);
  configureSetupToken(null, path);
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), {
    env: { KEEP: 'yes' },
    permissions: { allow: ['Read'] },
    language: 'chinese',
    fastMode: true,
  });
  writeFileSync(path, '{}');
  configureSetupToken(token, path);
  configureSetupToken(null, path);
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), {});
});

test('setup-token uses the official command, extracts its successful output and never forwards the secret', async () => {
  let data!: (text: string) => void, end!: (event: { exitCode: number }) => void;
  let args: string[] = [];
  const written: string[] = [],
    notices: string[] = [];
  const spawn: TerminalSpawner = (_file, command) => {
    args = command;
    return {
      pid: 1,
      onData: (listener) => {
        data = listener;
        return { dispose() {} };
      },
      onExit: (listener) => {
        end = listener;
        return { dispose() {} };
      },
      write: (text) => written.push(text.toString()),
      resize() {},
      pause() {},
      resume() {},
      kill() {
        end({ exitCode: 1 });
      },
    };
  };
  let result: { succeeded: boolean; token?: string } | undefined;
  let complete!: () => void;
  const completed = new Promise<void>((resolve) => {
    complete = resolve;
  });
  const login = new NativeLogin(
    'claude',
    (succeeded, token) => {
      result = { succeeded, token };
      complete();
    },
    (text) => notices.push(text),
    { method: 'setup-token', spawn },
  );
  assert.deepEqual(args, ['setup-token']);
  data('Sign in at: https://claude.ai/oauth/authorize?fixture=true\r\n');
  assert.equal(await login.url, 'https://claude.ai/oauth/authorize?fixture=true');
  login.submit('code#state');
  // Enter goes on its own, as a key pressed after the code is pasted.
  assert.deepEqual(written, ['code#state']);
  await eventually(() => written.length === 2);
  assert.deepEqual(written, ['code#state', '\r']);
  data('Your OAuth token (valid for 1 year):\r\n\x1b[33msk-ant-oat01-XX');
  data('\x1b[2Dte'); // Ink overwrites earlier cells instead of printing a fresh line.
  data('st\x1b[0m\r\nStore this token securely.\r\n');
  await delay(450);
  assert.equal(notices.length, 0);
  data('\x1b[2J\x1b[H'); // The CLI may clear its screen during teardown.
  end({ exitCode: 0 });
  await completed;
  assert.deepEqual(result, { succeeded: true, token: 'sk-ant-oat01-test' });

  // A command that shows the token but does not end is ended, and the token kept.
  const held = reported<{ succeeded: boolean; token?: string }>();
  const holding = new NativeLogin(
    'claude',
    (succeeded, token) => held.report({ succeeded, token }),
    () => {},
    { method: 'setup-token', spawn, tokenGraceMs: 50 },
  );
  data('https://claude.ai/oauth/authorize?fixture=true\r\n');
  await holding.url;
  holding.submit('code#state');
  data(
    'Your OAuth token (valid for 1 year):\r\n\r\n sk-ant-oat01-held\r\n\r\n Store this token securely.\r\n',
  );
  assert.deepEqual(await held.value, { succeeded: true, token: 'sk-ant-oat01-held' });

  const failed = reported<{ succeeded: boolean }>();
  const failure = new NativeLogin(
    'claude',
    (succeeded) => failed.report({ succeeded }),
    (text) => notices.push(text),
    { method: 'setup-token', spawn },
  );
  data('https://claude.ai/oauth/authorize?fixture=true\r\n');
  await failure.url;
  failure.submit('bad');
  data('OAuth error: Invalid code. ');
  data('Please make sure the full code was copied\r\nPress Enter to retry.\r\n');
  assert.deepEqual(await failed.value, { succeeded: false });
  assert.equal(
    failure.error,
    'OAuth error: Invalid code. Please make sure the full code was copied',
  );
  assert.equal(notices.length, 0);

  // As CLI 2.1.346 says it, offline: no stop after the retry hint. A token of any oat generation is hidden.
  const offline = reported<{ succeeded: boolean }>();
  const unreached = new NativeLogin(
    'claude',
    (succeeded) => offline.report({ succeeded }),
    () => {},
    { method: 'setup-token', spawn },
  );
  data('https://claude.ai/oauth/authorize?Ab12\r\n');
  await unreached.url;
  unreached.submit('code#state');
  data(
    "OAuth error: Couldn't get an answer from the sign-in service (EAI_AGAIN) for sk-ant-oat02-x_y.\r\n\r\n Press Enter to retry\r\n",
  );
  assert.deepEqual(await offline.value, { succeeded: false });
  assert.equal(
    unreached.error,
    "OAuth error: Couldn't get an answer from the sign-in service (EAI_AGAIN) for [token].",
  );

  // A code that gets neither a token nor an error ends the command, telling what it last showed.
  const waited = reported<{ succeeded: boolean }>();
  const waiting = new NativeLogin(
    'claude',
    (succeeded) => waited.report({ succeeded }),
    () => {},
    { method: 'setup-token', spawn, answerMs: 200 },
  );
  data('https://claude.ai/oauth/authorize?fixture=true\r\n');
  await waiting.url;
  waiting.submit('code#state');
  data('Paste code here if prompted > code#state\r\nCreating token…\r\n');
  assert.deepEqual(await waited.value, { succeeded: false });
  const told = zhOf(waiting.error!);
  assert.match(told, /^0 秒未拿到令牌，请重新生成链接。（官方命令：/);
  assert.match(told, /Creating token…/);
  assert.equal(told.includes('code#state'), false);

  const startup = new NativeLogin(
    'claude',
    () => {},
    () => {},
    { method: 'setup-token', spawn },
  );
  const rejected = assert.rejects(startup.url, /allowedProviders policy does not permit/);
  data(
    "setup-token creates a subscription token, which this machine's allowedProviders policy does not permit.\r\n",
  );
  end({ exitCode: 1 });
  await rejected;

  const missing = new NativeLogin(
    'claude',
    () => {},
    () => {},
    { method: 'setup-token', spawn },
  );
  const missingOutput = assert.rejects(missing.url, saying(/未能从输出读取令牌/));
  end({ exitCode: 0 });
  await missingOutput;

  // A token whose line is still being drawn when the command ends is not taken.
  const drawn = reported<{ succeeded: boolean; token?: string }>();
  const drawing = new NativeLogin(
    'claude',
    (succeeded, token) => drawn.report({ succeeded, token }),
    () => {},
    { method: 'setup-token', spawn },
  );
  data('https://claude.ai/oauth/authorize?fixture=true\r\n');
  await drawing.url;
  drawing.submit('code#state');
  data('Your OAuth token (valid for 1 year):\r\n\r\n sk-ant-oat01-hal');
  await delay(50);
  end({ exitCode: 0 });
  assert.deepEqual(await drawn.value, { succeeded: false, token: undefined });
});

test('a pasted setup token must look like one; the authorization code is told apart', () => {
  checkSetupToken('sk-ant-oat01-Ab_9-xY');
  const code = 'aBcD1234efGh#5678state';
  assert.throws(() => checkSetupToken(code), { code: 'token_is_code' });
  assert.throws(() => checkSetupToken(code), saying(/授权页的代码/));
  for (const wrong of ['sk-ant-api03-key', 'sk-ant-oat01-', 'sk-ant-oat01-a b', 'test-only-token'])
    assert.throws(() => checkSetupToken(wrong), { code: 'token_invalid' }, wrong);
});

test('a malformed token saved earlier is noticed; none saved or a proper one is not', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'ccdt-account-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'settings.json');
  assert.equal(savedTokenMalformed(path), false);
  writeFileSync(path, '{ not json');
  assert.equal(savedTokenMalformed(path), false);
  writeFileSync(path, '{}');
  configureSetupToken('aBcD1234efGh#5678state', path);
  assert.equal(savedTokenMalformed(path), true);
  configureSetupToken('sk-ant-oat01-Ab_9-xY', path);
  assert.equal(savedTokenMalformed(path), false);
  configureSetupToken(null, path);
  assert.equal(savedTokenMalformed(path), false);
});
