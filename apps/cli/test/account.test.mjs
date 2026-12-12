import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import { accountCommand } from '../src/account.mjs';
import { t } from '../src/i18n.mjs';

const KEY = `sk-ant-api03-${'k'.repeat(30)}Wxyz`;
// A service that keeps the account as the real one does, and what it was asked.
function service(account) {
  const asked = [];
  return {
    asked,
    account,
    async request(command) {
      asked.push(command);
      if (command.type === 'account.apiKey') {
        if (!command.key.startsWith('sk-ant-api'))
          throw Object.assign(new Error('invalid'), { code: 'api_key_invalid' });
        this.account = { ...this.account, use: 'api-key', apiKey: { hint: command.key.slice(-4) } };
      }
      if (command.type === 'account.use') this.account = { ...this.account, use: command.use };
      if (command.type === 'account.apiKey.remove') {
        const { apiKey: _apiKey, ...rest } = this.account;
        this.account = { ...rest, use: 'subscription' };
      }
      return { type: 'response', ok: true };
    },
  };
}
const noTerminal = Object.assign(new PassThrough(), { isTTY: false });
function terminal(keys) {
  const input = new PassThrough();
  input.isTTY = true;
  input.setRawMode = () => {};
  setTimeout(() => input.write(keys), 20);
  return input;
}
async function run(fake, args, { input = noTerminal, json = false, secret = '' } = {}) {
  const said = [];
  let printed = '';
  const code = await accountCommand(fake, args, {
    say: (text) => said.push(text),
    out: (text) => (printed += text),
    json,
    input,
    output: new PassThrough(),
    readSecret: async () => secret,
  });
  return { code, said: said.join('\n'), printed };
}

test('ccdt account shows both credentials and which is used, the key by its last characters', async () => {
  const fake = service({
    loggedIn: true,
    authMethod: 'claude.ai',
    email: 'me@example.invalid',
    subscriptionType: 'max',
    login: null,
    use: 'api-key',
    apiKey: { hint: 'Wxyz' },
  });
  const shown = await run(fake, []);
  assert.equal(shown.code, 0);
  assert.match(shown.said, new RegExp(t('cli:account.apiKeyBilled').replace(/[()（）]/g, '.')));
  assert.match(shown.said, /me@example\.invalid · max/);
  assert.match(shown.said, /sk-ant-…Wxyz/);
  const json = await run(fake, [], { json: true });
  assert.deepEqual(JSON.parse(json.printed), {
    use: 'api-key',
    subscription: {
      signed_in: true,
      method: 'claude.ai',
      email: 'me@example.invalid',
      plan: 'max',
    },
    api_key: { hint: 'Wxyz' },
  });
});

test('ccdt account saves a key read without echo, switches, and removes it', async () => {
  const fake = service({ loggedIn: false, authMethod: 'none', login: null });
  const saved = await run(fake, ['api-key'], { secret: `${KEY}\n` });
  assert.equal(saved.code, 0);
  assert.deepEqual(fake.asked.at(-1), { type: 'account.apiKey', key: KEY });
  assert.equal(saved.said.includes(KEY), false);
  assert.match(saved.said, /sk-ant-…Wxyz/);

  assert.equal((await run(fake, ['use', 'subscription'])).code, 0);
  assert.deepEqual(fake.asked.at(-1), { type: 'account.use', use: 'subscription' });
  assert.equal((await run(fake, ['use', 'other'])).code, 2);

  // Without a terminal a script removes it without being asked.
  assert.equal((await run(fake, ['api-key', 'remove'])).code, 0);
  assert.deepEqual(fake.asked.at(-1), { type: 'account.apiKey.remove' });
  assert.equal(fake.account.apiKey, undefined);
});

test('in a terminal, ccdt account offers what can be done, and asks before removing', async () => {
  const fake = service({
    loggedIn: true,
    authMethod: 'oauth_token',
    login: null,
    use: 'subscription',
    apiKey: { hint: 'Wxyz' },
  });
  // The first choice switches to the API key.
  await run(fake, [], { input: terminal('\r') });
  assert.deepEqual(fake.asked.at(-1), { type: 'account.use', use: 'api-key' });
  // Removing is asked about; Esc keeps it.
  const kept = await run(fake, ['api-key', 'remove'], { input: terminal('\x1b') });
  assert.equal(kept.code, 1);
  assert.notDeepEqual(fake.asked.at(-1), { type: 'account.apiKey.remove' });
});
