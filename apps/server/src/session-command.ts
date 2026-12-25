// What the commands on every session's PATH that talk to the service have in common (`forward`, `services`, `sql`; see
// `sessionSsh`): a socket of the service in the data directory, among the doors of the user's computers, which
// sessions may reach (confinement.ts), a line of JSON for the request and a line for each answer, and the script that
// starts the command. Nothing here gives a request authority of its own.
//
// Each command's file is both the service's end and the command, which Node runs as it is, so this one, like them,
// imports nothing beyond Node: the command starts at once.
import { createHash } from 'node:crypto';
import { mkdirSync, realpathSync, rmSync } from 'node:fs';
import { createConnection, createServer } from 'node:net';
import type { Socket } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const MAX_ANSWER = 512 * 1024;

// Where the service takes a command's requests; a named pipe on Windows, where the service only runs under test.
export function commandSocket(dataDir: string, name: string) {
  return process.platform === 'win32'
    ? `\\\\.\\pipe\\cc-desk-tunnel-${name}-${createHash('sha256').update(dataDir).digest('hex').slice(0, 16)}`
    : join(dataDir, 'devices', `${name}.sock`);
}

// Takes requests of up to `limit` characters, one per connection: `answer` gives the last line, and `say` sends one
// before it. A connection that closes first withdraws its request (`signal`).
export async function listenRequests(
  path: string,
  limit: number,
  answer: (request: unknown, signal: AbortSignal, say: (value: object) => void) => Promise<object>,
) {
  if (process.platform !== 'win32') {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    rmSync(path, { force: true });
  }
  // The connections with no request under way: the end of the service waits for the others' answers only.
  const idle = new Set<Socket>();
  const server = createServer((socket) => {
    const controller = new AbortController();
    let text = '';
    let asked = false;
    idle.add(socket);
    socket.setEncoding('utf8');
    socket.on('error', () => socket.destroy());
    socket.on('close', () => {
      idle.delete(socket);
      controller.abort();
    });
    socket.on('data', (chunk: string) => {
      if (asked) return;
      text += chunk;
      if (text.length > limit) {
        socket.destroy();
        return;
      }
      const end = text.indexOf('\n');
      if (end < 0) return;
      asked = true;
      idle.delete(socket);
      let request: unknown;
      try {
        request = JSON.parse(text.slice(0, end));
      } catch {
        request = undefined;
      }
      const say = (value: object) => {
        if (!socket.destroyed) socket.write(`${JSON.stringify(value)}\n`);
      };
      answer(request, controller.signal, say).then(
        (last) => {
          say(last);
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
        for (const socket of idle) socket.destroy();
        if (process.platform !== 'win32') rmSync(path, { force: true });
      }),
  };
}

// The command as a session's PATH has it: `file` is the command's module, `about` a line on what it does.
export function commandScript(file: string, about: string, path: string, session: string) {
  const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  return `#!/bin/sh\n# ${about}\nexec ${[process.execPath, fileURLToPath(file), path, session].map(quote).join(' ')} "$@"\n`;
}

// Sends the command's request and hands each line of the answer to `heard`, `undefined` for one that cannot be read,
// until it says that one was the last. `closed` and `unanswered` are what the user of the command is told when the
// service takes no requests, and when it ends the request without an answer.
export function askService(
  path: string,
  request: object,
  heard: (value: unknown) => boolean,
  { closed, unanswered }: { closed: string; unanswered: string },
) {
  const socket = createConnection(path);
  let text = '';
  let ended = false;
  const fail = (words: string) => {
    if (ended) return;
    ended = true;
    socket.destroy();
    process.stderr.write(`${words}\n`);
    process.exitCode = 1;
  };
  socket.setEncoding('utf8');
  socket.on('connect', () => socket.write(`${JSON.stringify(request)}\n`));
  socket.on('data', (chunk: string) => {
    text += chunk;
    let end;
    while (!ended && (end = text.indexOf('\n')) >= 0) {
      const line = text.slice(0, end);
      text = text.slice(end + 1);
      let value: unknown;
      try {
        value = JSON.parse(line);
      } catch {
        value = undefined;
      }
      if (!heard(value)) continue;
      ended = true;
      socket.end();
    }
    if (text.length > MAX_ANSWER) fail('The service sent an oversized response.');
  });
  socket.on('error', () => fail(closed));
  socket.on('close', () => fail(unanswered));
}

// Whether a module is run directly, by a path that may go through a symbolic link (as macOS's /var does): Node names
// the module by its real path.
export const runDirectly = (url: string) =>
  !!process.argv[1] && url === pathToFileURL(realpathSync(process.argv[1])).href;
