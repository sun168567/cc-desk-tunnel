import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync, renameSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import type { AddressInfo, Server, Socket } from 'node:net';
import { delimiter, join } from 'node:path';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import http2 from 'node:http2';
import type { ClientHttp2Session, ClientHttp2Stream } from 'node:http2';
import { setTimeout as delay } from 'node:timers/promises';
import { createWebSocketStream } from 'ws';
import type { WebSocket } from 'ws';
import { TUNNEL_TARGETS, TUNNEL_WINDOWS, forwardTarget } from '@cc-desk-tunnel/protocol';
import type {
  BgServiceSummary,
  DevicePlatform,
  ForwardOffer,
  DeviceShell,
  McpServerSummary,
  ServerMessage,
  TunnelCredentials,
} from '@cc-desk-tunnel/protocol';
import { phrase, type Words } from '@cc-desk-tunnel/i18n';
import { systemShell } from './device-terms.ts';
import { textOf } from './errors.ts';
import { bgCommand, bgSocket } from './bg-command.ts';
import { forwardCommand, forwardSocket } from './forward-command.ts';

export type TunnelOptions = {
  // How long an SSH connection waits for the device's carrier before it is dropped.
  pairMs?: number;
  // Tells whether a command reaches the device through the SSH configuration; `sshProbe` unless a test replaces it.
  probe?: (configPath: string, host: string) => Promise<void>;
  // How long a command started while its device is away waits for the device to come back.
  holdMs?: number;
  // How long an MCP HTTP connection started while its device is away waits for reconnect before failing fast.
  mcpHoldMs?: number;
};
// `bin`, for a session, holds the `ssh`, `scp` and `sftp` its CLI finds first on its PATH.
export type SshConnection = { configPath: string; bin?: string };
// The entry of the data directory with each device's SSH configuration for the file panel (see `Door`).
export const DEVICE_FILES = 'device-files';

// SSH connections that may wait for the carrier at once, and that may be open at once. Far above what one
// device's commands need; they bound what a stray local process connecting to the port can make the device do.
// Connections to the device's forwards have budgets of their own, so that they never crowd out its commands.
const MAX_WAITING = 32;
const MAX_CHANNELS = 128;
// How long a stream whose SSH connection ended has to deliver the rest and close.
const CLOSING_MS = 10_000;

// How a session's CLI reaches its device: `ssh`, `scp` and `sftp` first on its PATH that read an SSH configuration of
// the session's, so that Claude writes `ssh device-pwsh` as it would for any host it has an alias for, and nothing in
// its prompt names a file here. Each run points the configuration at the door of the device it runs on, and the door
// keeps it through reconnects. Every other host is reached as plain `ssh` would: a configuration given to `ssh`
// replaces the user's and the system's own, so they are read here for those hosts.
export function sessionSshPath(dataDir: string, sessionId: string) {
  return join(dataDir, 'session-ssh', sessionId);
}
//
// The user's other computers online are there too, by the host names `devices` lists (see `writeDevices`): the
// script names the session's own computer among them. A session the service owns has no computer of its own, `ssh`
// none, and reaches the user's computers all the same.
export function sessionSsh(
  dataDir: string,
  sessionId: string,
  ssh: SshConnection | undefined,
  device?: string,
): SshConnection {
  const directory = sessionSshPath(dataDir, sessionId);
  const bin = join(directory, 'bin');
  const configPath = join(directory, 'config');
  mkdirSync(bin, { recursive: true, mode: 0o700 });
  // Where a session's configuration was until 0.3.12.
  rmSync(`${directory}.conf`, { force: true });
  const write = (path: string, text: string, mode: number) => {
    const next = `${path}.${randomBytes(6).toString('hex')}`;
    writeFileSync(next, text, { mode });
    renameSync(next, path);
  };
  write(
    configPath,
    `${ssh ? `Include ${JSON.stringify(ssh.configPath)}\n` : ''}Include ${JSON.stringify(join(dataDir, 'devices', 'hosts'))}\nHost * !device !device-*\n  Include ~/.ssh/config /etc/ssh/ssh_config\n${process.platform === 'win32' ? '' : OFFLINE}`,
    0o600,
  );
  write(
    join(bin, 'devices'),
    devicesScript(join(dataDir, 'devices', 'list'), ssh ? device : undefined),
    0o700,
  );
  write(join(bin, 'forward'), forwardCommand(forwardSocket(dataDir), sessionId), 0o700);
  write(join(bin, 'services'), bgCommand(bgSocket(dataDir), sessionId), 0o700);
  const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  for (const name of ['ssh', 'scp', 'sftp'])
    write(
      join(bin, name),
      `#!/bin/sh\nexec ${quote(program(name))} -F ${quote(configPath)} "$@"\n`,
      0o700,
    );
  return { configPath, bin };
}
// A computer that is not online has no configuration above, and ssh would look its host name up as any other's and
// fail with a name it cannot resolve. It is told so instead: each online computer's own configuration says
// `ProxyCommand none` first, so this applies only to the ones that are not.
const OFFLINE = `Host device device-*\n  ProxyCommand sh -c 'echo "%n is not online now: the service has no connection from that computer. Run devices to list the computers that are." >&2; exit 1'\n`;
// Lists the user's computers online for the session's CLI, from the list `writeDevices` keeps.
function devicesScript(list: string, device = '') {
  const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  const program = [
    'BEGIN { FS = "\\t" }',
    '{ n++; mark = $1 == me ? ", this session\'s own computer, also reached as device" : ""',
    '  state = $4 == "ready" ? "" : ", reconnecting: a command waits up to a minute for it"',
    '  f = ""; m = split($6, fw, " ")',
    '  for (i = 1; i <= m; i++) { split(fw[i], p, ":"); f = f (i > 1 ? ", " : "") "127.0.0.1:" p[1] " (" p[2] ")" }',
    '  own = $7 == "" ? "" : " (named so by the user; its own name is \\"" $7 "\\")"',
    '  print $2 " \\"" $3 "\\"" own mark state "\\n  hosts: " $5 (f == "" ? "" : "\\n  forwards, on this server\'s loopback: " f) }',
    'END { if (!n) print "None of the user\'s computers is online." }',
  ].join('\n');
  return `#!/bin/sh\n# The user's computers online now and the host names that reach each, used as device's are.\ncat ${quote(list)} 2>/dev/null | awk -v me=${quote(device)} ${quote(program)}\n`;
}

