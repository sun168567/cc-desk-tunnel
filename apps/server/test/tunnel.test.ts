import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  DEVICE_FILES,
  Door,
  probeOutput,
  shellCommand,
  shellsOf,
  sshConfig,
  sessionSsh,
  Tunnel,
  writeDevices,
} from '../src/tunnel.ts';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { connect, createServer } from 'node:net';
import type { Socket } from 'node:net';
import { once } from 'node:events';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocket, WebSocketServer } from 'ws';
import { deviceHost } from '@cc-desk-tunnel/protocol';
import http2 from 'node:http2';
import { until } from './fixtures/wait.ts';
import { TUNNEL_TARGETS, forwardTarget } from '@cc-desk-tunnel/protocol';
import { accept, playDevice } from './fixtures/carrier.ts';
import type { TestContext } from 'node:test';
import { sshPath } from '../src/claude.ts';
import { sessionPrompt } from '../src/session-prompt.ts';
import type { Execution } from '../src/device-terms.ts';

const windows: Execution = { platform: 'win32', shells: ['pwsh'] };
const gitBash: Execution = { platform: 'win32', shells: ['pwsh', 'bash'] };

// A tunnel whose device is this test: `carrier()` opens the device's end of a carrier over a real WebSocket pair and
// hands the service's end to the tunnel, as the service does; the CONNECT streams the tunnel opens arrive there.
async function harness(t: TestContext, pairMs = 5000) {
  const directory = mkdtempSync(join(tmpdir(), 'claude-tunnel-'));
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await once(wss, 'listening');
  let unexpected = 0;
  const tunnel = new Tunnel({ pairMs }, directory, randomUUID(), () => unexpected++);
  const offer = await tunnel.start();
  t.after(async () => {
    await tunnel.close();
    for (const client of wss.clients) client.terminate();
    await new Promise((resolve) => wss.close(resolve));
    rmSync(directory, { recursive: true, force: true });
  });
  const url = `ws://127.0.0.1:${(wss.address() as { port: number }).port}`;
  return {
    tunnel,
    offer,
    unexpected: () => unexpected,
    ssh: () => connect(tunnel.port, '127.0.0.1'),
    async carrier() {
      const accepted = once(wss, 'connection') as Promise<[WebSocket]>;
      const socket = new WebSocket(url);
      const device = playDevice(socket);
      const [service] = await accepted;
      return { socket, service, attached: tunnel.attachCarrier(service), ...device };
    },
  };
}
// A connection that is reset is closed all the same; `once` would take the error before its close for a failure.
const closed = (socket: Socket) =>
  socket.destroyed
    ? Promise.resolve()
    : new Promise<void>((resolve) => socket.on('error', () => {}).once('close', () => resolve()));
function collect(socket: Socket) {
  const chunks: Buffer[] = [];
  socket.on('data', (chunk) => chunks.push(chunk));
  return () => Buffer.concat(chunks);
}

