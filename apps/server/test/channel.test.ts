import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { connect } from 'node:net';
import type { Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocket } from 'ws';
import { PROTOCOL_VERSION, TUNNEL_CLOSE, TUNNEL_TARGETS } from '@cc-desk-tunnel/protocol';
import { createProxyServer } from '../src/server.ts';
import { accept, playDevice } from './fixtures/carrier.ts';
import { forwardSocket } from '../src/forward-command.ts';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const token = 'channel-test-' + randomUUID();
type Message = { type: string; [key: string]: unknown };

// A service with the execution channel, and a device that signs in to it. The SSH probe is replaced: these
// tests are about how connections are admitted and joined, and play both `ssh` and the SSH service themselves.
async function fixture(t: TestContext, pairMs = 5000) {
  const directory = mkdtempSync(join(tmpdir(), 'cc-desk-tunnel-channel-'));
  const server = createProxyServer({
    token,
    dataDir: directory,
    tunnel: { pairMs, probe: async () => {} },
  });
  const url = (await server.listen(0)).replace('http', 'ws') + '/ws';
  const sockets: (WebSocket | Socket)[] = [];
  t.after(async () => {
    for (const socket of sockets) 'terminate' in socket ? socket.terminate() : socket.destroy();
    await server.close();
    rmSync(directory, { recursive: true, force: true });
  });
  async function socket() {
    const created = new WebSocket(url);
    sockets.push(created);
    await once(created, 'open');
    return created;
  }
  // Signs in on a control connection; `next` waits for a message of one type.
  // `consent`: it puts Claude's forward requests to its user, as the desktop client does.
  async function signIn(tunnel = true, consent = false) {
    const control = await socket();
    const messages: Message[] = [];
    control.on('message', (raw) => messages.push(JSON.parse(raw.toString())));
    async function next(type: string) {
      for (let attempt = 0; attempt < 600; attempt++) {
        const index = messages.findIndex((message) => message.type === type);
        if (index >= 0) return messages.splice(index, 1)[0]!;
        await delay(5);
      }
      throw new Error(`No ${type}: ${JSON.stringify(messages)}`);
    }
    control.send(
      JSON.stringify({
        type: 'auth',
        token,
        protocolVersion: PROTOCOL_VERSION,
        deviceName: '测试',
        tunnel,
      }),
    );
    const deviceId = randomUUID();
    control.send(
      JSON.stringify({ type: 'device', id: deviceId, ...(consent && { forwardConsent: true }) }),
    );
    const ready = await next('ready');
    return { control, messages, next, deviceId, connectionId: ready.connectionId as string };
  }
  // A device whose tunnel is ready; `ssh()` connects as `ssh` on the service's machine would.
  async function device(consent = false) {
    const signed = await signIn(true, consent);
    const offer = await signed.next('tunnel.offer');
    signed.control.send(
      JSON.stringify({
        type: 'tunnel.credentials',
        connectionId: signed.connectionId,
        username: 'user',
        privateKey: 'unused',
        hostPublicKey: 'ssh-ed25519 AAAA',
        shells: ['bash', 'pwsh'],
      }),
    );
    await signed.next('tunnel.ready');
    const config = readFileSync(
      join(directory, 'connections', signed.connectionId, 'ssh_config'),
      'utf8',
    );
    // The SSH service's shells are hosts of their own, PowerShell first, and every window is told of them.
    assert.match(config, /^Host device device-pwsh device-bash$/m);
    assert.deepEqual(
      (
        signed.messages.findLast((message) => message.type === 'devices')?.devices as {
          shells?: string[];
        }[]
      ).at(-1)?.shells,
      ['pwsh', 'bash'],
    );
    const port = Number(/Port (\d+)/.exec(config)![1]);
    function ssh() {
      const created = connect(port, '127.0.0.1');
      sockets.push(created);
      return created;
    }
    // Opens a carrier as the device does: signed in by its first frame, then HTTP/2 served on it.
    function carrier(secret: unknown = offer.secret, id = signed.connectionId) {
      const created = new WebSocket(url);
      sockets.push(created);
      const frames: { binary: boolean }[] = [];
      created.on('message', (_data, binary) => frames.push({ binary }));
      return {
        socket: created,
        frames,
        ...playDevice(created, { type: 'tunnel.carrier', connectionId: id, secret }),
      };
    }
    return { ...signed, secret: offer.secret as string, port, ssh, carrier };
  }
  const closeCode = async (channel: WebSocket) => ((await once(channel, 'close')) as [number])[0];
  return { directory, server, url, socket, signIn, device, closeCode };
}
function collect(socket: Socket) {
  const chunks: Buffer[] = [];
  socket.on('data', (chunk) => chunks.push(chunk));
  return async (length: number) => {
    for (let attempt = 0; Buffer.concat(chunks).length < length; attempt++) {
      assert.ok(attempt < 600, `received ${Buffer.concat(chunks).length} of ${length} bytes`);
      await delay(5);
    }
    return Buffer.concat(chunks);
  };
}
// A connection that is reset is closed all the same; `once` would take the error before its close for a failure.
const ended = (socket: Socket) =>
  new Promise<void>((resolve) => socket.on('error', () => {}).once('close', () => resolve()));

