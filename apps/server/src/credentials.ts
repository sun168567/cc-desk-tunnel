import { readFileSync, rmSync, writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { phrase } from '@cc-desk-tunnel/i18n';
import type { CredentialUse } from '@cc-desk-tunnel/protocol';
import { DomainError } from './errors.ts';

// The credentials the service keeps besides the subscription sign-in, which the CLI keeps itself (native-account.ts),
// and which of them the CLIs it starts use. They are kept in the data directory, which a confined CLI cannot read
// (confinement.ts), and given to a CLI only as it starts: a run or terminal already going keeps what it started with.
type Credentials = { use: CredentialUse; apiKey?: string };

const file = (directory: string) => join(directory, 'credentials.json');

export function readCredentials(directory: string): Credentials {
  try {
    const value = JSON.parse(readFileSync(file(directory), 'utf8'));
    const apiKey = typeof value?.apiKey === 'string' ? value.apiKey : undefined;
    return { use: value?.use === 'api-key' && apiKey ? 'api-key' : 'subscription', apiKey };
  } catch {
    return { use: 'subscription' };
  }
}

function writeCredentials(directory: string, credentials: Credentials) {
  if (!credentials.apiKey) {
    rmSync(file(directory), { force: true });
    return;
  }
  writeFileSync(`${file(directory)}.new`, JSON.stringify(credentials, null, 2) + '\n', {
    mode: 0o600,
  });
  renameSync(`${file(directory)}.new`, file(directory));
}

// An API key as the Claude Console gives it. The likely mistakes are told: a setup token, which goes to the
// subscription sign-in, and an Admin API key, which manages an organization and cannot call the models.
const apiKeyText = /^sk-ant-api\d{2}-[A-Za-z0-9_-]+$/;
export function checkApiKey(key: string) {
  if (apiKeyText.test(key)) return;
  if (key.startsWith('sk-ant-oat'))
    throw new DomainError('api_key_invalid', phrase('service:account.apiKeyIsToken'));
  if (key.startsWith('sk-ant-admin'))
    throw new DomainError('api_key_invalid', phrase('service:account.apiKeyIsAdmin'));
  throw new DomainError('api_key_invalid', phrase('service:account.apiKeyInvalid'));
}

export function saveApiKey(directory: string, key: string) {
  checkApiKey(key);
  writeCredentials(directory, { use: 'api-key', apiKey: key });
}
export function removeApiKey(directory: string) {
  writeCredentials(directory, { use: 'subscription' });
}
export function useCredential(directory: string, use: CredentialUse) {
  const credentials = readCredentials(directory);
  if (use === 'api-key' && !credentials.apiKey)
    throw new DomainError('api_key_missing', phrase('service:account.apiKeyMissing'));
  writeCredentials(directory, { ...credentials, use });
}

// What a client is told of the credentials: which is used, and the API key's last characters only.
export function credentialState(directory: string) {
  const { use, apiKey } = readCredentials(directory);
  return { use, ...(apiKey && { apiKey: { hint: apiKey.slice(-4) } }) };
}

// The variable a CLI the service starts finds the API key in.
export const API_KEY_VARIABLE = 'CC_DESK_TUNNEL_API_KEY';

// How a CLI started now uses the API key, when that is the credential in use: through `apiKeyHelper`, an official
// setting. The interactive CLI asks once before it uses an ANTHROPIC_API_KEY of its environment, with "No" chosen,
// and the terminals run the interactive CLI; a key from apiKeyHelper it uses without asking (CLI 2.1.321). The helper
// outranks the subscription sign-in, but a setup token beside it makes the CLI warn that both are set, so for this
// start the token is cleared. The settings go with the service's own for the CLI (`cliSettings`, `terminalSettings`).
export function credentialLaunch(directory: string, platform = process.platform) {
  const { use, apiKey } = readCredentials(directory);
  if (use !== 'api-key' || !apiKey) return undefined;
  return {
    environment: { [API_KEY_VARIABLE]: apiKey },
    settings: {
      // A POSIX shell runs the helper; on Windows the CLI runs it with cmd.
      apiKeyHelper:
        platform === 'win32' ? `echo %${API_KEY_VARIABLE}%` : `printf '%s' "$${API_KEY_VARIABLE}"`,
      env: { CLAUDE_CODE_OAUTH_TOKEN: '' },
    },
  };
}

// Settings with the service's own over them; their `env` is merged, as the CLI merges it across settings files.
export function withSettings<T extends Record<string, unknown>>(
  settings: T,
  own: Record<string, unknown> | undefined,
): T {
  if (!own) return settings;
  const env = (value: unknown) => (value && typeof value === 'object' ? (value as object) : {});
  const merged: Record<string, unknown> = { ...settings, ...own };
  if (settings.env || own.env) merged.env = { ...env(settings.env), ...env(own.env) };
  return merged as T;
}
