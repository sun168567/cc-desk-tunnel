import { execFile, execFileSync } from 'node:child_process';

const SERVICE = 'CC Desk Tunnel CLI';
// A store that waits on something, such as a dialog to unlock it, is given up after a while.
const run = (file, args, input) =>
  execFileSync(file, args, {
    input,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 15000,
    stdio: ['pipe', 'pipe', 'ignore'],
  });
// The same, leaving ccdt free meanwhile: the connection to the service is made while the token is read.
const runLater = (file, args, input) =>
  new Promise((resolve, reject) => {
    const child = execFile(
      file,
      args,
      { encoding: 'utf8', windowsHide: true, timeout: 15000 },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    );
    // A program that reads none of its input may be gone before it is written: what it says is what counts.
    child.stdin?.on('error', () => {});
    child.stdin?.end(input ?? '');
  });
const has = (file) => {
  try {
    run(process.platform === 'win32' ? 'where.exe' : 'which', [file]);
    return true;
  } catch {
    return false;
  }
};
// DPAPI is reached through Windows PowerShell, which takes about half a second to start.
const dpapiCall = (method, value) => ({
  file: 'powershell.exe',
  args: [
    '-NoLogo',
    '-NoProfile',
    '-NonInteractive',
    '-Command',
    `Add-Type -AssemblyName System.Security; $v = [Convert]::FromBase64String([Console]::In.ReadToEnd().Trim()); [Convert]::ToBase64String([Security.Cryptography.ProtectedData]::${method}($v, $null, 'CurrentUser'))`,
  ],
  input: value,
});
const dpapi = (method, value) => {
  const { file, args, input } = dpapiCall(method, value);
  return run(file, args, input).trim();
};

// The service token, kept the way the system keeps secrets for the current account: DPAPI on Windows, the login
// keychain on macOS, the Secret Service (GNOME Keyring, KWallet) on Linux. A store that is there may not work: the
// Secret Service needs a desktop session, which a server reached over SSH does not have, and the keychain may be
// locked to a login over SSH. Then, as where there is no store, the token is kept in the settings file, which only
// this account can read; `CCDT_TOKEN` avoids keeping it at all.
export function protect(server, token, platform = process.platform) {
  try {
    const kept = store(server, token, platform);
    if (kept && reveal(server, kept) === token) return kept;
  } catch {}
  return { store: 'file', data: token };
}

function store(server, token, platform) {
  if (platform === 'win32')
    return { store: 'dpapi', data: dpapi('Protect', Buffer.from(token).toString('base64')) };
  if (platform === 'darwin') {
    run('security', ['add-generic-password', '-U', '-s', SERVICE, '-a', server, '-w', token]);
    return { store: 'keychain' };
  }
  if (!has('secret-tool')) return undefined;
  run('secret-tool', ['store', `--label=${SERVICE}`, 'service', SERVICE, 'server', server], token);
  return { store: 'secret-service' };
}

// What reads a kept token back: the program to run, and how to take the token from what it says.
function revealing(server, kept) {
  if (kept.store === 'dpapi')
    return {
      ...dpapiCall('Unprotect', kept.data),
      read: (out) => Buffer.from(out.trim(), 'base64').toString('utf8'),
    };
  const read = (out) => out.trim();
  if (kept.store === 'keychain')
    return {
      file: 'security',
      args: ['find-generic-password', '-s', SERVICE, '-a', server, '-w'],
      read,
    };
  if (kept.store === 'secret-service')
    return { file: 'secret-tool', args: ['lookup', 'service', SERVICE, 'server', server], read };
  return undefined;
}

export function reveal(server, kept) {
  if (!kept) return undefined;
  if (kept.store === 'file') return kept.data;
  try {
    const call = revealing(server, kept);
    return call && call.read(run(call.file, call.args, call.input));
  } catch {}
  return undefined;
}

// `reveal`, without holding ccdt up while the system's store answers.
export async function revealLater(server, kept) {
  if (!kept) return undefined;
  if (kept.store === 'file') return kept.data;
  try {
    const call = revealing(server, kept);
    return call && call.read(await runLater(call.file, call.args, call.input));
  } catch {}
  return undefined;
}

export function discard(server, kept) {
  try {
    if (kept?.store === 'keychain')
      run('security', ['delete-generic-password', '-s', SERVICE, '-a', server]);
    if (kept?.store === 'secret-service')
      run('secret-tool', ['clear', 'service', SERVICE, 'server', server]);
  } catch {}
}