test('a device signing in is offered a tunnel; its SSH connections are streams of its carrier alone', async (t) => {
  const f = await fixture(t);
  const device = await f.device();
  const viewer = await f.signIn(false);
  assert.equal(
    viewer.messages.some((message) => message.type.startsWith('tunnel.')),
    false,
  );
  const carrier = device.carrier();
  const ssh = device.ssh();
  const output = collect(ssh);
  ssh.write('from ssh');
  const { stream, headers } = await carrier.next();
  assert.equal(headers[':authority'], TUNNEL_TARGETS.ssh);
  accept(stream).write('from device');
  assert.equal((await output(11)).toString(), 'from device');
  assert.equal(((await once(stream, 'data')) as [Buffer])[0].toString(), 'from ssh');
  // Something every signed-in connection is told about: the carrier must hear none of it.
  const requestId = randomUUID();
  viewer.control.send(
    JSON.stringify({ type: 'session.create', requestId, title: '广播', projectPath: 'D:\\work' }),
  );
  await viewer.next('response');
  await device.next('session.updated');
  await delay(100);
  assert.ok(carrier.frames.length > 0);
  assert.equal(
    carrier.frames.some((frame) => !frame.binary),
    false,
  );
});
test('a carrier is admitted only with the secret of a live tunnel', async (t) => {
  const f = await fixture(t);
  const device = await f.device();
  const other = await f.signIn(false);
  // A tunnel that does not exist, a connection without a tunnel, and a malformed request: turned away, not counted.
  for (let attempt = 0; attempt < 4; attempt++) {
    assert.equal(
      await f.closeCode(device.carrier(device.secret, randomUUID()).socket),
      TUNNEL_CLOSE.unknown,
    );
    assert.equal(
      await f.closeCode(device.carrier(device.secret, other.connectionId).socket),
      TUNNEL_CLOSE.unknown,
    );
    assert.equal(await f.closeCode(device.carrier('short').socket), TUNNEL_CLOSE.unknown);
  }
  // The right secret still gets in after all of that, and carries.
  const carrier = device.carrier();
  device.ssh();
  accept((await carrier.next()).stream);
  assert.equal(carrier.socket.readyState, WebSocket.OPEN);
});
test('wrong secrets for a live tunnel count against the address like wrong tokens', async (t) => {
  const f = await fixture(t);
  const device = await f.device();
  for (let attempt = 0; attempt < 6; attempt++)
    assert.equal(await f.closeCode(device.carrier('w'.repeat(43)).socket), TUNNEL_CLOSE.refused);
  const blocked = new WebSocket(f.url);
  const [error] = (await once(blocked, 'error')) as [Error];
  assert.match(error.message, /429/);
});
test('a control connection cannot turn into a carrier', async (t) => {
  const f = await fixture(t);
  const device = await f.device();
  device.control.send(
    JSON.stringify({
      type: 'tunnel.carrier',
      connectionId: device.connectionId,
      secret: device.secret,
    }),
  );
  const error = await device.next('connection.error');
  assert.equal(error.code, 'invalid_command');
  assert.equal(device.control.readyState, WebSocket.OPEN);
});
test('carriers do not use up the places for connections that have not signed in', async (t) => {
  const f = await fixture(t);
  const device = await f.device();
  // Three times the number of unauthenticated connections one address may hold at once, each replacing the last.
  for (let index = 0; index < 12; index++) {
    const carrier = device.carrier();
    await carrier.ready;
    const ssh = device.ssh();
    // The next carrier replaces this one, and resets what it carried.
    ssh.on('error', () => {});
    const output = collect(ssh);
    accept((await carrier.next()).stream).write(`carrier ${index}`);
    assert.equal((await output(`carrier ${index}`.length)).toString(), `carrier ${index}`);
  }
  // A failed attach gives its place back as well.
  for (let attempt = 0; attempt < 8; attempt++)
    await f.closeCode(device.carrier(device.secret, randomUUID()).socket);
  await f.signIn(false);
});
test('an SSH connection waits for the carrier, and is dropped when none comes in time', async (t) => {
  const f = await fixture(t, 150);
  const device = await f.device();
  const ssh = device.ssh();
  await ended(ssh);
  // One that comes in time is carried.
  const waiting = device.ssh();
  waiting.write('late');
  const carrier = device.carrier();
  const late = accept((await carrier.next()).stream);
  assert.equal(((await once(late, 'data')) as [Buffer])[0].toString(), 'late');
});
test('the tunnel ends with its control connection: carrier, SSH connections, port and credentials', async (t) => {
  const f = await fixture(t);
  const device = await f.device();
  const carrier = device.carrier();
  const joined = device.ssh();
  const joinedEnded = ended(joined);
  accept((await carrier.next()).stream).write('x');
  await once(joined, 'data');
  const gone = Promise.all([joinedEnded, f.closeCode(carrier.socket)]);
  device.control.close();
  await gone;
  const late = connect(device.port, '127.0.0.1');
  const [error] = (await once(late, 'error')) as [NodeJS.ErrnoException];
  assert.equal(error.code, 'ECONNREFUSED');
  // The secret died with the tunnel.
  assert.equal(await f.closeCode(device.carrier().socket), TUNNEL_CLOSE.unknown);
  for (let attempt = 0; ; attempt++) {
    try {
      readFileSync(join(f.directory, 'connections', device.connectionId, 'identity'));
    } catch {
      break;
    }
    assert.ok(attempt < 200, 'credentials were left behind');
    await delay(10);
  }
  // The next device is welcome once the first is gone.
  await f.device();
});
test('two devices are online at once, each with an execution channel of its own', async (t) => {
  const f = await fixture(t);
  const first = await f.device();
  const second = await f.device();
  assert.notEqual(first.port, second.port);
  const [firstCarrier, secondCarrier] = [first.carrier(), second.carrier()];
  second.ssh();
  await secondCarrier.next();
  await delay(50);
  assert.equal(firstCarrier.arrived.length, 0);
  // The secret of one opens nothing on the other.
  assert.equal(
    await f.closeCode(first.carrier(first.secret, second.connectionId).socket),
    TUNNEL_CLOSE.refused,
  );
  // Sessions reach either by a host name of its own, the start of its ID where its name has none to give.
  const list = join(f.directory, 'devices', 'list');
  const lines = async (count: number) => {
    for (let attempt = 0; attempt < 600; attempt++) {
      const text = existsSync(list) ? readFileSync(list, 'utf8') : '';
      if (text.split('\n').filter(Boolean).length === count) return text;
      await delay(5);
    }
    throw new Error(`devices/list: ${readFileSync(list, 'utf8')}`);
  };
  const both = await lines(2);
  assert.match(
    both,
    /^[0-9a-f-]{36}\tWindows\t测试\tready\tdevice-[0-9a-f]{6} device-[0-9a-f]{6}-pwsh device-[0-9a-f]{6}-bash$/m,
  );
  // Each by its door, which keeps its port through reconnects.
  const doors = () =>
    readFileSync(join(f.directory, 'devices', 'hosts'), 'utf8').match(/^Host device-[0-9a-f]{6} /gm)
      ?.length ?? 0;
  assert.equal(doors(), 2);
  // One leaving takes nothing from the other, and is no longer reached.
  second.control.close();
  await lines(1);
  assert.equal(doors(), 1);
  first.ssh();
  assert.equal((await firstCarrier.next()).headers[':authority'], TUNNEL_TARGETS.ssh);
});

