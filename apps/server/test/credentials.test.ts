import assert from 'node:assert/strict';
import { once } from 'node:events';
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { WebSocket } from 'ws';
import { PROTOCOL_VERSION, serverMessageSchema } from '@cc-desk-tunnel/protocol';
import type { ServerMessage } from '@cc-desk-tunnel/protocol';
import { take } from './fixtures/wait.ts';
import {
  API_KEY_VARIABLE,
  checkApiKey,
  credentialLaunch,
  credentialState,
  readCredentials,
  removeApiKey,
  saveApiKey,
  useCredential,
  withSettings,
} from '../src/credentials.ts';
import { cliSettings } from '../src/claude.ts';
import { terminalSettings } from '../src/terminal-transcript.ts';
import { createProxyServer } from '../src/server.ts';

const KEY = `sk-ant-api03-${'x'.repeat(40)}Wxyz`;
const code = (run: () => void) => {
  try {
    run();
  } catch (error) {
    return (error as { code?: string }).code;
  }
  return undefined;
};

test('an API key is kept beside the subscription and switched to and from without signing out', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'credentials-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  assert.deepEqual(readCredentials(directory), { use: 'subscription' });
  assert.equal(
    code(() => useCredential(directory, 'api-key')),
    'api_key_missing',
  );

  saveApiKey(directory, KEY);
  assert.deepEqual(readCredentials(directory), { use: 'api-key', apiKey: KEY });
  // Told by its last characters only.
  assert.deepEqual(credentialState(directory), { use: 'api-key', apiKey: { hint: 'Wxyz' } });
  if (process.platform !== 'win32')
    assert.equal(statSync(join(directory, 'credentials.json')).mode & 0o777, 0o600);

  useCredential(directory, 'subscription');
  assert.deepEqual(credentialState(directory), { use: 'subscription', apiKey: { hint: 'Wxyz' } });
  assert.equal(credentialLaunch(directory), undefined);
  useCredential(directory, 'api-key');
  assert.equal(readCredentials(directory).use, 'api-key');

  removeApiKey(directory);
  assert.deepEqual(credentialState(directory), { use: 'subscription' });
  assert.equal(existsSync(join(directory, 'credentials.json')), false);

  // A file not of this program's making is the subscription, as no file is.
  writeFileSync(join(directory, 'credentials.json'), '{"use":"api-key"}');
  assert.deepEqual(readCredentials(directory), { use: 'subscription', apiKey: undefined });
});

test('what is pasted for an API key is checked, and the likely mistakes told', () => {
  assert.equal(
    code(() => checkApiKey(KEY)),
    undefined,
  );
  assert.equal(
    code(() => checkApiKey('sk-ant-oat01-abc')),
    'api_key_invalid',
  );
  assert.equal(
    code(() => checkApiKey('sk-ant-admin01-abc')),
    'api_key_invalid',
  );
  assert.equal(
    code(() => checkApiKey('sk-proj-abc')),
    'api_key_invalid',
  );
  assert.equal(
    code(() => checkApiKey('sk-ant-api03-has space')),
    'api_key_invalid',
  );
  const said = (key: string) => {
    try {
      checkApiKey(key);
    } catch (error) {
      return (error as { phrase?: { key: string } }).phrase?.key;
    }
  };
  assert.equal(said('sk-ant-oat01-abc'), 'service:account.apiKeyIsToken');
  assert.equal(said('sk-ant-admin01-abc'), 'service:account.apiKeyIsAdmin');
  assert.equal(said('code#state'), 'service:account.apiKeyInvalid');
});

test('a CLI started with the API key in use finds it through apiKeyHelper, with a setup token cleared', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'credentials-launch-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  saveApiKey(directory, KEY);
  const posix = credentialLaunch(directory, 'linux')!;
  assert.deepEqual(posix.environment, { [API_KEY_VARIABLE]: KEY });
  assert.equal(posix.settings.apiKeyHelper, `printf '%s' "$${API_KEY_VARIABLE}"`);
  assert.deepEqual(posix.settings.env, { CLAUDE_CODE_OAUTH_TOKEN: '' });
  // The key itself is never in the settings, which go to the CLI on its command line.
  assert.equal(JSON.stringify(posix.settings).includes(KEY), false);
  assert.equal(
    credentialLaunch(directory, 'win32')!.settings.apiKeyHelper,
    `echo %${API_KEY_VARIABLE}%`,
  );

  // Over the provider's settings, their env merged.
  const provider = join(directory, 'provider.json');
  writeFileSync(
    provider,
    JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://gateway.example' } }),
  );
  assert.deepEqual(cliSettings(provider, undefined, undefined, undefined, posix.settings), {
    env: { ANTHROPIC_BASE_URL: 'https://gateway.example', CLAUDE_CODE_OAUTH_TOKEN: '' },
    apiKeyHelper: posix.settings.apiKeyHelper,
  });
  assert.deepEqual(
    cliSettings(undefined, undefined, undefined, undefined, posix.settings),
    posix.settings,
  );
  assert.deepEqual(withSettings({ a: 1 }, undefined), { a: 1 });

  // A terminal's settings carry them too, beside its idle compaction variable.
  const written = join(directory, 'terminal.json');
  terminalSettings(
    written,
    join(directory, 'terminal.hooks'),
    provider,
    undefined,
    join(directory, 'user-settings.json'),
    { enabled: true, afterMinutes: 50, minTokens: 150_000 },
    undefined,
    undefined,
    undefined,
    undefined,
    posix.settings,
  );
  const terminal = JSON.parse(readFileSync(written, 'utf8'));
  assert.equal(terminal.apiKeyHelper, posix.settings.apiKeyHelper);
  assert.equal(terminal.env.CLAUDE_CODE_OAUTH_TOKEN, '');
  assert.equal(terminal.env.ANTHROPIC_BASE_URL, 'https://gateway.example');
  assert.equal(terminal.env.CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS, '150000');
});

