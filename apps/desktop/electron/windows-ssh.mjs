import { spawn, execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { access, mkdtemp, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { homedir, tmpdir } from 'node:os';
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
// Whether Microsoft eXecution Containers run here, which they do from some release of Windows 11 on: wxc-exec.exe
// runs cmd.exe once in one. What failed is tried again with the next connection.
const sandboxes = new Map();
export function sandboxAvailable(wxc) {
  if (!wxc || process.platform !== 'win32') return Promise.resolve(false);
  if (!sandboxes.has(wxc)) {
    const cmd = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'cmd.exe');
    const policy = {
      version: '1.0.0',
      containment: 'processcontainer',
      process: { commandLine: `"${cmd}" /d /c exit 0` },
      network: { egress: { default: 'allow' } },
      ui: { disable: false, clipboard: 'none', injection: false },
    };
    const config = Buffer.from(JSON.stringify(policy)).toString('base64');
    const probe = new Promise((resolve) =>
      execFile(wxc, ['--config-base64', config], { windowsHide: true, timeout: 20000 }, (error) =>
        resolve(!error),
      ),
    );
    sandboxes.set(wxc, probe);
    void probe.then((ok) => ok || sandboxes.delete(wxc));
  }
  return sandboxes.get(wxc);
}
// What a sandboxed command may change besides the project, read and not reach (sandbox-run.mjs). Besides the
// temporary folder, the caches of the package managers a build fills, those that are there: a folder made here
// would be one the user did not ask for.
function sandboxFile(directory, drives, binaries) {
  const home = homedir();
  const local = process.env.LOCALAPPDATA ?? join(home, 'AppData', 'Local');
  const roaming = process.env.APPDATA ?? join(home, 'AppData', 'Roaming');
  const caches = [
    ['npm-cache'],
    ['pnpm'],
    ['pnpm-cache'],
    ['Yarn'],
    ['pip', 'Cache'],
    ['uv', 'cache'],
    ['go-build'],
  ].map((parts) => join(local, ...parts));
  const own = [
    ['.cache'],
    ['.nuget', 'packages'],
    ['.cargo', 'registry'],
    ['go', 'pkg', 'mod'],
    ['.m2', 'repository'],
    ['.gradle', 'caches'],
  ].map((parts) => join(home, ...parts));
  // The connection's keys, the user's SSH keys, and what the clients sign in to the service with.
  const desktop = join(roaming, 'CC Desk Tunnel');
  const denied = [
    directory,
    join(home, '.ssh'),
    desktop,
    process.env.CCDT_CONFIG_DIR ?? join(roaming, 'ccdt'),
    ...(binaries.denied ?? []),
  ];
  return {
    wxc: binaries.wxc,
    readable: drives,
    writable: [tmpdir(), ...caches, ...own].filter((path) => existsSync(path)),
    denied: [...new Set(denied)].filter((path) => existsSync(path)),
    settings: binaries.settings ?? join(desktop, 'settings.json'),
  };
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
// Starts the SSH service of this connection: the bundled OpenSSH on a loopback port, with a host key and a
// login key made for this connection alone. `readyMs` is how long it may take to start listening. Scripts run in
// the bundled PowerShell, and in Git Bash too where Git for Windows is installed: looked for each time, so one
// installed since is there from the next connection. `binaries.gitBash` names it instead, or none with null.
// Where `binaries.wxc` runs (`sandboxAvailable`), every command goes through sandbox-run.mjs, started with
// `binaries.node`; the mode the user chose is read from `binaries.settings`, the computer's settings of the desktop
// client by default, and `binaries.denied` are further folders the commands may not reach.
export async function startWindowsSsh(connectionId, binaries, signal, onFailure, readyMs = 10000) {
  if (process.platform !== 'win32') throw new Error('Windows OpenSSH requires Windows.');
  const sandboxed = sandboxAvailable(binaries.wxc);
  const directory = await mkdtemp(join(tmpdir(), 'cc-desk-tunnel-ssh-'));
  const powershell = binaries.powershell ?? 'pwsh.exe';
  const bash = binaries.gitBash === undefined ? await findGitBash() : binaries.gitBash;
  const sandbox = (await sandboxed) && join(directory, 'sandbox.json');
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
      env: {
        ...process.env,
        ...binaries.environment,
        CC_DESK_TUNNEL_BASH: bash ?? undefined,
        ...(sandbox && {
          // Node as ccdt runs: the desktop client's own program would start as an application.
          CC_DESK_TUNNEL_NODE:
            binaries.node ?? (process.versions.electron ? 'node.exe' : process.execPath),
          CC_DESK_TUNNEL_SANDBOX: scriptPath('sandbox-run.mjs'),
          CC_DESK_TUNNEL_SANDBOX_SETTINGS: sandbox,
        }),
      },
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
    await access(join(binaries.openssh, 'sshd.exe')).catch(() => {
      throw failureOf(missingComponent('sshd.exe'));
    });
    const port = await availablePort();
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
          ...(sandbox ? ['-Sandbox'] : []),
        ],
        Math.max(30000, readyMs),
      ),
    );
    if (metadata.unsupportedShell) throw failureOf(unsupportedShell(metadata.unsupportedShell));
    if (sandbox)
      await writeFile(
        sandbox,
        JSON.stringify(sandboxFile(directory, metadata.drives ?? [], binaries), null, 2),
      );
    binaries.log?.(
      sandbox
        ? 'Commands run in a sandbox where the user has not chosen full access.'
        : 'This computer has no sandbox for commands.',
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
      sandboxed: !!sandbox,
      async close() {
        await close();
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}