test('forwards are offered by the connection that carries the device’s commands, once its channel is ready', async (t) => {
  const f = await fixture(t);
  const device = await f.device();
  const probe = (await import('node:net')).createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = (probe.address() as { port: number }).port;
  await new Promise((resolve) => probe.close(resolve));
  device.control.send(JSON.stringify({ type: 'forward.offer', forwards: [{ id: 'web', port }] }));
  assert.deepEqual((await device.next('forward.state')).forwards, [
    { id: 'web', port, state: 'open' },
  ]);
  const carrier = device.carrier();
  await carrier.ready;
  const client = connect(port, '127.0.0.1');
  t.after(() => client.destroy());
  const { headers } = await carrier.next();
  assert.equal(headers[':authority'], 'web.forward.invalid:1');
  // A connection without a channel of its own offers none: it is closed, as for a registration out of turn.
  const viewer = await f.signIn(false);
  viewer.control.send(JSON.stringify({ type: 'forward.offer', forwards: [] }));
  assert.equal(await f.closeCode(viewer.control), 4002);
  // The device leaving takes its forwards along.
  device.control.close();
  for (let attempt = 0; ; attempt++) {
    const tried = connect(port, '127.0.0.1');
    const outcome = await new Promise<string>((resolve) => {
      tried.once('connect', () => resolve('connected'));
      tried.once('error', (error: NodeJS.ErrnoException) => resolve(error.code ?? 'error'));
    });
    tried.destroy();
    if (outcome === 'ECONNREFUSED') break;
    assert.ok(attempt < 100, 'the forward outlived its device');
    await delay(20);
  }
});

