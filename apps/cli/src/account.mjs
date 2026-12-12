import { t } from './i18n.mjs';
import { pick } from './picker.mjs';

// `ccdt account`: the credentials the service starts Claude Code with, as the desktop client's account page has
// them: the subscription sign-in, an API key kept on the service, and which of the two is used. The subscription is
// signed in to in the desktop client, or with `/login` in a terminal of ccdt; the API key is added, replaced, removed
// and switched to here as well. A switch applies to runs and terminals started afterwards.
export async function accountCommand(
  service,
  [action, ...args],
  { say, out, json = false, input = process.stdin, output = process.stderr, readSecret },
) {
  const read = async (command) => {
    await service.request(command);
    return service.account;
  };
  let account = await read({ type: 'account.status' });
  if (!action) {
    if (json) {
      out(`${JSON.stringify(described(account))}\n`);
      return 0;
    }
    say(shown(account));
    if (!input.isTTY) return 0;
    // Offered as in the desktop client: switching once there is a key to switch to, adding or replacing one, and
    // removing it.
    const choices = [
      ...(account.apiKey
        ? [
            account.use === 'api-key'
              ? ['use-subscription', t('cli:account.useSubscription')]
              : ['use-api-key', t('cli:account.useApiKey')],
          ]
        : []),
      ['api-key', account.apiKey ? t('cli:account.replaceKey') : t('cli:account.addKey')],
      ...(account.apiKey ? [['remove', t('cli:account.removeKey')]] : []),
    ];
    const chosen = await pick(
      t('cli:account.pick'),
      choices.map(([, label]) => label),
      input,
      output,
      { clear: true },
    );
    if (chosen === undefined) return 0;
    action = choices[chosen][0];
    if (action === 'use-subscription') [action, args] = ['use', ['subscription']];
    if (action === 'use-api-key') [action, args] = ['use', ['api-key']];
    if (action === 'remove') [action, args] = ['api-key', ['remove']];
  }
  if (action === 'use') {
    const [use] = args;
    if (use !== 'subscription' && use !== 'api-key') {
      say(t('cli:account.usage'));
      return 2;
    }
    account = await read({ type: 'account.use', use });
    say(shown(account));
    say(t('cli:account.switched'));
    return 0;
  }
  if (action === 'api-key' && args[0] === 'remove') {
    if (!account.apiKey) return (say(t('cli:account.noKey')), 0);
    if (input.isTTY) {
      const question =
        account.use === 'api-key' ? t('cli:account.removeUsed') : t('cli:account.removeKept');
      const answer = await pick(
        question,
        [t('cli:account.removeKey'), t('cli:account.cancel')],
        input,
        output,
      );
      if (answer !== 0) return (say(t('cli:cancelled')), 1);
    }
    account = await read({ type: 'account.apiKey.remove' });
    say(shown(account));
    return 0;
  }
  if (action === 'api-key' && !args.length) {
    // Typed without being shown, or read from standard input for a script.
    const key = (await readSecret(t('cli:account.keyPrompt'))).trim();
    if (!key) return (say(t('cli:cancelled')), 1);
    account = await read({ type: 'account.apiKey', key });
    say(shown(account));
    say(t('cli:account.switched'));
    return 0;
  }
  say(t('cli:account.usage'));
  return 2;
}

// What the service said of the account, for a script: the API key by its last characters only, as it is told.
function described(account) {
  return {
    use: account.use ?? 'subscription',
    subscription: {
      signed_in: account.loggedIn,
      ...(account.authMethod && { method: account.authMethod }),
      ...(account.email && { email: account.email }),
      ...(account.subscriptionType && { plan: account.subscriptionType }),
    },
    api_key: account.apiKey ? { hint: account.apiKey.hint } : null,
  };
}

function shown(account) {
  const apiKey = account.use === 'api-key';
  const subscription = !account.loggedIn
    ? t('cli:account.signedOut')
    : account.authMethod === 'oauth_token'
      ? t('cli:account.setupToken')
      : [account.email, account.subscriptionType].filter(Boolean).join(' · ') ||
        t('cli:account.signedIn');
  return [
    t('cli:account.inUse', {
      what: apiKey ? t('cli:account.apiKeyBilled') : t('cli:account.subscription'),
    }),
    t('cli:account.subscriptionLine', { what: subscription }),
    t('cli:account.apiKeyLine', {
      what: account.apiKey ? `sk-ant-…${account.apiKey.hint}` : t('cli:account.none'),
    }),
  ].join('\n');
}
