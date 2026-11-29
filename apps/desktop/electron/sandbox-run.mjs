import { spawn } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, parse, resolve } from 'node:path';

// What the SSH service of a Windows device runs for every command where the computer has Microsoft eXecution
// Containers: its forced command (prepare-ssh.ps1) starts this with Node and the sandbox file of the connection
// (windows-ssh.mjs). The command the service sent, in SSH_ORIGINAL_COMMAND, runs in cmd.exe as it would without
// this, inside a sandbox (wxc-exec.exe, an AppContainer) that may read the computer's drives and change only the
// session's project, the temporary folder and the caches of package managers. The service names the project in
// CC_DESK_TUNNEL_PROJECT; CC_DESK_TUNNEL_SCOPE=full asks for the command to run outside the sandbox, which the hosts
// ending in -full do (apps/server/src/tunnel.ts), and Git Bash, which cannot start in an AppContainer, always runs
// outside. Whether to ask is for the service's auto mode or the user to judge: the sandbox keeps a command to what
// it was given, not to what it may be given.
//
// The sandbox file:
//   wxc        the path of wxc-exec.exe
//   readable   the folders a sandboxed command may read: the computer's drives
//   writable   the folders it may change besides the project: the temporary folder and the caches
//   denied     the folders it may not reach at all: SSH keys, the clients' data, this connection's keys
//   settings   the computer's settings, where the client keeps the mode the user chose on this computer:
//              `sandbox` is 'project' (the default), 'readonly' (nothing may change but temporary files) or 'full'
//              (no sandbox). Read for every command, so that a change applies to the next one.
const sandbox = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const read = (file) => {
  try {
    return JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) ?? {};
  } catch {
    return {};
  }
};
const mode = read(sandbox.settings).sandbox ?? 'project';
const command = process.env.SSH_ORIGINAL_COMMAND ?? '';
const cmd = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'cmd.exe');
// As OpenSSH runs a command itself: cmd.exe reads the line whole between the quotes.
const line = command ? `"${cmd}" /d /s /c "${command}"` : `"${cmd}" /d`;

// A project is a folder of its own: not a drive or the home folder, which would open everything under them.
function project(path) {
  if (!path || !isAbsolute(path)) return undefined;
  const full = resolve(path);
  const key = (value) =>
    resolve(value)
      .replace(/[\\/]+$/, '')
      .toLowerCase();
  if (key(full) === key(parse(full).root) || key(full) === key(homedir())) return undefined;
  try {
    return statSync(full).isDirectory() ? full : undefined;
  } catch {
    return undefined;
  }
}

const outside =
  mode === 'full' ||
  process.env.CC_DESK_TUNNEL_SCOPE === 'full' ||
  command.includes('CC_DESK_TUNNEL_BASH');
const own = mode === 'readonly' ? undefined : project(process.env.CC_DESK_TUNNEL_PROJECT);
const policy = {
  version: '1.0.0',
  containment: 'processcontainer',
  // The environment the command would have outside, which a container would otherwise replace with its own.
  process: {
    commandLine: line,
    cwd: process.cwd(),
    env: Object.entries(process.env).map(([name, value]) => `${name}=${value}`),
  },
  filesystem: {
    readwritePaths: [...(own ? [own] : []), ...sandbox.writable],
    // What runs by itself inside a project: its git hooks and the settings that may name programs. Those of a
    // repository that is yet to be made are made by the command.
    readonlyPaths: [
      ...sandbox.readable,
      ...(own ? [join(own, '.git', 'hooks'), join(own, '.git', 'config')] : []).filter((path) =>
        existsSync(path),
      ),
    ],
    deniedPaths: sandbox.denied,
  },
  network: { egress: { default: 'allow' } },
  // Programs fail to start in a container without a desktop of their own; nothing reaches the user's.
  ui: { disable: false, clipboard: 'none', injection: false },
};
const [file, args] = outside
  ? [cmd, command ? ['/d', '/s', '/c', `"${command}"`] : ['/d']]
  : [sandbox.wxc, ['--config-base64', Buffer.from(JSON.stringify(policy)).toString('base64')]];
// cmd.exe takes its line as written; wxc-exec, which may be in a folder with spaces, is quoted as any program is.
const child = spawn(file, args, {
  stdio: 'inherit',
  windowsHide: true,
  windowsVerbatimArguments: outside,
});
child.on('error', (error) => {
  process.stderr.write(`${error.message}\n`);
  process.exit(127);
});
child.on('exit', (code, signal) => process.exit(code ?? (signal ? 1 : 0)));