// Runs Claude's `forward` command against the service of `directory`, for a session the service does not know.
function forward(directory: string, ...args: string[]) {
  const child = execFile(process.execPath, [
    fileURLToPath(new URL('../src/forward-command.ts', import.meta.url)),
    forwardSocket(directory),
    randomUUID(),
    ...args,
  ]);
  let stdout = '';
  let stderr = '';
  child.stdout!.on('data', (chunk) => (stdout += chunk));
  child.stderr!.on('data', (chunk) => (stderr += chunk));
  const done = new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) =>
    child.once('close', (code) => resolve({ code, stdout, stderr })),
  );
  return { child, done };
}
async function freePort() {
  const probe = (await import('node:net')).createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = (probe.address() as { port: number }).port;
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

test('Claude’s forward request goes to the computer’s desktop client, and the user’s answer comes back', async (t) => {
  const f = await fixture(t);
  const device = await f.device(true);
  const host = `device-${device.deviceId.replaceAll('-', '').slice(0, 6)}`;
  const port = await freePort();
  const asked = forward(f.directory, '--device', host, String(port), '127.0.0.1:3000', 'web');
  const request = await device.next('forward.request');
  assert.deepEqual(
    { port: request.port, target: request.target, name: request.name },
    { port, target: '127.0.0.1:3000', name: 'web' },
  );
  // The user agreed: the device keeps the forward and offers it, and the command hears that it listens.
  device.control.send(
    JSON.stringify({ type: 'forward.answer', requestId: request.requestId, accepted: true }),
  );
  device.control.send(JSON.stringify({ type: 'forward.offer', forwards: [{ id: 'web', port }] }));
  const approved = await asked.done;
  assert.equal(approved.code, 0, approved.stderr);
  assert.match(
    approved.stdout,
    new RegExp(`127\\.0\\.0\\.1:${port} on this server now reaches 127\\.0\\.0\\.1:3000 on 测试`),
  );
  // `devices` tells Claude of it, and a second request for its port is refused before the user is asked.
  assert.match(
    readFileSync(join(f.directory, 'devices', 'list'), 'utf8'),
    new RegExp(`\\t${port}:web\\n`),
  );
  const again = await forward(f.directory, '--device', host, String(port), '127.0.0.1:4000').done;
  assert.equal(again.code, 1);
  assert.match(again.stderr, /in use on this server already/);
  // Declined.
  const other = await freePort();
  const declined = forward(f.directory, '--device', host, String(other), '127.0.0.1:4000');
  const second = await device.next('forward.request');
  device.control.send(
    JSON.stringify({ type: 'forward.answer', requestId: second.requestId, accepted: false }),
  );
  const refused = await declined.done;
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /The user declined/);
  // Claude stopping the command withdraws the request from the window.
  const stopped = forward(f.directory, '--device', host, String(other), '127.0.0.1:4000');
  const third = await device.next('forward.request');
  stopped.child.kill();
  assert.equal((await device.next('forward.withdrawn')).requestId, third.requestId);
});

