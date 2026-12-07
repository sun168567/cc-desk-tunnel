import { spawn, execFile } from 'node:child_process';
import { access, mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { connect, createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import {
  componentFailure,
  lastLine,
  missingComponent,
  unsupportedShell,
} from './connect-errors.mjs';
import { findGitBash } from './git-bash.mjs';
import { failure, failureOf, phrase } from './failure.cjs';

const pwsh = phrase('desktop:component.pwsh');

function execute(file, args, timeout) {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      { windowsHide: true, encoding: 'utf8', timeout },
      (error, stdout, stderr) => {
        if (!error) return resolve(stdout);
        // What the script reported, such as ssh-keygen failing or a folder that may not be written, says why.
        const said = lastLine(stderr);
        reject(
          error.code === 'ENOENT'
            ? failureOf(missingComponent(pwsh))
            : error.killed
              ? failure('desktop:component.prepareSlow', { seconds: timeout / 1000 })
              : said
                ? failure('desktop:component.prepareSaid', { said })
                : failure('desktop:component.prepareFailed'),
        );
      },
    );
  });
}
async function waitForHost(child) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((resolve) => child.once('close', resolve));
  const timer = setTimeout(() => {
    execFile(
      'taskkill.exe',
      ['/PID', String(child.pid), '/T', '/F'],
      { windowsHide: true },
      () => {},
    );
  }, 10000);
  try {
    await exited;
  } finally {
    clearTimeout(timer);
  }
}
async function availablePort() {
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}
function probe(port) {
  return new Promise((resolve) => {
    const socket = connect(port, '127.0.0.1');
    socket.setTimeout(300);
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('error', () => {
      socket.destroy();
      resolve(false);
    });
    socket.once('timeout', () => {
      socket.destroy();
      resolve(false);
    });
  });
}
// The files of each key, as `startPosixSsh` names the keys.
const KEY_FILES = {
  hostPrivate: 'host',
  hostPublic: 'host.pub',
  loginPrivate: 'identity',
  loginPublic: 'identity.pub',
};
// Removes, once for each run of the program, the folders of SSH services that are gone: a client ended by force
// leaves its folder behind, keys included. A folder named in the command line of a running process, as the SSH
// service and the host that starts it name theirs, is left alone, whichever program started it, and so is one
// changed in the last ten minutes, which may be getting ready. It runs on its own and nothing waits for it.
let swept = false;
function sweep(powershell) {
  if (swept) return;
  swept = true;
  const folder = tmpdir().replaceAll("'", "''");
  const script = [
    `$live = @(Get-CimInstance Win32_Process | ForEach-Object { $_.CommandLine }) -join [char]10`,
    `Get-ChildItem -LiteralPath '${folder}' -Directory -Filter 'cc-desk-tunnel-ssh-*' |`,
    `  Where-Object { $_.LastWriteTime -lt (Get-Date).AddMinutes(-10) -and -not $live.Contains($_.Name) } |`,
    `  ForEach-Object { Remove-Item -LiteralPath $_.FullName -Recurse -Force -ErrorAction SilentlyContinue }`,
  ].join('\n');
  execFile(
    powershell,
    [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-EncodedCommand',
      Buffer.from(script, 'utf16le').toString('base64'),
    ],
    { windowsHide: true, timeout: 60000 },
    () => {},
  );
}
// Starts the SSH service of this connection: the bundled OpenSSH on a loopback port, with the host key and login
// key `keys` names, or new ones; it returns the keys it used, which the program keeps for its next connection to
// the same service (see proxy-bridge.mjs). `readyMs` is how long it may take to start listening. Scripts run in
// the bundled PowerShell, and in Git Bash too where Git for Windows is installed: looked for each time, so one
// installed since is there from the next connection. `binaries.gitBash` names it instead, or none with null.
export async function startWindowsSsh(
  connectionId,
  binaries,
  signal,
  onFailure,
  readyMs = 10000,
  keys = undefined,
) {
  if (process.platform !== 'win32') throw new Error('Windows OpenSSH requires Windows.');
  const directory = await mkdtemp(join(tmpdir(), 'cc-desk-tunnel-ssh-'));
  const powershell = binaries.powershell ?? 'pwsh.exe';
  sweep(powershell);
  const bash = binaries.gitBash === undefined ? await findGitBash() : binaries.gitBash;
  const scriptPath = (name) =>
    binaries.scriptDirectory
      ? join(binaries.scriptDirectory, name)
      : fileURLToPath(new URL(name, import.meta.url));
  const children = [];
  let closed = false;
  let closePromise;
  async function close() {
    if (closePromise) return closePromise;
    closed = true;
    closePromise = (async () => {
      if (children.length) await writeFile(join(directory, 'stop'), '').catch(() => {});
      await Promise.all(children.map(waitForHost));
      await rm(directory, { recursive: true, force: true });
    })();
    return closePromise;
  }
  const check = () => {
    if (signal.aborted || closed) throw new Error('Tunnel cancelled');
  };
  function launch(file, args) {
    check();
    // The host and its components print why they stop; the end of that is kept to explain a failure.
    // What the host is given here reaches every command of the SSH service it starts: the service has Claude run
    // Git Bash by this variable, as PowerShell by the one the host sets. One inherited from elsewhere is not kept.
    const child = spawn(file, args, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, ...binaries.environment, CC_DESK_TUNNEL_BASH: bash ?? undefined },
    });
    const started = Date.now();
    let output = '';
    for (const stream of [child.stdout, child.stderr])
      stream.on('data', (chunk) => {
        output = (output + chunk.toString('utf8')).slice(-8192);
      });
    children.push(child);
    child.once('error', () => {
      if (!closed) onFailure(missingComponent(pwsh));
    });
    child.once('close', () => {
      if (!closed) onFailure(componentFailure(output, Date.now() - started < 30000));
    });
    return child;
  }
  try {
    check();
    await access(join(binaries.openssh, 'ccdt-sshd.exe')).catch(() => {
      throw failureOf(missingComponent('ccdt-sshd.exe'));
    });
    const port = await availablePort();
    if (keys)
      await Promise.all(
        Object.entries(KEY_FILES).map(([key, file]) => writeFile(join(directory, file), keys[key])),
      );
    const metadata = JSON.parse(
      await execute(
        powershell,
        [
          '-NoLogo',
          '-NoProfile',
          '-NonInteractive',
          '-File',
          scriptPath('prepare-ssh.ps1'),
          '-Runtime',
          directory,
          '-OpenSshDirectory',
          binaries.openssh,
          '-Port',
          String(port),
        ],
        Math.max(30000, readyMs),
      ),
    );
    if (metadata.unsupportedShell) throw failureOf(unsupportedShell(metadata.unsupportedShell));
    const used = Object.fromEntries(
      await Promise.all(
        Object.entries(KEY_FILES).map(async ([key, file]) => [
          key,
          await readFile(join(directory, file), 'utf8'),
        ]),
      ),
    );
    check();
    launch(powershell, [
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-File',
      scriptPath('component-host.ps1'),
      '-Runtime',
      directory,
      '-OpenSshDirectory',
      binaries.openssh,
      '-OwnerProcessId',
      String(process.pid),
    ]);
    let ready = false;
    for (const started = Date.now(); Date.now() - started < readyMs;) {
      check();
      if (await probe(port)) {
        ready = true;
        break;
      }
      await delay(100);
    }
    if (!ready) throw failure('desktop:component.notListening', { seconds: readyMs / 1000 });
    return {
      port,
      credentials: {
        type: 'tunnel.credentials',
        connectionId,
        username: metadata.username,
        privateKey: metadata.privateKey,
        hostPublicKey: metadata.hostPublicKey,
        shells: bash ? ['pwsh', 'bash'] : ['pwsh'],
      },
      keys: used,
      async close() {
        await close();
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}
