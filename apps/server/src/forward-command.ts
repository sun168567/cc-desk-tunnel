// How Claude asks for a forward on one of the user's computers (docs/research/port-forwarding.md): `forward`, a
// command on every session's PATH beside `devices` (see `sessionSsh`), hands the request to the service through a
// socket in the data directory, which sessions may reach (confinement.ts), and the service puts it to the user in
// the desktop client of that computer. The user's answer, and whether the forward then listens, comes back the same
// way. Nothing is forwarded without it: the request carries no authority of its own.
//
// This file is both: the service's end of the socket (`listenForwardRequests`), and the command, which Node runs as
// it is. The command imports nothing beyond Node, so that it starts at once.
import { createHash } from 'node:crypto';
import { mkdirSync, rmSync, realpathSync } from 'node:fs';
import { createConnection, createServer } from 'node:net';
import type { Server, Socket } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Where the service takes requests: a socket among the doors of the user's computers, or a named pipe on Windows,
// where the service only runs under test.
export function forwardSocket(dataDir: string) {
  return process.platform === 'win32'
    ? `\\\\.\\pipe\\cc-desk-tunnel-forward-${createHash('sha256').update(dataDir).digest('hex').slice(0, 16)}`
    : join(dataDir, 'devices', 'forward.sock');
}

// What a request asks: `session`, the session's ID, and `device`, a host name `devices` lists, or none for the
// session's own computer.
export type AskedForward = {
  session: string;
  device?: string;
  port: number;
  target: string;
  name: string;
};
// How a request ended, with the computer's name where one was found.
export type ForwardOutcome = {
  outcome:
    | 'open'
    | 'pending'
    | 'taken'
    | 'failed'
    | 'declined'
    | 'timeout'
    | 'offline'
    | 'unasked'
    | 'busy'
    | 'unknown'
    | 'own'
    | 'used'
    | 'invalid';
  name?: string;
};
// Whether a port on the loopback is free now, for a forward asked for to listen on.
export function portFree(port: number) {
  return new Promise<boolean>((resolve) => {
    const probe = createServer();
    probe.once('error', () => resolve(false));
    probe.listen(port, '127.0.0.1', () => probe.close(() => resolve(true)));
  });
}
// How long the user has to answer, said in the command's message as well.
export const ANSWER_MS = 5 * 60_000;

// Takes requests, one per connection: a line of JSON in, lines of JSON out, `{"asking": <name>}` once the request is
// with the user and then its outcome. A connection that closes first withdraws its request (`signal`).
export async function listenForwardRequests(
  path: string,
  ask: (
    request: unknown,
    asking: (name: string) => void,
    signal: AbortSignal,
  ) => Promise<ForwardOutcome>,
) {
  if (process.platform !== 'win32') {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    rmSync(path, { force: true });
  }
  const server: Server = createServer((socket: Socket) => {
    const controller = new AbortController();
    let text = '';
    let asked = false;
    socket.setEncoding('utf8');
    socket.on('error', () => socket.destroy());
    socket.on('close', () => controller.abort());
    socket.on('data', (chunk: string) => {
      text += chunk;
      if (asked) return;
      if (text.length > 4096) {
        socket.destroy();
        return;
      }
      const end = text.indexOf('\n');
      if (end < 0) return;
      asked = true;
      let request: unknown;
      try {
        request = JSON.parse(text.slice(0, end));
      } catch {
        request = undefined;
      }
      const say = (value: object) => {
        if (!socket.destroyed) socket.write(`${JSON.stringify(value)}\n`);
      };
      ask(request, (name) => say({ asking: name }), controller.signal).then(
        (outcome) => {
          say(outcome);
          socket.end();
        },
        () => socket.destroy(),
      );
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(path, () => {
      server.off('error', reject);
      resolve();
    });
  });
  server.on('error', () => {});
  return {
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        if (process.platform !== 'win32') rmSync(path, { force: true });
      }),
  };
}

// The command as a session's PATH has it.
export function forwardCommand(path: string, session: string) {
  const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  return `#!/bin/sh\n# Asks the user to forward a port of this server to one of their computers; forward with nothing after it tells how.\nexec ${[process.execPath, fileURLToPath(import.meta.url), path, session].map(quote).join(' ')} "$@"\n`;
}