test('a forward request finds no one to ask on a computer without the desktop client, nor for no computer', async (t) => {
  const f = await fixture(t);
  const device = await f.device();
  const host = `device-${device.deviceId.replaceAll('-', '').slice(0, 6)}`;
  const port = String(await freePort());
  const unasked = await forward(f.directory, '--device', host, port, '127.0.0.1:3000').done;
  assert.equal(unasked.code, 1);
  assert.match(unasked.stderr, /has no desktop client open to ask the user/);
  const unknown = await forward(f.directory, '--device', 'device-nowhere', port, '127.0.0.1:3000')
    .done;
  assert.match(unknown.stderr, /No computer online is reached as device-nowhere/);
  const own = await forward(f.directory, port, '127.0.0.1:3000').done;
  assert.match(own.stderr, /no computer of its own/);
  const usage = await forward(f.directory, 'web').done;
  assert.equal(usage.code, 2);
  assert.match(usage.stderr, /^Usage: forward/);
});

test('mcp.offer broadcasts devices[].mcps once the channel is ready and closes out-of-turn connections with 4002', async (t) => {
  const f = await fixture(t);
  const device = await f.device();

  // A connection without a ready execution channel cannot offer MCP servers.
  const unready = await f.signIn(false);
  unready.control.send(JSON.stringify({ type: 'mcp.offer', servers: [] }));
  assert.equal(await f.closeCode(unready.control), 4002);

  // Ready carrier connection reports MCP summaries -> broadcast in `devices` with server-assigned `ccName`.
  const viewer = await f.signIn(false);
  const offered = [
    { name: 'playwright', transport: 'stdio', state: 'ready', tools: 8 },
    { name: 'legacy-sse', transport: 'sse', state: 'idle' },
  ];
  device.control.send(JSON.stringify({ type: 'mcp.offer', servers: offered }));
  const nextDevices = async () =>
    (await viewer.next('devices')) as unknown as {
      devices: Array<{
        id: string;
        mcps?: Array<{
          name: string;
          transport: string;
          state: string;
          tools?: number;
          ccName?: string;
        }>;
      }>;
    };
  let announced;
  for (let i = 0; i < 5; i++) {
    announced = await nextDevices();
    if (announced.devices.find((item) => item.id === device.deviceId)?.mcps) break;
  }
  const announcedDevice = announced?.devices.find((item) => item.id === device.deviceId);
  assert.equal(announcedDevice?.mcps?.length, 2);
  const [firstMcp, secondMcp] = announcedDevice?.mcps ?? [];
  assert.match(firstMcp?.ccName ?? '', /^pc-[a-f0-9]{6}-playwright$/);
  const prefix = (firstMcp?.ccName ?? '').slice(0, -'-playwright'.length);
  assert.equal(secondMcp?.ccName, `${prefix}-legacy-sse`);
  assert.deepEqual(
    announcedDevice?.mcps?.map(({ ccName: _ccName, ...rest }) => rest),
    offered,
  );

  // Clearing the offered MCP list updates `devices` and omits `mcps`.
  device.control.send(JSON.stringify({ type: 'mcp.offer', servers: [] }));
  const cleared = await nextDevices();
  const clearedDevice = cleared.devices.find((item) => item.id === device.deviceId);
  assert.equal(clearedDevice?.mcps, undefined);
});