// A computer online as the service calls it (see device-names.ts): `hostname` the name it gives itself, where the user
// named it otherwise, and `host` the host name it was given once (`deviceHost`).
export type OnlineDevice = {
  id: string;
  name: string;
  hostname?: string;
  host: string;
  platform: DevicePlatform;
  ready: boolean;
  door: Door;
};
// What every session's `ssh` and `devices` read of the user's computers online: `hosts`, the configuration that
// reaches each by its door under its host name, and `list`, a line for each. Rewritten whenever one comes, goes or
// changes, so that neither a session's configuration nor its prompt changes with them.
export function writeDevices(dataDir: string, devices: OnlineDevice[]) {
  const directory = join(dataDir, 'devices');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const config: string[] = [];
  const list: string[] = [];
  const system = { win32: 'Windows', darwin: 'macOS', linux: 'Linux' };
  const plain = (text: string) => text.replace(/[\t\r\n"]+/g, ' ');
  for (const device of devices) {
    const name = device.host;
    const hosts = device.door.hosts(name);
    if (!hosts) continue;
    config.push(hosts.config);
    // The forwards that listen, as port:ID, after the host names where there are any.
    const forwards = device.door.forwards().map(({ id, port }) => `${port}:${id}`);
    list.push(
      [
        device.id,
        system[device.platform],
        plain(device.name),
        device.ready ? 'ready' : 'away',
        [name, ...hosts.shells.map((shell) => `${name}-${shell}`)].join(' '),
        // The forwards, then the name the computer gives itself where the user named it otherwise: each only
        // where there is one or one after it.
        ...(forwards.length || device.hostname ? [forwards.join(' ')] : []),
        ...(device.hostname ? [plain(device.hostname)] : []),
      ].join('\t'),
    );
  }
  const write = (file: string, text: string) => {
    const next = join(directory, `${file}.${randomBytes(6).toString('hex')}`);
    writeFileSync(next, text, { mode: 0o600 });
    renameSync(next, join(directory, file));
  };
  write('hosts', config.join(''));
  write('list', list.map((line) => `${line}\n`).join(''));
}

// The program on this service's PATH, which a session's own come before.
export function program(name: string) {
  for (const directory of (process.env.PATH ?? '').split(delimiter))
    if (directory && existsSync(join(directory, name))) return join(directory, name);
  return join('/usr/bin', name);
}

// What the device runs for the host `device-pwsh`: a PowerShell script read whole from standard input. The
// script never goes through a command line — cmd.exe stops at 8191 characters and has quoting rules of its own
// — so it is plain text of any length, UTF-8 in and out; errors come back as plain text and its exit code is
// kept. PowerShell's own `-Command -` and `-File -` take standard input a line at a time, as if typed, and
// lose a block that spans lines; hence reading it all first. The device's SSH service names its PowerShell in
// a variable. The command holds no quote characters inside the ones around it, so cmd.exe passes it whole.
// This way of sending scripts came with #31 (chokhung588-cell), which had the model write the command out.
// On Windows, `ccdt` is installed as `ccdt.cmd`, whose cmd.exe `%*` silently truncates arguments at the first newline
// (and caps command lines at 8191 characters). When `ccdt` on PATH resolves to a packaged `ccdt.cmd` beside its own
// `node.exe` and `ccdt.mjs`, invoke `node.exe ccdt.mjs` directly inside `device-pwsh` so multi-line arguments, piped
// input and `$LASTEXITCODE` stay intact without touching ExecutionPolicy or leaking variables into the user's script.
// Contains neither `"` nor `'` so cmd.exe passes `-Command "..."` whole.
const CCDT_PWSH_SHIM =
  '&{if(($c=Get-Command ccdt -CommandType Application -ErrorAction SilentlyContinue|Select-Object -First 1)-and($c.Name -eq(Write-Output ccdt.cmd))){' +
  '$d=Split-Path -LiteralPath $c.Source;$n=Join-Path $d node.exe;$m=Join-Path $d ccdt.mjs;' +
  'if((Test-Path -LiteralPath $n)-and(Test-Path -LiteralPath $m)){' +
  'Set-Item Function:global:ccdt ({if($MyInvocation.ExpectingInput){$input|& $n $m @args}else{& $n $m @args}}.GetNewClosure())}}};';
const SCRIPT_FROM_STDIN =
  '[Console]::InputEncoding=[Text.UTF8Encoding]::new($false);[Console]::OutputEncoding=[Console]::InputEncoding;' +
  '$PSStyle.OutputRendering=[Management.Automation.OutputRendering]::PlainText;' +
  CCDT_PWSH_SHIM +
  '$s=[Console]::In.ReadToEnd();' +
  '$global:LASTEXITCODE=$null;& ([scriptblock]::Create($s));if($null -ne $LASTEXITCODE){exit $LASTEXITCODE};exit [int](-not $?)';
const PWSH_COMMAND = `"%CC_DESK_TUNNEL_PWSH%" -NoLogo -NoProfile -NonInteractive -Command "${SCRIPT_FROM_STDIN}"`;
// For `device-bash`: Git Bash reads its standard input as a script by itself and leaves with the status of its last
// command. The console the commands of the SSH service share, one without a window, is first switched to UTF-8, as
// setting [Console]::OutputEncoding does in PowerShell: Windows programs a script runs, cmd.exe and ping among them,
// write in its code page, which is otherwise the system's, GBK on a Chinese Windows. The device names its Git Bash in
// a variable as it does its PowerShell.
const BASH_COMMAND = 'chcp.com 65001 >nul & "%CC_DESK_TUNNEL_BASH%" -s';
// The same on a device with a POSIX shell: the user's own, which the device's SSH service names in a variable
// as well.
const POSIX_COMMAND = 'exec "$CC_DESK_TUNNEL_SHELL" -s';
export const shellCommand = (device: DevicePlatform, shell: DeviceShell) =>
  device !== 'win32' ? POSIX_COMMAND : shell === 'bash' ? BASH_COMMAND : PWSH_COMMAND;
// The shells a device's SSH service says it has that its system can have: Git Bash and PowerShell on Windows, the
// user's own shell elsewhere. The one Windows always has comes first.
export function shellsOf(device: DevicePlatform, said: DeviceShell[]) {
  const shells = [...new Set(said)].filter((shell) =>
    device === 'win32' ? shell !== 'zsh' : shell !== 'pwsh',
  );
  if (device === 'win32') return ['pwsh' as const, ...shells.filter((shell) => shell === 'bash')];
  return shells.length ? shells.slice(0, 1) : [systemShell(device)];
}

// What the device or `ssh` said when a probe failed, in a few hundred characters: the shell's own error, a
// refused sign-in or a connection that broke. A Windows device writes in the code page of its system, which on a
// Chinese one is GBK; text that is not UTF-8 is read as that.
export function probeOutput(output: Buffer) {
  let text = output.toString('utf8');
  if (text.includes('\uFFFD')) text = new TextDecoder('gb18030').decode(output);
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(0, 4)
    .join(' ')
    .slice(0, 300);
}
// A probe that got no ready answer; the message is what the device or `ssh` said instead.
// What the device answered, or what it did not: outside text as it is, else words of the service.
export class ProbeFailure extends Error {
  words: Words;
  constructor(words: Words) {
    super(textOf(words));
    this.words = words;
  }
}
// Runs a script the way the system prompt tells Claude to, in the shell of `host`. A failure says what went wrong.
export function sshProbe(configPath: string, host: string) {
  return new Promise<void>((resolve, reject) => {
    const child = execFile(
      'ssh',
      ['-F', configPath, host],
      { timeout: 20000, maxBuffer: 65536, encoding: 'buffer' },
      (error, stdout, stderr) => {
        if (!error && stdout.toString('utf8').includes('CC_DESK_TUNNEL_SSH_READY'))
          return resolve();
        const said = probeOutput(Buffer.concat([stderr, stdout]));
        reject(
          new ProbeFailure(
            error?.killed
              ? phrase('service:probe.noAnswer')
              : said ||
                  (error
                    ? phrase('service:probe.noOutputCode', { code: String(error.code) })
                    : phrase('service:probe.noOutput')),
          ),
        );
      },
    );
    child.stdin?.on('error', () => {});
    // `echo` is a command of PowerShell and of the POSIX shells alike.
    child.stdin?.end('echo CC_DESK_TUNNEL_SSH_READY\n');
  });
}
// Where the commands of one device share an SSH connection, or nothing when they cannot: the `ssh` of Windows,
// which tests run this service with, has no connection sharing, and the path of a Unix socket is limited to
// 108 bytes, of which `ssh` takes 17 for the name it binds under before renaming.
export function sharedConnectionPath(directory: string, platform = process.platform) {
  const path = join(directory, 'mux');
  return platform !== 'win32' && Buffer.byteLength(path) <= 88 ? path : undefined;
}
export function sshConfig(
  directory: string,
  port: number,
  username: string,
  hostPublicKey: string,
  platform = process.platform,
  // Longer where a connection may first wait for the device to come back: see `Door`.
  connectSeconds = 15,
  // The system of the device and its shells, which decide what its scripts are run by.
  device: DevicePlatform = 'win32',
  shells: DeviceShell[] = [systemShell(device)],
  // The host name of the device, its shells' being this with theirs after it.
  name = 'device',
) {
  if (directory.includes('\n') || directory.includes('"'))
    throw new Error('Unsupported data directory');
  const shared = sharedConnectionPath(directory, platform);
  return {
    knownHosts: `[127.0.0.1]:${port} ${hostPublicKey}\n`,
    config: [
      // The same computer under a name for each of its shells, which takes a script in that shell instead of a
      // command. `ssh` reads % in this option as its own, so the device's variables are written with two.
      ...shells.flatMap((shell) => [
        `Host ${name}-${shell}`,
        `  RemoteCommand ${shellCommand(device, shell).replaceAll('%', '%%')}`,
        '  RequestTTY no',
      ]),
      `Host ${name} ${shells.map((shell) => `${name}-${shell}`).join(' ')}`,
      '  HostName 127.0.0.1',
      // Taken before the fallback a session's configuration ends with, for a computer that is not online.
      '  ProxyCommand none',
      `  Port ${port}`,
      `  User ${JSON.stringify(username)}`,
      `  IdentityFile "${join(directory, 'identity')}"`,
      `  UserKnownHostsFile "${join(directory, 'known_hosts')}"`,
      '  IdentitiesOnly yes',
      '  BatchMode yes',
      '  StrictHostKeyChecking yes',
      // The local port answers at once; this is the time the device has to open the channel behind it and
      // its SSH service to greet, which is a few round trips to the device.
      `  ConnectTimeout ${connectSeconds}`,
      '  ServerAliveInterval 10',
      '  ServerAliveCountMax 2',
      '  ForwardAgent no',
      '  ClearAllForwardings yes',
      // Signing in costs several round trips to the device, which a command would otherwise pay each time.
      // The first command opens a connection that the following ones run over, and that stays for a while
      // after the last; it ends with the tunnel, whose close cuts it.
      ...(shared
        ? ['  ControlMaster auto', `  ControlPath "${shared}"`, '  ControlPersist 600']
        : []),
      '',
    ].join('\n'),
  };
}

// One TCP connection joined to the CONNECT stream opened for it, as RFC 9113 §8.5 says: its bytes both ways, its
// end (FIN) as the stream's end (END_STREAM) and the reverse, each way on its own, and a reset either way as a
// reset (RST_STREAM, RST). The socket was accepted paused; nothing is read from it before the device answers that
// its target is connected. HTTP/2 keeps the order, the ends and the flow control; nothing here buffers or frames.
function forward(socket: Socket, stream: ClientHttp2Stream, immediateClose = false) {
  let joined = false;
  const reset = () => {
    if (!socket.destroyed) socket.resetAndDestroy();
  };
  stream.on('response', (headers) => {
    if (headers[':status'] !== 200) return void stream.close();
    joined = true;
    socket.pipe(stream);
    stream.pipe(socket);
    socket.resume();
  });
  stream.on('error', () => {});
  // A stream over before both ways ended in order was refused, reset, or lost with its carrier: the connection is
  // reset, as a refused or reset target would reset it.
  stream.on('close', () => {
    if (!joined || stream.rstCode !== http2.constants.NGHTTP2_NO_ERROR || !stream.readableEnded)
      reset();
  });
  // Node's `close(code)` would end the stream in order before resetting it; `destroy` resets it straight away.
  socket.on('error', (error) => stream.destroy(error));
  // Once the connection here is over, whatever is still on its way has nowhere to go: a stream that does not end
  // as well is cut after a while. For HTTP/MCP (`immediateClose`), closing the client socket is how request
  // cancellation and SSE disconnect are signalled, so reset the stream right away rather than waiting `CLOSING_MS`.
  socket.once('close', () => {
    if (stream.closed) return;
    if (immediateClose) return void stream.destroy();
    const cut = setTimeout(() => stream.destroy(), CLOSING_MS);
    stream.once('close', () => clearTimeout(cut));
  });
}

// The execution channel of one connected device. `ssh` on this machine connects to a loopback port here. The
// device keeps one connection to the service open for the channel, its carrier (`tunnelCarrierSchema`): an
// HTTP/2 connection in which each SSH connection is one CONNECT stream to the device's SSH service. The SSH
// protocol is not read: authentication, encryption and its own flow control stay between `ssh` and the device.
export class Tunnel {
  directory: string;
  id: string;
  port = 0;
  ssh?: SshConnection;
  controller = new AbortController();
  closePromise?: Promise<void>;
  // What the device registered with, once its SSH service answered through this tunnel.
  credentials?: TunnelCredentials;
  platform: DevicePlatform = 'win32';
  shells: DeviceShell[] = ['pwsh'];
  // Enabled local MCP servers last reported by the device over `mcp.offer`.
  mcps: McpServerSummary[] = [];
  // Client-held background services last reported by the device over `bg.offer`.
  bg: BgServiceSummary[] = [];
  private secret = randomBytes(32).toString('base64url');
  private pairMs: number;
  private probe: NonNullable<TunnelOptions['probe']>;
  private listener?: Server;
  private carrier?: { socket: WebSocket; session: ClientHttp2Session };
  // Connections waiting for a carrier, with where they go, and those joined to a stream: SSH's, local MCP's,
  // and the user forwards' each keep an independent budget so none can crowd out another.
  private waiting = new Map<Socket, { timer: NodeJS.Timeout; target: string }>();
  private streams = new Set<Socket>();
  private mcpStreams = new Set<Socket>();
  private forwarded = new Set<Socket>();
  // The device's forwards: a listener on the loopback for each, whose connections go to it over the carrier.
  private forwards = new Map<string, { port: number; listener: Server }>();
  private offering: Promise<unknown> = Promise.resolve();
  private unexpectedClose: () => void;
  constructor(options: TunnelOptions, dataDir: string, id: string, unexpectedClose: () => void) {
    this.id = id;
    this.directory = join(dataDir, 'connections', id);
    this.pairMs = options.pairMs ?? 10000;
    this.probe = options.probe ?? sshProbe;
    this.unexpectedClose = unexpectedClose;
  }
  async start(): Promise<Extract<ServerMessage, { type: 'tunnel.offer' }>> {
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    // Nothing is read from an SSH connection until its stream is there to take it. Each way of it ends on its own
    // (`allowHalfOpen`): the end of what `ssh` sends does not end what the device sends back.
    const listener = createServer({ pauseOnConnect: true, allowHalfOpen: true }, (socket) =>
      this.carry(socket),
    );
    this.listener = listener;
    await new Promise<void>((resolve, reject) => {
      listener.once('error', reject);
      listener.listen(0, '127.0.0.1', () => {
        listener.off('error', reject);
        resolve();
      });
    });
    listener.on('error', () => {
      if (!this.controller.signal.aborted) this.unexpectedClose();
    });
    if (this.controller.signal.aborted) throw new Error('Tunnel closed');
    this.port = (listener.address() as AddressInfo).port;
    return { type: 'tunnel.offer', connectionId: this.id, secret: this.secret };
  }
  matches(secret: string) {
    const digest = (value: string) => createHash('sha256').update(value).digest();
    return timingSafeEqual(digest(secret), digest(this.secret));
  }
  private bucket(target: string) {
    if (target === TUNNEL_TARGETS.ssh) return this.streams;
    if (target === TUNNEL_TARGETS.mcp) return this.mcpStreams;
    return this.forwarded;
  }
  // Takes one connection, paused, onto the carrier, to the device's SSH service, built-in MCP hub, or one of
  // its forwards (`target`); while there is no carrier it waits for one, for `pairMs`.
  carry(socket: Socket, target: string = TUNNEL_TARGETS.ssh) {
    socket.on('error', () => socket.destroy());
    const open = this.bucket(target);
    if (this.controller.signal.aborted || open.size >= MAX_CHANNELS) {
      socket.destroy();
      return;
    }
    if (this.carrier) return this.open(socket, target);
    if (this.waiting.size >= MAX_WAITING) {
      socket.destroy();
      return;
    }
    const timer = setTimeout(() => socket.destroy(), this.pairMs);
    this.waiting.set(socket, { timer, target });
    socket.once('close', () => {
      clearTimeout(timer);
      this.waiting.delete(socket);
    });
  }
  private open(socket: Socket, target: string) {
    const open = this.bucket(target);
    open.add(socket);
    socket.once('close', () => open.delete(socket));
    let stream: ClientHttp2Stream;
    try {
      stream = this.carrier!.session.request({
        ':method': 'CONNECT',
        ':authority': target,
      });
    } catch {
      socket.destroy();
      return;
    }
    forward(socket, stream, target === TUNNEL_TARGETS.mcp);
  }
  // Takes the connection the device opened to carry its channel, in place of any before it. Its frames are read
  // from now on, in this same tick, so that none is missed. False once the tunnel has ended.
  attachCarrier(socket: WebSocket) {
    if (this.controller.signal.aborted) return false;
    this.carrier?.socket.terminate();
    const duplex = createWebSocketStream(socket);
    duplex.on('error', () => socket.terminate());
    const session = http2.connect('http://device.invalid', {
      createConnection: () => duplex,
      settings: { initialWindowSize: TUNNEL_WINDOWS.stream, enablePush: false },
    });
    session.on('error', () => socket.terminate());
    session.once('connect', () => session.setLocalWindowSize(TUNNEL_WINDOWS.connection));
    const carrier = { socket, session };
    this.carrier = carrier;
    // The service asks every connection for a sign of life, this one too, and ends it after two missed answers.
    socket.once('close', () => {
      if (this.carrier === carrier) this.carrier = undefined;
      session.destroy();
    });
    for (const [waiting, { timer, target }] of this.waiting) {
      clearTimeout(timer);
      this.waiting.delete(waiting);
      this.open(waiting, target);
    }
    return true;
  }
  // The forwards that listen now, by ID and port.
  listening() {
    return [...this.forwards].map(([id, { port }]) => ({ id, port }));
  }
  // The device's forwards from now on, the whole list (`forward.offer`): a listener on the loopback opens for each
  // one added, and closes for each one gone or moved to another port; connections already made through it go on.
  // Offers are taken one after another. Resolves to how each stands, for `forward.state`.
  offer(forwards: ForwardOffer['forwards']) {
    const next = this.offering.then(() => this.applyOffer(forwards));
    this.offering = next.catch(() => {});
    return next;
  }
  private async applyOffer(forwards: ForwardOffer['forwards']) {
    const wanted = new Map(forwards.map(({ id, port }) => [id, port]));
    for (const [id, { port, listener }] of this.forwards)
      if (wanted.get(id) !== port) {
        listener.close();
        this.forwards.delete(id);
      }
    const states: { id: string; port: number; state: 'open' | 'taken' | 'failed' }[] = [];
    for (const [id, port] of wanted) {
      if (this.controller.signal.aborted) break;
      if (this.forwards.has(id)) {
        states.push({ id, port, state: 'open' });
        continue;
      }
      const listener = createServer({ pauseOnConnect: true, allowHalfOpen: true }, (socket) =>
        this.carry(socket, forwardTarget(id)),
      );
      try {
        await new Promise<void>((resolve, reject) => {
          listener.once('error', reject);
          listener.listen(port, '127.0.0.1', () => {
            listener.off('error', reject);
            resolve();
          });
        });
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        states.push({ id, port, state: code === 'EADDRINUSE' ? 'taken' : 'failed' });
        continue;
      }
      listener.on('error', () => {});
      if (this.controller.signal.aborted) {
        listener.close();
        break;
      }
      this.forwards.set(id, { port, listener });
      states.push({ id, port, state: 'open' });
    }
    return states;
  }
  async accept(credentials: TunnelCredentials, platform: DevicePlatform = 'win32') {
    if (this.ssh || credentials.connectionId !== this.id || this.controller.signal.aborted)
      throw new Error('Inactive SSH registration');
    this.platform = platform;
    this.shells = shellsOf(platform, credentials.shells);
    const files = sshConfig(
      this.directory,
      this.port,
      credentials.username,
      credentials.hostPublicKey,
      process.platform,
      15,
      platform,
      this.shells,
    );
    const configPath = join(this.directory, 'ssh_config');
    writeFileSync(join(this.directory, 'identity'), credentials.privateKey, { mode: 0o600 });
    writeFileSync(join(this.directory, 'known_hosts'), files.knownHosts, { mode: 0o600 });
    writeFileSync(configPath, files.config, { mode: 0o600 });
    let failure: unknown;
    for (let attempt = 0; attempt < 20; attempt++) {
      if (this.controller.signal.aborted) throw new Error('Tunnel closed');
      try {
        await this.probe(configPath, `device-${this.shells[0]}`);
        if (this.controller.signal.aborted) throw new Error('Tunnel closed');
        this.ssh = { configPath };
        this.credentials = credentials;
        return;
      } catch (error) {
        failure = error;
        await delay(300, undefined, { signal: this.controller.signal });
      }
    }
    // The last answer, which the device would give again.
    throw failure instanceof Error ? failure : new Error('Device SSH readiness timed out');
  }
  // Every SSH connection ends with the tunnel: those still waiting and those in use.
  close() {
    if (this.closePromise) return this.closePromise;
    this.controller.abort();
    this.closePromise = (async () => {
      const listener = this.listener;
      const closed = listener?.listening
        ? new Promise<void>((resolve) => listener.close(() => resolve()))
        : undefined;
      for (const { listener } of this.forwards.values()) listener.close();
      this.forwards.clear();
      this.mcps = [];
      this.bg = [];
      for (const socket of this.waiting.keys()) socket.destroy();
      for (const socket of this.streams) socket.destroy();
      for (const socket of this.mcpStreams) socket.destroy();
      for (const socket of this.forwarded) socket.destroy();
      this.carrier?.socket.terminate();
      this.carrier?.session.destroy();
      await closed;
      this.ssh = undefined;
      rmSync(this.directory, { recursive: true, force: true });
    })();
    return this.closePromise;
  }
}

// Where the commands of one device go, whichever of its connections is there to carry them. A connection's
// tunnel has its own port; the door keeps one port and one configuration for the device and hands every SSH
// connection to the tunnel in use. A session's SSH configuration points here, so a reconnect changes nothing a
// running CLI or its prompt names. The keys in this directory are those of the tunnel in use: the device's program
// keeps them for its later connections while it runs, so that a command held below signs in with what it read.
//
// While the device is away the door still answers. An SSH connection made then is held, unread, until a
// tunnel is there or `holdMs` has passed: a command Claude starts during a short outage is late, not failed.
// One that was running when the connection broke is lost with it — SSH cannot be taken up again.
export class Door {
  directory: string;
  ssh?: SshConnection;
  // Fixed loopback port forwarding to the device's built-in MCP hub (`TUNNEL_TARGETS.mcp`). Stays constant
  // across reconnects so long-lived terminal sessions keep working without rewriting `--mcp-config`.
  mcpPort = 0;
  // The same configuration and keys for the file panel, whose SSH runs as the service, unconfined, in a directory
  // Claude Code and the plugins cannot reach: the one above is theirs to change, and an SSH configuration can name
  // commands to run.
  files?: SshConnection;
  private filesDirectory: string;
  private port = 0;
  private holdMs: number;
  private mcpHoldMs: number;
  private listener?: Server;
  private mcpListener?: Server;
  private tunnel?: Tunnel;
  // What the configuration was last written with, for `hosts`.
  private reach?: {
    username: string;
    hostPublicKey: string;
    platform: DevicePlatform;
    shells: DeviceShell[];
  };
  private held = new Map<Socket, NodeJS.Timeout>();
  private heldMcp = new Map<Socket, NodeJS.Timeout>();
  // Every connection taken here and not over yet, held or handed to a tunnel: a closed door ends them all, as a
  // connection whose other end stays open would otherwise keep the listener from closing.
  private taken = new Set<Socket>();
  private closed = false;
  constructor(options: TunnelOptions, dataDir: string, device: string) {
    this.directory = join(dataDir, 'devices', device);
    this.filesDirectory = join(dataDir, DEVICE_FILES, device);
    this.holdMs = options.holdMs ?? 60000;
    this.mcpHoldMs = options.mcpHoldMs ?? 5000;
  }
  async start() {
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const listen = (allowHalfOpen: boolean, handler: (socket: Socket) => void) =>
      new Promise<Server>((resolve, reject) => {
        const server = createServer({ pauseOnConnect: true, allowHalfOpen }, handler);
        server.once('error', reject);
        server.listen(0, '127.0.0.1', () => {
          server.off('error', reject);
          server.on('error', () => {});
          resolve(server);
        });
      });
    const listener = await listen(true, (socket) => this.incoming(socket));
    this.listener = listener;
    this.port = (listener.address() as AddressInfo).port;
    try {
      // MCP traffic is HTTP/1.1, which does not use TCP half-close: closing the client socket on abort or
      // disconnect must close the server-side socket promptly so cancellation reaches the device's MCP hub.
      const mcpListener = await listen(false, (socket) => this.incomingMcp(socket));
      this.mcpListener = mcpListener;
      this.mcpPort = (mcpListener.address() as AddressInfo).port;
    } catch (error) {
      await new Promise<void>((resolve) => listener.close(() => resolve()));
      this.listener = undefined;
      this.port = 0;
      throw error;
    }
  }
  private incoming(socket: Socket) {
    this.taken.add(socket);
    socket.once('close', () => this.taken.delete(socket));
    if (this.closed) socket.destroy();
    else if (this.tunnel) this.tunnel.carry(socket);
    else if (this.held.size >= MAX_WAITING) socket.destroy();
    else {
      socket.on('error', () => socket.destroy());
      this.held.set(
        socket,
        setTimeout(() => socket.destroy(), this.holdMs),
      );
      socket.once('close', () => {
        clearTimeout(this.held.get(socket));
        this.held.delete(socket);
      });
    }
  }
  // MCP requests during a brief disconnect wait up to `mcpHoldMs` (short, 5 s by default) so transient
  // network drops heal transparently while offline devices fail fast instead of hanging the CLI.
  private incomingMcp(socket: Socket) {
    this.taken.add(socket);
    socket.once('close', () => this.taken.delete(socket));
    if (this.closed) socket.destroy();
    else if (this.tunnel) this.tunnel.carry(socket, TUNNEL_TARGETS.mcp);
    else if (this.heldMcp.size >= MAX_WAITING) socket.destroy();
    else {
      socket.on('error', () => socket.destroy());
      this.heldMcp.set(
        socket,
        setTimeout(() => socket.destroy(), this.mcpHoldMs),
      );
      socket.once('close', () => {
        clearTimeout(this.heldMcp.get(socket));
        this.heldMcp.delete(socket);
      });
    }
  }
  // The tunnel that carries the device's commands from now on, or none while the device is away. Its keys
  // replace the ones here; SSH connections that were waiting go to it.
  use(tunnel: Tunnel | undefined) {
    if (this.closed || tunnel === this.tunnel) return;
    this.tunnel = tunnel;
    if (!tunnel?.credentials) return;
    const { username, hostPublicKey, privateKey } = tunnel.credentials;
    this.reach = { username, hostPublicKey, platform: tunnel.platform, shells: tunnel.shells };
    const write = (directory: string) => {
      mkdirSync(directory, { recursive: true, mode: 0o700 });
      const files = sshConfig(
        directory,
        this.port,
        username,
        hostPublicKey,
        process.platform,
        Math.ceil(this.holdMs / 1000) + 15,
        tunnel.platform,
        tunnel.shells,
      );
      for (const [name, text] of [
        ['identity', privateKey],
        ['known_hosts', files.knownHosts],
        ['ssh_config', files.config],
      ] as const) {
        const next = join(directory, `${name}.${randomBytes(6).toString('hex')}`);
        writeFileSync(next, text, { mode: 0o600 });
        renameSync(next, join(directory, name));
      }
      return { configPath: join(directory, 'ssh_config') };
    };
    this.ssh = write(this.directory);
    this.files = write(this.filesDirectory);
    for (const [socket, timer] of this.held) {
      clearTimeout(timer);
      this.held.delete(socket);
      tunnel.carry(socket);
    }
    for (const [socket, timer] of this.heldMcp) {
      clearTimeout(timer);
      this.heldMcp.delete(socket);
      tunnel.carry(socket, TUNNEL_TARGETS.mcp);
    }
  }
  // The configuration that reaches the device by this door under another host name, for the sessions of the
  // user's other computers; none before it was first ready.
  hosts(name: string) {
    if (!this.reach || this.closed) return undefined;
    const { username, hostPublicKey, platform, shells } = this.reach;
    const files = sshConfig(
      this.directory,
      this.port,
      username,
      hostPublicKey,
      process.platform,
      Math.ceil(this.holdMs / 1000) + 15,
      platform,
      shells,
      name,
    );
    return { config: files.config, shells };
  }
  uses(tunnel: Tunnel | undefined) {
    return this.tunnel === tunnel;
  }
  // The device's forwards that listen now, through the tunnel it uses.
  forwards() {
    return this.tunnel?.listening() ?? [];
  }
  // The device's enabled local MCP servers, as reported by the tunnel it uses.
  mcps(): McpServerSummary[] {
    return this.tunnel?.mcps ?? [];
  }
  // Whether a carrier is in use, through which ACP session MCP routes reach the local hub.
  get sessionMcp() {
    return Boolean(this.tunnel);
  }
  // Whether a command reaches the device now, rather than waiting for it to come back.
  get ready() {
    return !!this.tunnel?.ssh;
  }
  async close() {
    if (this.closed) return;
    this.closed = true;
    this.tunnel = undefined;
    const closeListener = (server?: Server) =>
      server?.listening ? new Promise<void>((resolve) => server.close(() => resolve())) : undefined;
    const closed = Promise.all([closeListener(this.listener), closeListener(this.mcpListener)]);
    for (const timer of this.held.values()) clearTimeout(timer);
    this.held.clear();
    for (const timer of this.heldMcp.values()) clearTimeout(timer);
    this.heldMcp.clear();
    for (const socket of this.taken) socket.destroy();
    await closed;
    rmSync(this.directory, { recursive: true, force: true });
    rmSync(this.filesDirectory, { recursive: true, force: true });
  }
}