const USAGE = `Usage: forward [--device <host>] <port> <host:port> [<name>]

Asks the user to forward 127.0.0.1:<port> on this server (1024-65535) to <host:port> as one of their computers
reaches it: its own loopback, such as 127.0.0.1:3000, or an address of its network. The user answers in the desktop
client on that computer, within 5 minutes; nothing is forwarded unless they agree. The device by default, or the
computer --device names by a host name devices lists. devices lists the forwards that listen now.
`;

const said: Record<ForwardOutcome['outcome'], (request: AskedForward, name: string) => string> = {
  open: ({ port, target }, name) =>
    `Approved: 127.0.0.1:${port} on this server now reaches ${target} on ${name}.`,
  pending: ({ port }, name) =>
    `Approved, but 127.0.0.1:${port} does not listen yet: ${name} may be reconnecting. Run devices in a moment to check.`,
  taken: ({ port }) =>
    `Approved, but port ${port} on this server was taken meanwhile. Tell the user; they can change the port in the desktop client's settings.`,
  failed: ({ port }) =>
    `Approved, but port ${port} could not be listened on. Tell the user; they can change it in the desktop client's settings.`,
  declined: () => 'The user declined. Do not ask again unless they say so.',
  timeout: () => 'No answer from the user within 5 minutes.',
  offline: (_request, name) => `${name} is not online.`,
  unasked: (_request, name) =>
    `${name} has no desktop client open to ask the user. They can add the forward themselves, in the desktop client's settings or with ccdt forward add in a terminal there.`,
  busy: (_request, name) =>
    `Another forward request waits for the user on ${name}. Try again once it is answered.`,
  unknown: ({ device }) => `No computer online is reached as ${device}. Run devices to see them.`,
  own: () =>
    'This session has no computer of its own: name one with --device <host>, a host name devices lists.',
  used: ({ port }) =>
    `Port ${port} is in use on this server already. Ask for another, or use the forward that has it (devices lists them).`,
  invalid: () => USAGE.trimEnd(),
};

function parse(args: string[]) {
  const rest: string[] = [];
  let device: string | undefined;
  for (let index = 0; index < args.length; index++)
    if (args[index] === '--device') device = args[++index];
    else if (args[index].startsWith('--device=')) device = args[index].slice(9);
    else rest.push(args[index]);
  const [port, target, ...name] = rest;
  if (!port || !target || (device !== undefined && !device) || !/^\d{1,5}$/.test(port))
    return undefined;
  return { device, port: Number(port), target, name: name.join(' ') };
}

function main([path, session, ...args]: string[]) {
  const asked = parse(args);
  if (!asked) {
    process.stderr.write(USAGE);
    process.exitCode = 2;
    return;
  }
  const request: AskedForward = { session, ...asked };
  const socket = createConnection(path);
  let text = '';
  let name = request.device ?? 'The device';
  let ended = false;
  socket.setEncoding('utf8');
  socket.on('connect', () => socket.write(`${JSON.stringify(request)}\n`));
  socket.on('data', (chunk: string) => {
    text += chunk;
    let end;
    while ((end = text.indexOf('\n')) >= 0) {
      const line = text.slice(0, end);
      text = text.slice(end + 1);
      let value: { asking?: string } & Partial<ForwardOutcome>;
      try {
        value = JSON.parse(line);
      } catch {
        continue;
      }
      if (value.asking) {
        name = value.asking;
        process.stderr.write(`Waiting for the user to answer on ${name} (up to 5 minutes)...\n`);
      } else if (value.outcome && said[value.outcome]) {
        ended = true;
        name = value.name ?? name;
        const words = said[value.outcome](request, name);
        if (value.outcome === 'open' || value.outcome === 'pending')
          process.stdout.write(`${words}\n`);
        else {
          process.stderr.write(`${words}\n`);
          process.exitCode = value.outcome === 'invalid' ? 2 : 1;
        }
      }
    }
  });
  socket.on('error', () => {
    if (ended) return;
    ended = true;
    process.stderr.write('The service takes no forward requests now. Try again later.\n');
    process.exitCode = 1;
  });
  socket.on('close', () => {
    if (ended) return;
    process.stderr.write('The service ended the request without an answer.\n');
    process.exitCode = 1;
  });
}

// Run directly, by a path that may go through a symbolic link (as macOS's /var does): Node names this module
// by its real path.
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href)
  main(process.argv.slice(2));