test('SSH config pins loopback target and host key, disallows interactive/agent forwarding', () => {
  const files = sshConfig('/tmp/private', 32123, 'user', 'ssh-ed25519 AAAATEST');
  assert.match(files.config, /^Host device device-pwsh$/m);
  // The name that takes a script: the same computer with the command fixed, its variable kept from `ssh`.
  assert.match(
    files.config,
    /^Host device-pwsh\n  RemoteCommand "%%CC_DESK_TUNNEL_PWSH%%" .*\n  RequestTTY no$/m,
  );
  assert.doesNotMatch(files.config, /device-script|windows|device-bash/);
  assert.match(files.config, /HostName 127\.0\.0\.1/);
  assert.match(files.config, /StrictHostKeyChecking yes/);
  assert.match(files.config, /BatchMode yes/);
  assert.match(files.config, /ForwardAgent no/);
  assert.equal(files.knownHosts, '[127.0.0.1]:32123 ssh-ed25519 AAAATEST\n');
});
test('commands share one SSH connection where the platform and the length of the path allow it', () => {
  const config = (directory: string, platform: NodeJS.Platform) =>
    sshConfig(directory, 32123, 'user', 'ssh-ed25519 AAAATEST', platform).config;
  const shared = config('/data/state/connections/0d0c6a0e-6a53-4a0c-9d3a-2f6f5f3f7b11', 'linux');
  assert.match(shared, /ControlMaster auto/);
  assert.match(shared, /ControlPath ".*0d0c6a0e-6a53-4a0c-9d3a-2f6f5f3f7b11[\\/]mux"/);
  assert.match(shared, /ControlPersist \d+/);
  assert.doesNotMatch(config('/tmp/private', 'win32'), /Control/);
  assert.doesNotMatch(config(`/srv/${'long-name/'.repeat(9)}connections/id`, 'linux'), /Control/);
});
test('context names the hosts of the device as plain SSH aliases without inventing execution tools', () => {
  const prompt = sessionPrompt(
    "D:\\中文 空格\\it's",
    '0d0c6a0e-6a53-4a0c-9d3a-2f6f5f3f7b11',
    windows,
  );
  // Scripts travel on standard input to a host of the configuration: nothing of the device's command line,
  // and no encoding, is for the model to write; nor a file of this service to give `ssh`.
  assert.match(prompt, /ssh device-pwsh <<'PS'/);
  assert.doesNotMatch(prompt, /EncodedCommand|CC_DESK_TUNNEL_PWSH|ReadToEnd|ssh -F|ssh_config/);
  assert.doesNotMatch(prompt, /device-bash|Git Bash|device-script/);
  assert.match(prompt, /The host device runs a command line as it is/);
  // The user's other computers are found by a command when they are asked about; none is named here.
  assert.match(
    prompt,
    /device always means this session's own computer\. Only when the user refers to another of their computers, run devices:/,
  );
  // The path given for scp is the project's own: an example on another drive was taken for the drive to use.
  assert.match(
    prompt,
    /scp or sftp, where a Windows path takes forward slashes and one before its drive: the project directory is "device:\/D:\/中文 空格\/it's"/,
  );
  // A network path keeps its own two.
  assert.match(
    sessionPrompt('\\\\nas\\share\\x', 'session', windows),
    /the project directory is "device:\/\/nas\/share\/x"/,
  );
  assert.match(prompt, /CC_DESK_TUNNEL_SCHEDULES/);
  // A file elsewhere is named after its host, as scp writes it, for the user's client to open it there.
  assert.match(
    prompt,
    /by its host and a colon before the path, as scp writes it \(device-<name>:<path>, server:<path>\)/,
  );
  // ccdt's device has no file of scheduled prompts, and the same words hold for it.
  assert.match(
    prompt,
    /Where that variable is empty the computer is connected by ccdt, which sends none/,
  );
  // Nothing of the device's own layout: where its programs and the client's files are is the device's to know.
  assert.doesNotMatch(prompt, /pwsh\.exe|APPDATA/);
  assert.match(prompt, /0d0c6a0e-6a53-4a0c-9d3a-2f6f5f3f7b11/);
  assert.match(prompt, /native Bash/);
  assert.match(prompt, /it''s/);
  assert.doesNotMatch(prompt, /mcp__/);
});
test('a Windows device with Git Bash has a host for it, which Claude picks by the shell a script is written for', () => {
  const files = sshConfig(
    '/tmp/private',
    32123,
    'user',
    'ssh-ed25519 AAAATEST',
    'linux',
    15,
    'win32',
    ['pwsh', 'bash'],
  );
  assert.match(files.config, /^Host device device-pwsh device-bash$/m);
  assert.match(
    files.config,
    /^Host device-bash\n  RemoteCommand chcp\.com 65001 >nul & "%%CC_DESK_TUNNEL_BASH%%" -s\n  RequestTTY no$/m,
  );
  const prompt = sessionPrompt("D:\\中文 空格\\it's", 'session', gitBash);
  assert.match(
    prompt,
    /ssh device-pwsh <<'PS' \.\.\. PS runs it in PowerShell 7, ssh device-bash <<'SH' \.\.\. SH in Git Bash/,
  );
  assert.match(prompt, /Set-Location -LiteralPath 'D:\\中文 空格\\it''s'/);
  assert.match(prompt, /cd '\/d\/中文 空格\/it'\\''s'/);
  assert.match(prompt, /a switch such as \/c is written \/\/c/);
  // What Claude writes out of habit on Linux: a missing apt fails loudly; a ps or /proc that misses a process does not.
  assert.match(
    prompt,
    /no apt, and its ps, kill and \/proc see only its own processes, so other Windows processes are found and stopped in PowerShell\./,
  );
  assert.match(prompt, /Use whichever suits the task\./);
  assert.match(
    sessionPrompt('D:\\work', 'session', { ...gitBash, shell: 'bash' }),
    /The user prefers Git Bash: use it unless a task is better done in PowerShell\./,
  );
  assert.match(
    sessionPrompt('D:\\work', 'session', { ...gitBash, shell: 'pwsh' }),
    /The user prefers PowerShell: use it unless a task is better done in Git Bash\./,
  );
  // A network path is written as Git Bash writes one.
  assert.match(sessionPrompt('\\\\nas\\share\\x', 'session', gitBash), /cd '\/\/nas\/share\/x'/);
});
test('a device says which shells it has; those its system cannot have are passed over', () => {
  assert.deepEqual(shellsOf('win32', ['bash', 'zsh', 'bash']), ['pwsh', 'bash']);
  assert.deepEqual(shellsOf('win32', ['pwsh']), ['pwsh']);
  assert.deepEqual(shellsOf('darwin', ['pwsh']), ['zsh']);
  assert.deepEqual(shellsOf('linux', ['zsh']), ['zsh']);
});
test('the fixed script command survives the double quotes of cmd.exe', () => {
  // What follows -Command is wrapped in double quotes and holds neither kind of quote itself.
  const command = shellCommand('win32', 'pwsh');
  const body = command.slice(command.indexOf('-Command "') + 10, -1);
  assert.doesNotMatch(body, /["']/);
  assert.match(body, /ReadToEnd\(\)/);
});
test(
  'device-pwsh invokes packaged ccdt.mjs directly so multi-line arguments are not truncated by ccdt.cmd',
  {
    skip:
      process.platform !== 'win32'
        ? 'Windows only'
        : spawnSync('where.exe', ['pwsh'], { encoding: 'utf8' }).status !== 0 && 'pwsh not found',
  },
  (t) => {
    const pwsh = spawnSync('where.exe', ['pwsh'], { encoding: 'utf8' })
      .stdout.trim()
      .split(/\r?\n/)[0]!;
    const directory = mkdtempSync(join(tmpdir(), 'ccdt [shim test]-'));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    copyFileSync(process.execPath, join(directory, 'node.exe'));
    writeFileSync(
      join(directory, 'ccdt.cmd'),
      '@echo off\r\n"%~dp0node.exe" "%~dp0ccdt.mjs" %*\r\nexit /b %errorlevel%\r\n',
    );
    writeFileSync(
      join(directory, 'ccdt.mjs'),
      [
        'const args = process.argv.slice(2);',
        'const chunks = [];',
        'if (!process.stdin.isTTY) for await (const chunk of process.stdin) chunks.push(chunk);',
        'const stdin = Buffer.concat(chunks).toString("utf8");',
        'console.log(JSON.stringify({ args, stdin }));',
        'if (args[0] === "--exit2") process.exit(2);',
      ].join('\n'),
    );
    const system32 = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32');
    const command = shellCommand('win32', 'pwsh').replace('%CC_DESK_TUNNEL_PWSH%', pwsh);
    const run = (script: string, path: string) =>
      spawnSync(join(system32, 'cmd.exe'), ['/d', '/s', '/c', `"${command}"`], {
        input: script,
        encoding: 'utf8',
        windowsVerbatimArguments: true,
        env: { ...process.env, PATH: path },
      });
    // First confirm calling ccdt.cmd directly reproduces cmd.exe's truncation at the first newline.
    const direct = spawnSync(
      pwsh,
      [
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `& '${join(directory, 'ccdt.cmd').replaceAll("'", "''")}' tell abc12345 "第一行\`n第二行"`,
      ],
      { encoding: 'utf8' },
    );
    assert.equal(direct.status, 0, direct.stderr);
    assert.deepEqual(JSON.parse(direct.stdout.trim()).args, ['tell', 'abc12345', '第一行']);

    // Through device-pwsh, multi-line args, piped UTF-8 stdin, special chars, variable isolation,
    // StrictMode and non-zero exit codes all stay intact.
    const main = run(
      [
        'Set-StrictMode -Version Latest',
        "$n = 'clobbered'; $m = 'clobbered'; $c = 'clobbered'; $d = 'clobbered'",
        '$msg = "第一行`n第二行`n第三行"',
        'ccdt tell abc12345 $msg',
        '& { ccdt -p "/review" "a""b" "" "--json" }',
        '"管道第一行`n管道第二行" | ccdt tell abc12345',
        'ccdt --exit2',
      ].join('\n'),
      `${directory};${system32}`,
    );
    assert.equal(main.status, 2, main.stderr);
    const lines = main.stdout
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line));
    assert.deepEqual(lines, [
      { args: ['tell', 'abc12345', '第一行\n第二行\n第三行'], stdin: '' },
      { args: ['-p', '/review', 'a"b', '', '--json'], stdin: '' },
      { args: ['tell', 'abc12345'], stdin: '管道第一行\n管道第二行\r\n' },
      { args: ['--exit2'], stdin: '' },
    ]);

    // A standalone ccdt.cmd without sibling node.exe/ccdt.mjs is not shadowed.
    const customDir = mkdtempSync(join(tmpdir(), 'ccdt-custom-'));
    t.after(() => rmSync(customDir, { recursive: true, force: true }));
    writeFileSync(join(customDir, 'ccdt.cmd'), '@echo off\r\necho CUSTOM %*\r\n');
    const custom = run('(Get-Command ccdt).CommandType; ccdt hi', `${customDir};${system32}`);
    assert.equal(custom.status, 0, custom.stderr);
    assert.deepEqual(custom.stdout.trim().split(/\r?\n/), ['Application', 'CUSTOM hi']);

    // When ccdt is not on PATH, nothing is defined.
    const missing = run(
      'if (Get-Command ccdt -ErrorAction SilentlyContinue) { "FOUND" } else { "NOT_FOUND" }',
      system32,
    );
    assert.equal(missing.status, 0, missing.stderr);
    assert.equal(missing.stdout.trim(), 'NOT_FOUND');
  },
);
test('a session reaches its device by ssh, scp and sftp of its own, and every other host as plain ssh does', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'claude-session-ssh-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const session = '0d0c6a0e-6a53-4a0c-9d3a-2f6f5f3f7b11';
  const door = join(directory, 'devices', 'one', 'ssh_config');
  // A session from before 0.3.12 had a configuration file of its own name, which is no longer read.
  mkdirSync(join(directory, 'session-ssh'), { recursive: true });
  writeFileSync(join(directory, 'session-ssh', `${session}.conf`), 'Include "old"\n');
  const ssh = sessionSsh(directory, session, { configPath: door });
  assert.equal(existsSync(join(directory, 'session-ssh', `${session}.conf`)), false);
  assert.equal(ssh.configPath, join(directory, 'session-ssh', session, 'config'));
  // Then, where the service runs as made for it, what a device's name that nothing above took comes to.
  const [written, offline] = readFileSync(ssh.configPath, 'utf8').split(
    /^(?=Host device device-\*$)/m,
  );
  assert.equal(
    written,
    `Include ${JSON.stringify(door)}\nInclude ${JSON.stringify(join(directory, 'devices', 'hosts'))}\nHost * !device !device-*\n  Include ~/.ssh/config /etc/ssh/ssh_config\n`,
  );
  assert.equal(offline !== undefined, process.platform !== 'win32');
  for (const name of ['ssh', 'scp', 'sftp'])
    assert.match(
      readFileSync(join(ssh.bin!, name), 'utf8'),
      new RegExp(
        `^#!/bin/sh\\nexec '[^']*${name}' -F '${ssh.configPath.replaceAll('\\', '\\\\')}' "\\$@"\\n$`,
      ),
    );
  assert.notEqual(sessionSsh(directory, randomUUID(), { configPath: door }).bin, ssh.bin);
  // The session's own come first on the PATH of its CLI.
  assert.deepEqual(sshPath(ssh, '/usr/bin'), {
    PATH: `${ssh.bin}${process.platform === 'win32' ? ';' : ':'}/usr/bin`,
  });
  assert.deepEqual(sshPath(undefined, '/usr/bin'), {});
  if (process.platform === 'win32') return;
  // What the session's `ssh` makes of a host: the device's own, by its door; anything else, as without it.
  mkdirSync(join(directory, 'devices', 'one'), { recursive: true });
  writeFileSync(
    door,
    sshConfig(join(directory, 'devices', 'one'), 32123, 'me', 'ssh-ed25519 AAAA').config,
  );
  const resolved = (host: string) =>
    execFileSync(join(ssh.bin!, 'ssh'), ['-G', host], { encoding: 'utf8' });
  assert.match(resolved('device-pwsh'), /^hostname 127\.0\.0\.1$/m);
  assert.match(resolved('device-pwsh'), /^port 32123$/m);
  assert.match(resolved('device'), /^port 32123$/m);
  assert.match(resolved('example.com'), /^hostname example\.com$/m);
  assert.doesNotMatch(resolved('example.com'), /^port 32123$/m);
  // With none of the user's computers listed yet the session still reaches its own, and `devices` says so.
  const devices = () => execFileSync(join(ssh.bin!, 'devices'), { encoding: 'utf8' });
  assert.equal(devices(), "None of the user's computers is online.\n");
  // A computer that is not online: ssh says so, where it would otherwise fail to look the name up.
  for (const host of ['device-gone', 'device-gone-zsh']) {
    const result = spawnSync(join(ssh.bin!, 'ssh'), [host, 'true'], { encoding: 'utf8' });
    assert.equal(result.status, 255);
    assert.match(result.stderr, new RegExp(`^${host} is not online now: .* Run devices `));
  }
});
test("the user's computers online are hosts of every session, each by a name of its own", (t) => {
  // A name gives the host name; a name with nothing to give, one taken already, or one a shell would end, the
  // start of the computer's ID. Each is given in turn, against those given before.
  const taken: string[] = [];
  const hosts = new Map(
    [
      { id: 'a1000000-0000-4000-8000-000000000000', name: '工作站' },
      { id: 'b2000000-0000-4000-8000-000000000000', name: 'MacBook Pro' },
      { id: 'c3000000-0000-4000-8000-000000000000', name: 'macbook pro!' },
      { id: 'd4000000-0000-4000-8000-000000000000', name: 'pwsh' },
      { id: 'e5000000-0000-4000-8000-000000000000', name: 'build-zsh' },
    ].map((device) => {
      const host = deviceHost(device, taken);
      taken.push(host);
      return [device.id, host];
    }),
  );
  // A name whose host would be a shell's of one given before.
  assert.equal(
    deviceHost({ id: 'f6000000-0000-4000-8000-000000000000', name: 'MacBook Pro bash' }, taken),
    'device-macbook-pro-bash-f60000',
  );
  assert.deepEqual(Object.fromEntries(hosts), {
    'b2000000-0000-4000-8000-000000000000': 'device-macbook-pro',
    'a1000000-0000-4000-8000-000000000000': 'device-a10000',
    'c3000000-0000-4000-8000-000000000000': 'device-macbook-pro-c30000',
    'd4000000-0000-4000-8000-000000000000': 'device-pwsh-d40000',
    'e5000000-0000-4000-8000-000000000000': 'device-build-zsh-e50000',
  });

  const directory = mkdtempSync(join(tmpdir(), 'claude-devices-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const door = (
    port: number,
    platform: 'win32' | 'darwin',
    shells: ('pwsh' | 'bash' | 'zsh')[],
    forwards: { id: string; port: number }[] = [],
  ) =>
    ({
      forwards: () => forwards,
      hosts: (name: string) => ({
        config: sshConfig(
          join(directory, 'devices', String(port)),
          port,
          'me',
          'ssh-ed25519 AAAA',
          process.platform,
          75,
          platform,
          shells,
          name,
        ).config,
        shells,
      }),
    }) as unknown as Door;
  const mine = 'a1000000-0000-4000-8000-000000000000';
  writeDevices(directory, [
    {
      id: mine,
      name: '工作站',
      host: 'device-a10000',
      platform: 'win32',
      ready: true,
      door: door(
        32001,
        'win32',
        ['pwsh', 'bash'],
        [
          { id: 'web', port: 8080 },
          { id: 'db', port: 15432 },
        ],
      ),
    },
    // Named by the user: its own name follows, the host name it was given stays.
    {
      id: 'b2000000-0000-4000-8000-000000000000',
      name: '书房的 Mac',
      hostname: 'MacBook\t"Pro"',
      host: 'device-macbook-pro',
      platform: 'darwin',
      ready: false,
      door: door(32002, 'darwin', ['zsh']),
    },
    // Not ready before: no configuration yet, so not listed.
    {
      id: 'c3000000-0000-4000-8000-000000000000',
      name: 'new',
      host: 'device-new',
      platform: 'win32',
      ready: false,
      door: { hosts: () => undefined } as unknown as Door,
    },
  ]);
  assert.equal(
    readFileSync(join(directory, 'devices', 'list'), 'utf8'),
    `${mine}\tWindows\t工作站\tready\tdevice-a10000 device-a10000-pwsh device-a10000-bash\t8080:web 15432:db\n` +
      'b2000000-0000-4000-8000-000000000000\tmacOS\t书房的 Mac\taway\tdevice-macbook-pro device-macbook-pro-zsh\t\tMacBook Pro \n',
  );
  const config = readFileSync(join(directory, 'devices', 'hosts'), 'utf8');
  assert.match(config, /^Host device-a10000 device-a10000-pwsh device-a10000-bash$/m);
  assert.match(config, /^Host device-macbook-pro device-macbook-pro-zsh$/m);
  if (process.platform === 'win32') return;
  // A session reaches them by those names alongside its own device, and `devices` tells which is which.
  const ssh = sessionSsh(
    directory,
    randomUUID(),
    { configPath: join(directory, 'devices', '32001', 'ssh_config') },
    mine,
  );
  const resolved = (host: string) =>
    execFileSync(join(ssh.bin!, 'ssh'), ['-G', host], { encoding: 'utf8' });
  assert.match(resolved('device-macbook-pro-zsh'), /^port 32002$/m);
  assert.match(resolved('device-a10000-bash'), /^port 32001$/m);
  assert.match(
    resolved('device-macbook-pro-zsh'),
    /^remotecommand exec "\$CC_DESK_TUNNEL_SHELL" -s$/m,
  );
  assert.equal(
    execFileSync(join(ssh.bin!, 'devices'), { encoding: 'utf8' }),
    'Windows "工作站", this session\'s own computer, also reached as device\n' +
      '  hosts: device-a10000 device-a10000-pwsh device-a10000-bash\n' +
      "  forwards, on this server's loopback: 127.0.0.1:8080 (web), 127.0.0.1:15432 (db)\n" +
      'macOS "书房的 Mac" (named so by the user; its own name is "MacBook Pro "), reconnecting: a command waits up to a minute for it\n' +
      '  hosts: device-macbook-pro device-macbook-pro-zsh\n',
  );
  // A session the service owns reaches them by the same names, with none of them its own and no device.
  const here = sessionSsh(directory, randomUUID(), undefined, mine);
  assert.doesNotMatch(readFileSync(here.configPath, 'utf8'), /32001/);
  assert.match(
    execFileSync(join(here.bin!, 'ssh'), ['-G', 'device-a10000-bash'], { encoding: 'utf8' }),
    /^port 32001$/m,
  );
  assert.doesNotMatch(
    execFileSync(join(here.bin!, 'devices'), { encoding: 'utf8' }),
    /this session's own computer/,
  );
});
test('the tunnel offers a secret of its own and compares it without leaking its length', async (t) => {
  const first = await harness(t);
  const second = await harness(t);
  assert.equal(first.offer.type, 'tunnel.offer');
  assert.equal(first.offer.connectionId, first.tunnel.id);
  assert.ok(first.offer.secret.length >= 43);
  assert.notEqual(first.offer.secret, second.offer.secret);
  assert.equal(first.tunnel.matches(first.offer.secret), true);
  assert.equal(first.tunnel.matches(second.offer.secret), false);
  assert.equal(first.tunnel.matches(first.offer.secret.slice(1)), false);
  assert.equal(first.tunnel.matches(''), false);
});
test('an SSH connection is one CONNECT stream to the SSH service, joined byte for byte both ways', async (t) => {
  const device = await harness(t);
  const ssh = device.ssh();
  const received = collect(ssh);
  // What `ssh` says before there is a carrier waits on the connection; nothing is lost or read early.
  ssh.write('SSH-2.0-client\r\n');
  await delay(50);
  const carrier = await device.carrier();
  assert.equal(carrier.attached, true);
  const { stream, headers } = await carrier.next();
  assert.equal(headers[':method'], 'CONNECT');
  assert.equal(headers[':authority'], TUNNEL_TARGETS.ssh);
  accept(stream);
  const fromSsh = createHash('sha256');
  let head = Buffer.alloc(0);
  let fromSshBytes = 0;
  stream.on('data', (chunk: Buffer) => {
    if (head.length < 16) head = Buffer.concat([head, chunk]).subarray(0, 16);
    fromSsh.update(chunk);
    fromSshBytes += chunk.length;
  });
  await until(() => fromSshBytes >= 16, 'the SSH greeting');
  assert.equal(head.toString(), 'SSH-2.0-client\r\n');
  // Well beyond every window on the way, so that flow control in both directions is exercised.
  const outbound = randomBytes(24 * 1024 * 1024);
  const inbound = randomBytes(24 * 1024 * 1024);
  ssh.write(outbound);
  stream.write(inbound);
  await until(
    () => fromSshBytes >= 16 + outbound.length && received().length >= inbound.length,
    () => `the transfer; ${fromSshBytes} and ${received().length} bytes have arrived`,
    30_000,
  );
  const expected = createHash('sha256').update('SSH-2.0-client\r\n').update(outbound);
  assert.equal(fromSsh.digest('hex'), expected.digest('hex'));
  assert.equal(received().equals(inbound), true);
});
test('concurrent SSH connections are each a stream of their own', async (t) => {
  const device = await harness(t);
  const carrier = await device.carrier();
  const sockets = Array.from({ length: 20 }, () => device.ssh());
  // Each connection says who it is, and its stream must hear exactly that, whatever order they arrive in.
  sockets.forEach((socket, index) => socket.write(`connection ${index}\n`));
  const outputs = sockets.map(collect);
  const heard = await Promise.all(
    sockets.map(async () => {
      const { stream } = await carrier.next();
      accept(stream);
      const [said] = (await once(stream, 'data')) as [Buffer];
      stream.write(`echo ${said}`);
      return said.toString();
    }),
  );
  assert.deepEqual([...heard].sort(), sockets.map((_, index) => `connection ${index}\n`).sort());
  await until(() => outputs.every((output) => output().length > 0), 'every echo');
  outputs.forEach((output, index) =>
    assert.equal(output().toString(), `echo connection ${index}\n`),
  );
});
test('an SSH connection waits for a carrier only so long, then is dropped', async (t) => {
  const device = await harness(t, 150);
  const ssh = device.ssh();
  const started = Date.now();
  await closed(ssh);
  assert.ok(Date.now() - started >= 140 && Date.now() - started < 3000);
});
test('each way of a connection ends on its own, as TCP says, after delivering what was sent', async (t) => {
  const device = await harness(t);
  const carrier = await device.carrier();
  // ssh finishes sending first: all of it arrives and the stream ends, while the device can still answer.
  const first = device.ssh();
  const output = collect(first);
  const { stream } = await carrier.next();
  accept(stream);
  let bytes = 0;
  stream.on('data', (chunk: Buffer) => (bytes += chunk.length));
  first.end(Buffer.alloc(4 * 1024 * 1024, 7));
  await once(stream, 'end');
  assert.equal(bytes, 4 * 1024 * 1024);
  stream.end('answer after your end');
  await closed(first);
  assert.equal(output().toString(), 'answer after your end');
  // The device finishes first: everything it sent arrives, then ssh sees the end.
  const second = device.ssh();
  const received = collect(second);
  const other = accept((await carrier.next()).stream);
  for (let sent = 0; sent < 64; sent++) other.write(Buffer.alloc(65536, 9));
  other.end();
  await once(second, 'end');
  assert.equal(received().length, 64 * 65536);
  await closed(second);
});
test('a reset either way is a reset, and a target the device does not take resets the connection', async (t) => {
  const device = await harness(t);
  const carrier = await device.carrier();
  const reset = (socket: Socket) =>
    new Promise((resolve) =>
      socket.once('error', (error: NodeJS.ErrnoException) => resolve(error.code)),
    );
  // The device resets the stream: ssh's connection is reset.
  const first = device.ssh();
  const firstReset = reset(first);
  const { stream } = await carrier.next();
  accept(stream);
  stream.write('hello');
  await once(first, 'data');
  // As the device does: reset at once (`close(code)` would first end the stream in order).
  stream.destroy(new Error('target reset'));
  assert.equal(await firstReset, 'ECONNRESET');
  // ssh's connection is reset: so is the stream.
  const second = device.ssh();
  const target = accept((await carrier.next()).stream);
  second.write('x');
  await once(target, 'data');
  const streamClosed = new Promise((resolve) => target.once('close', resolve));
  second.resetAndDestroy();
  await streamClosed;
  assert.notEqual(target.rstCode, http2.constants.NGHTTP2_NO_ERROR);
  // The device does not take the connection.
  const third = device.ssh();
  const thirdReset = reset(third);
  (await carrier.next()).stream.respond({ ':status': 404 }, { endStream: true });
  assert.equal(await thirdReset, 'ECONNRESET');
});
test('a carrier cut without a goodbye resets its connections; a new one carries the next, and replaces an old', async (t) => {
  const device = await harness(t);
  const first = await device.carrier();
  const [cut, also] = [device.ssh(), device.ssh()];
  for (const socket of [cut, also]) accept((await first.next()).stream);
  const ended = Promise.all([closed(cut), closed(also)]);
  first.socket.terminate();
  await ended;
  // Meanwhile a new connection waits; the next carrier takes it.
  const waiting = device.ssh();
  waiting.write('late');
  await delay(50);
  const second = await device.carrier();
  const late = accept((await second.next()).stream);
  assert.equal(((await once(late, 'data')) as [Buffer])[0].toString(), 'late');
  // A newer carrier replaces one that is still open: the old one is closed, and new connections take the new one.
  const replaced = new Promise((resolve) => second.socket.once('close', resolve));
  const third = await device.carrier();
  await replaced;
  device.ssh();
  assert.equal((await third.next()).headers[':authority'], TUNNEL_TARGETS.ssh);
  assert.equal(second.arrived.length, 0);
});
test('more SSH connections than may wait at once are dropped instead of queued', async (t) => {
  const device = await harness(t, 60000);
  const sockets = Array.from({ length: 40 }, () => device.ssh());
  const dropped = sockets.map((socket) => {
    let done = false;
    void closed(socket).then(() => (done = true));
    return () => done;
  });
  await until(
    () => dropped.filter((done) => done()).length >= 8,
    'the connections beyond the limit to be dropped',
  );
  await delay(100);
  assert.equal(dropped.filter((done) => done()).length, 8);
  // Those kept go on the carrier when it comes.
  const carrier = await device.carrier();
  for (let index = 0; index < 32; index++) await carrier.next();
});
test('closing the tunnel ends waiting and joined SSH connections, the carrier, the port and the directory', async (t) => {
  const device = await harness(t, 60000);
  const carrier = await device.carrier();
  const joined = device.ssh();
  const joinedClosed = closed(joined);
  accept((await carrier.next()).stream);
  carrier.socket.terminate();
  const second = await device.carrier();
  second.socket.terminate();
  await delay(50);
  const waiting = device.ssh();
  const waitingClosed = closed(waiting);
  await once(waiting, 'connect');
  const third = await device.carrier();
  // Taken off the carrier at once: wait for the one that was waiting to arrive before closing.
  await third.next();
  const kept = device.ssh();
  const keptClosed = closed(kept);
  await third.next();
  assert.equal(existsSync(device.tunnel.directory), true);
  const port = device.tunnel.port;
  const ended = Promise.all([
    joinedClosed,
    waitingClosed,
    keptClosed,
    new Promise((resolve) => third.socket.once('close', resolve)),
  ]);
  await device.tunnel.close();
  await ended;
  assert.equal(existsSync(device.tunnel.directory), false);
  const late = connect(port, '127.0.0.1');
  const [error] = (await once(late, 'error')) as [NodeJS.ErrnoException];
  assert.equal(error.code, 'ECONNREFUSED');
  assert.equal((await device.carrier()).attached, false);
  assert.equal(device.unexpected(), 0);
  // Closing twice is the same close.
  assert.equal(device.tunnel.close(), device.tunnel.close());
});

test('OpenSSH parses a username with spaces or a domain as one User value', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'claude-ssh-user-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const configPath = join(directory, 'ssh_config');
  for (const username of ['local user', 'domain\\local user', 'user@example.com', 'user-name']) {
    writeFileSync(configPath, sshConfig(directory, 32123, username, 'ssh-ed25519 AAAATEST').config);
    const config = execFileSync('ssh', ['-G', '-F', configPath, 'device'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    assert.equal(
      config.split(/\r?\n/).find((line) => line.startsWith('user ')),
      `user ${username}`,
    );
  }
});

test('a device keeps one door: commands begun while it is away wait for its next tunnel, whose keys replace the old', async (t) => {
  const first = await harness(t);
  const directory = mkdtempSync(join(tmpdir(), 'claude-door-'));
  const door = new Door({ holdMs: 400 }, directory, randomUUID());
  await door.start();
  t.after(async () => {
    await door.close();
    rmSync(directory, { recursive: true, force: true });
  });
  const credentials = (name: string) => ({
    type: 'tunnel.credentials' as const,
    connectionId: randomUUID(),
    username: 'tester',
    hostPublicKey: `ssh-ed25519 ${name}`,
    privateKey: `private ${name}\n`,
    shells: ['pwsh' as const],
  });
  first.tunnel.credentials = credentials('first');
  door.use(first.tunnel);
  const configPath = door.ssh!.configPath;
  const config = readFileSync(configPath, 'utf8');
  const port = Number(/Port (\d+)/.exec(config)![1]);
  assert.notEqual(port, first.tunnel.port);
  assert.match(config, /ConnectTimeout 16\b/);
  assert.match(readFileSync(join(door.directory, 'known_hosts'), 'utf8'), /first/);
  // The file panel's copy, which SSH reads as the service, unconfined, is out of the directory sessions may change.
  const filesConfig = door.files!.configPath;
  assert.ok(filesConfig.startsWith(join(directory, DEVICE_FILES) + sep));
  assert.match(readFileSync(filesConfig, 'utf8'), new RegExp(`Port ${port}\\b`));
  assert.ok(!readFileSync(filesConfig, 'utf8').includes(door.directory));

  // Through the door the connection is the tunnel's like any other.
  const firstCarrier = await first.carrier();
  const through = connect(port, '127.0.0.1');
  const reached = accept((await firstCarrier.next()).stream);
  through.write('ping');
  assert.equal(((await once(reached, 'data')) as [Buffer])[0].toString(), 'ping');
  through.destroy();

  // The device goes: what is begun now is held, and goes to the tunnel that comes next.
  door.use(undefined);
  const waiting = connect(port, '127.0.0.1');
  await once(waiting, 'connect');
  await delay(50);
  assert.equal(firstCarrier.arrived.length, 0);
  const second = await harness(t);
  second.tunnel.credentials = credentials('second');
  door.use(second.tunnel);
  assert.equal(door.ssh!.configPath, configPath);
  assert.match(readFileSync(join(door.directory, 'known_hosts'), 'utf8'), /second/);
  assert.equal(readFileSync(join(door.directory, 'identity'), 'utf8'), 'private second\n');
  assert.equal(
    readFileSync(
      join(directory, DEVICE_FILES, door.directory.split(sep).pop()!, 'identity'),
      'utf8',
    ),
    'private second\n',
  );
  const secondCarrier = await second.carrier();
  const joined = accept((await secondCarrier.next()).stream);
  waiting.write('late');
  assert.equal(((await once(joined, 'data')) as [Buffer])[0].toString(), 'late');
  waiting.destroy();

  // Nobody comes back: the wait ends.
  door.use(undefined);
  const lost = connect(port, '127.0.0.1');
  await once(lost, 'connect');
  const began = Date.now();
  await closed(lost);
  assert.ok(Date.now() - began >= 300);
});
test('the prompt lets the model look at a picture of the device by copying that one file here', () => {
  const prompt = sessionPrompt('D:\\work', 'session', windows);
  assert.match(prompt, /copy that one file with scp to a temporary file on this server/);
  assert.match(prompt, /Do not use this server's Read\/Edit tools on project files/);
  // The environment Claude Code describes is this server's; the project is not there, and its tools act there.
  assert.match(
    prompt,
    /the device, NOT on this server, which has no copy of it: your own tools .* act on this server/,
  );
});

test('every session knows what else CC Desk Tunnel lets it do, and its help where the build put it', () => {
  const pointed = sessionPrompt('D:\\work', 'session', windows, '/app/apps/server/help');
  const bare = sessionPrompt('/data/workspace/notes', 'session');
  for (const prompt of [pointed, bare]) {
    assert.match(prompt, /^## What else you can do here$/m);
    // Another session is reached through ccdt, which a session once told the user it could not do.
    assert.match(prompt, /reach the user's other sessions and start new ones, through ccdt/);
    assert.match(
      prompt,
      /forward asks the user for a new one, which they approve on that computer/,
    );
    assert.match(prompt, /Do not count on a process outliving the ssh command that started it/);
    assert.match(
      prompt,
      /Start anything that needs to stay running on a computer.*with the services command, run here as it is and not over ssh \(services --help tells how; --on picks the computer\).*run services wait <name> as a background Bash task/,
    );
    assert.match(prompt, /local MCP servers configured on this session's computer.*ccdt mcp/);
    // The server is a place to work as well, not only somewhere the project is not; a change to a project on a
    // computer is still done only there.
    assert.match(
      prompt,
      /use this server itself: your own tools act here, and its environment is yours to use/,
    );
    assert.match(
      prompt,
      /a change is done only once it is there: work left on this server is not finished/,
    );
    // "Back it up in the cloud" was once taken for the computer's OneDrive, and the data sent there unasked.
    assert.match(prompt, /Users often call this server the cloud/);
    assert.match(prompt, /never send their data off to one unasked/);
    assert.match(
      prompt,
      /seems out of reach, (look there|see whether these serve) before saying so/,
    );
  }
  assert.match(pointed, /"\/app\/apps\/server\/help" holds it as Markdown/);
  assert.doesNotMatch(bare, /index\.md/);
});

test('every session is told what CC Desk Tunnel links, and one the service owns works here', () => {
  const own = sessionPrompt('D:\\work', 'session', windows);
  const here = sessionPrompt('/data/workspace/notes', 'session');
  // The same account of the service opens both, in sections as Claude Code writes its own prompt.
  for (const prompt of [own, here]) {
    assert.match(
      prompt,
      /^# CC Desk Tunnel\nThis session runs in CC Desk Tunnel, which links the user's computers and every way they reach Claude through one service/,
    );
    assert.match(prompt, /^## This session's project$/m);
    assert.match(prompt, /^## The user's computers$/m);
    assert.match(prompt, /^## Scheduled prompts$/m);
    assert.match(prompt, /run devices: it lists those online/);
  }
  assert.equal(own.split('\n')[1], here.split('\n')[1]);
  // A session the service owns has its project here, no computer of its own, and still reaches the user's.
  assert.match(
    here,
    /It is on this server, in "\/data\/workspace\/notes": work on it here with your own tools/,
  );
  assert.match(here, /so device names none/);
  assert.match(
    here,
    /to the host ending in the name of the shell it is written for: pwsh is PowerShell 7/,
  );
  assert.doesNotMatch(here, /Project directory:|device-pwsh|never fall back|device always means/);
  assert.match(
    here,
    /environment variable of the computer the user names, whose client is to send them/,
  );
});

test('a device with a POSIX shell gets a script command and a prompt of its own', () => {
  const files = sshConfig(
    '/tmp/private',
    32123,
    'device',
    'ssh-ed25519 AAAATEST',
    'linux',
    15,
    'darwin',
    ['zsh'],
  );
  assert.match(
    files.config,
    /^Host device-zsh\n {2}RemoteCommand exec "\$CC_DESK_TUNNEL_SHELL" -s\n/m,
  );
  assert.match(files.config, /^Host device device-zsh$/m);
  assert.doesNotMatch(files.config, /CC_DESK_TUNNEL_PWSH/);
  const mac: Execution = { platform: 'darwin', shells: ['zsh'] };
  const prompt = sessionPrompt("/Users/me/my project/it's", 'session', mac);
  assert.match(prompt, /Device: macOS\. Project directory: "\/Users\/me\/my project\/it's"\./);
  assert.match(prompt, /ssh device-zsh <<'SH' \.\.\. SH\. It runs in the user's own shell, zsh,/);
  assert.match(prompt, /Begin it with cd -- '\/Users\/me\/my project\/it'\\''s'\./);
  assert.match(prompt, /the project directory is "device:\/Users\/me\/my project\/it's"/);
  assert.doesNotMatch(prompt, /PowerShell|cmd\.exe|Windows|Set-Location/);
  assert.match(
    sessionPrompt('/work', 'session', { platform: 'linux', shells: ['bash'] }),
    /ssh device-bash <<'SH'/,
  );
  // Everything that does not depend on the system reads the same on both, line for line.
  const onWindows = sessionPrompt('D:\\work', 'session', windows).split('\n');
  const onMac = sessionPrompt('/work', 'session', mac).split('\n');
  assert.equal(onWindows.length, onMac.length);
  assert.deepEqual(
    onWindows.flatMap((line: string, index: number) => (line === onMac[index] ? [] : [index])),
    [4, 6, 7],
  );
  // So do they with Git Bash: only the lines of scripts and command lines differ.
  const withBash = sessionPrompt('D:\\work', 'session', gitBash).split('\n');
  assert.deepEqual(
    onWindows.flatMap((line: string, index: number) => (line === withBash[index] ? [] : [index])),
    [6],
  );
});

test('a failed probe is told by what the device said, read as GBK where it is not UTF-8', () => {
  // Windows PowerShell on a Chinese system, given a command written for cmd.exe.
  const gbk = Buffer.from('cbf9d4dacebbd6c320d0d03a3120d7d6b7fb3a2032350d0a2b20', 'hex');
  assert.equal(probeOutput(gbk), '所在位置 行:1 字符: 25 +');
  assert.equal(
    probeOutput(Buffer.from('\n  user@127.0.0.1: Permission denied (publickey).\r\n\n')),
    'user@127.0.0.1: Permission denied (publickey).',
  );
  assert.equal(probeOutput(Buffer.from('x'.repeat(1000))).length, 300);
});

// A port nobody listens on, as far as this machine can tell a moment later.
async function freePort() {
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const { port } = probe.address() as { port: number };
  await new Promise((resolve) => probe.close(resolve));
  return port;
}
test('the device’s forwards listen on the loopback and reach it over the carrier by their IDs alone', async (t) => {
  const h = await harness(t);
  const device = await h.carrier();
  await device.ready;
  const [web, db] = [await freePort(), await freePort()];
  assert.deepEqual(await h.tunnel.offer([{ id: 'web', port: web }]), [
    { id: 'web', port: web, state: 'open' },
  ]);
  const client = connect(web, '127.0.0.1');
  t.after(() => client.destroy());
  const received = collect(client);
  const { stream, headers } = await device.next();
  // Its ID, never an address: where it goes is the device's to know.
  assert.equal(headers[':authority'], forwardTarget('web'));
  accept(stream);
  client.write('GET /');
  const [request] = (await once(stream, 'data')) as [Buffer];
  assert.equal(request.toString(), 'GET /');
  stream.end('200 OK');
  await closed(client);
  assert.equal(received().toString(), '200 OK');
  // A port that something else holds is said to be taken; the others open all the same.
  const holder = createServer().listen(db, '127.0.0.1');
  await once(holder, 'listening');
  t.after(() => new Promise((resolve) => holder.close(resolve)));
  assert.deepEqual(
    await h.tunnel.offer([
      { id: 'web', port: web },
      { id: 'db', port: db },
    ]),
    [
      { id: 'web', port: web, state: 'open' },
      { id: 'db', port: db, state: 'taken' },
    ],
  );
  // One left out of the list stops listening.
  assert.deepEqual(await h.tunnel.offer([]), []);
  const refused = connect(web, '127.0.0.1');
  const [error] = (await once(refused, 'error')) as [NodeJS.ErrnoException];
  assert.equal(error.code, 'ECONNREFUSED');
});
test('forwards end with the tunnel', async (t) => {
  const h = await harness(t);
  const port = await freePort();
  assert.deepEqual(await h.tunnel.offer([{ id: 'web', port }]), [
    { id: 'web', port, state: 'open' },
  ]);
  await h.tunnel.close();
  const refused = connect(port, '127.0.0.1');
  const [error] = (await once(refused, 'error')) as [NodeJS.ErrnoException];
  assert.equal(error.code, 'ECONNREFUSED');
  // Offered after its end, nothing opens.
  assert.deepEqual(await h.tunnel.offer([{ id: 'web', port }]), []);
});

test('a door exposes a fixed loopback mcpPort with a short away-hold and independent MCP target', async (t) => {
  const first = await harness(t);
  const directory = mkdtempSync(join(tmpdir(), 'claude-door-mcp-'));
  const door = new Door({ holdMs: 2000, mcpHoldMs: 180 }, directory, randomUUID());
  await door.start();
  t.after(async () => {
    await door.close();
    rmSync(directory, { recursive: true, force: true });
  });
  assert.ok(door.mcpPort > 0);
  const credentials = (name: string) => ({
    type: 'tunnel.credentials' as const,
    connectionId: randomUUID(),
    username: 'tester',
    hostPublicKey: `ssh-ed25519 ${name}`,
    privateKey: `private ${name}\n`,
    shells: ['pwsh' as const],
  });
  first.tunnel.credentials = credentials('first');
  door.use(first.tunnel);
  const firstCarrier = await first.carrier();

  // Traffic arriving on Door.mcpPort reaches the carrier with TUNNEL_TARGETS.mcp, and a client closing its
  // HTTP socket cleanly (`end()`) resets the device-side CONNECT stream promptly so MCP cancellations fire.
  const conn = connect(door.mcpPort, '127.0.0.1');
  const arrival = await firstCarrier.next();
  assert.equal(arrival.headers[':authority'], TUNNEL_TARGETS.mcp);
  const reached = accept(arrival.stream);
  conn.write('hello-mcp');
  assert.equal(((await once(reached, 'data')) as [Buffer])[0].toString(), 'hello-mcp');
  const closeBegan = Date.now();
  const streamClosed = once(reached, 'close');
  conn.end();
  await streamClosed;
  assert.ok(
    Date.now() - closeBegan < 1000,
    'expected MCP stream to close promptly on client end()',
  );

  // While the device is away, MCP connections wait briefly and succeed if the next tunnel arrives in time.
  door.use(undefined);
  const waiting = connect(door.mcpPort, '127.0.0.1');
  await once(waiting, 'connect');
  await delay(40);
  const second = await harness(t);
  second.tunnel.credentials = credentials('second');
  door.use(second.tunnel);
  const secondCarrier = await second.carrier();
  const resumed = await secondCarrier.next();
  assert.equal(resumed.headers[':authority'], TUNNEL_TARGETS.mcp);
  const resumedStream = accept(resumed.stream);
  waiting.write('after-reconnect');
  assert.equal(((await once(resumedStream, 'data')) as [Buffer])[0].toString(), 'after-reconnect');
  waiting.destroy();

  // If the device stays away longer than `mcpHoldMs`, MCP connections fail fast (much sooner than `holdMs`).
  door.use(undefined);
  const lost = connect(door.mcpPort, '127.0.0.1');
  await once(lost, 'connect');
  const began = Date.now();
  await closed(lost);
  const elapsed = Date.now() - began;
  assert.ok(elapsed >= 120 && elapsed < 1000, `expected fast mcpHoldMs timeout, got ${elapsed}ms`);
});