test(
  'the account commands save, switch and remove an API key, which a restarted service keeps',
  { skip: process.platform !== 'linux' && 'The native adapter is Linux only' },
  async (t) => {
    const dir = mkdtempSync(join(tmpdir(), 'credentials-server-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    // Only `auth status` is asked of the CLI here: a subscription that is signed out.
    const cli = join(dir, 'claude');
    writeFileSync(cli, '#!/bin/sh\necho \'{"loggedIn":false,"authMethod":"none"}\'\nexit 1\n');
    chmodSync(cli, 0o755);
    const token = 'test-only-credentials-token';
    const start = async () => {
      const server = createProxyServer({
        token,
        dataDir: join(dir, 'data'),
        reverseProxy: true,
        tunnel: { probe: async () => {} },
        claude: { executable: cli },
        graceMs: 0,
      });
      const url = (await server.listen(0)).replace('http', 'ws') + '/ws';
      const socket = new WebSocket(url);
      const messages: ServerMessage[] = [];
      socket.on('message', (raw) =>
        messages.push(serverMessageSchema.parse(JSON.parse(raw.toString()))),
      );
      await once(socket, 'open');
      socket.send(
        JSON.stringify({
          type: 'auth',
          token,
          protocolVersion: PROTOCOL_VERSION,
          deviceName: 'pc',
        }),
      );
      await take(messages, (message) => message.type === 'ready', 'ready');
      let count = 0;
      const ask = async (command: object) => {
        const requestId = `00000000-0000-4000-8000-${String(++count).padStart(12, '0')}`;
        socket.send(JSON.stringify({ ...command, requestId }));
        const answer = await take(
          messages,
          (message) => message.type === 'response' && message.requestId === requestId,
          requestId,
        );
        assert.equal(answer.type, 'response');
        const state = [...messages].reverse().find((message) => message.type === 'account.state');
        messages.length = 0;
        return { answer, state };
      };
      return { server, socket, ask };
    };

    let service = await start();
    const refused = await service.ask({ type: 'account.apiKey', key: 'sk-ant-oat01-pasted' });
    assert.equal(refused.answer.type === 'response' && refused.answer.code, 'api_key_invalid');
    const missing = await service.ask({ type: 'account.use', use: 'api-key' });
    assert.equal(missing.answer.type === 'response' && missing.answer.code, 'api_key_missing');

    const saved = await service.ask({ type: 'account.apiKey', key: KEY });
    assert.ok(saved.state?.type === 'account.state');
    assert.equal(saved.state.loggedIn, false);
    assert.equal(saved.state.use, 'api-key');
    assert.deepEqual(saved.state.apiKey, { hint: 'Wxyz' });
    assert.equal(JSON.stringify(saved).includes(KEY), false);
    assert.equal(statSync(join(dir, 'data', 'credentials.json')).mode & 0o777, 0o600);

    service.socket.close();
    await service.server.close();
    service = await start();
    const restored = await service.ask({ type: 'account.status' });
    assert.ok(restored.state?.type === 'account.state');
    assert.equal(restored.state.use, 'api-key');

    const back = await service.ask({ type: 'account.use', use: 'subscription' });
    assert.ok(back.state?.type === 'account.state');
    assert.equal(back.state.use, 'subscription');
    assert.deepEqual(back.state.apiKey, { hint: 'Wxyz' });

    await service.ask({ type: 'account.use', use: 'api-key' });
    const removed = await service.ask({ type: 'account.apiKey.remove' });
    assert.ok(removed.state?.type === 'account.state');
    assert.equal(removed.state.use, 'subscription');
    assert.equal(removed.state.apiKey, undefined);
    service.socket.close();
    await service.server.close();
  },
);
