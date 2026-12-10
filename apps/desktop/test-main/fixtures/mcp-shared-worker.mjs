import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import http2 from 'node:http2';
import net from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import {
  Client as ClientV2,
  StreamableHTTPClientTransport as HttpClientV2,
} from '@modelcontextprotocol/client';
import { WebSocket, WebSocketServer, createWebSocketStream } from 'ws';
import { acquireMcpHub } from '../../electron/mcp-hub.mjs';
import { openCarrier } from '../../electron/tunnel-carrier.mjs';

const args = process.argv.slice(2);
const flagValue = (name) => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
};

const base = flagValue('--base');
if (!base) throw new Error('Missing --base');
const eager = flagValue('--eager') !== 'false';
const pollTimeoutMs = flagValue('--poll-timeout-ms')
  ? Number(flagValue('--poll-timeout-ms'))
  : undefined;
const borrowerGraceMs = flagValue('--borrower-grace-ms')
  ? Number(flagValue('--borrower-grace-ms'))
  : undefined;

const logs = [];
const lease = acquireMcpHub(base, {
  eager,
  ...(pollTimeoutMs ? { pollTimeoutMs } : {}),
  ...(borrowerGraceMs ? { borrowerGraceMs } : {}),
  log: (message) => logs.push(String(message)),
});
const { hub } = lease;
const sessionRegistrations = new Map();

function countTcpListeners() {
  return process
    ._getActiveHandles()
    .filter((handle) => handle?.constructor?.name === 'TCP' && handle.listening).length;
}

function sendEvent(payload) {
  if (typeof process.send === 'function' && process.connected) {
    process.send(payload);
  }
}

hub.subscribe((offer) => {
  sendEvent({
    type: 'change',
    pid: process.pid,
    role: hub.role,
    hasEnabled: hub.hasEnabled(),
    offer,
    statuses: hub.getStatuses(),
  });
});

// Bridges a temporary test-only loopback TCP port through a real WebSocket + HTTP/2 CONNECT
// carrier into `hub.accept(stream)` so tool calls exercise the exact production transport path.
// A stream of the service at `service`, when one is given, reaches only the servers open to it.
async function withCarrierBridge(fn, service) {
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  await once(wss, 'listening');
  let h2Client;
  wss.on('connection', (socket) => {
    socket.once('message', () => {
      const duplex = createWebSocketStream(socket);
      duplex.on('error', () => {});
      h2Client = http2.connect('http://device.invalid', { createConnection: () => duplex });
      h2Client.on('error', () => {});
    });
  });

  let carrierError = null;
  const carrier = openCarrier(
    { connectionId: randomUUID(), secret: 's'.repeat(43) },
    (authority) =>
      authority === 'mcp.invalid:1'
        ? { accept: (stream) => hub.accept(stream, service ? { service } : undefined) }
        : undefined,
    async () => {
      const ws = new WebSocket(`ws://127.0.0.1:${wss.address().port}`);
      await once(ws, 'open');
      return ws;
    },
    (message) => {
      carrierError = String(message);
    },
  );

  const deadline = Date.now() + 5000;
  while (!h2Client && !carrierError && Date.now() < deadline) {
    await delay(15);
  }
  if (carrierError) throw new Error(`Carrier failed: ${carrierError}`);
  if (!h2Client) throw new Error('Timed out waiting for HTTP/2 carrier session');

  const sockets = new Set();
  const door = net.createServer({ pauseOnConnect: true, allowHalfOpen: true }, (socket) => {
    sockets.add(socket);
    socket.on('error', () => {});
    socket.once('close', () => sockets.delete(socket));
    const stream = h2Client.request(
      { ':method': 'CONNECT', ':authority': 'mcp.invalid:1' },
      { endStream: false },
    );
    stream.on('error', () => socket.destroy());
    stream.once('response', (headers) => {
      if (headers[':status'] !== 200) return socket.destroy();
      stream.pipe(socket);
      socket.pipe(stream);
      socket.resume();
    });
    socket.once('close', () => {
      if (!stream.closed) stream.destroy();
    });
    stream.once('close', () => {
      if (!socket.destroyed) socket.destroy();
    });
  });
  door.listen(0, '127.0.0.1');
  await once(door, 'listening');

  try {
    return await fn(`http://127.0.0.1:${door.address().port}`);
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => door.close(resolve));
    try {
      h2Client?.destroy();
    } catch {
      /* Ignore. */
    }
    carrier.close();
    await new Promise((resolve) => wss.close(resolve));
  }
}

async function callToolOverCarrier(serverName, toolName, toolArgs = {}, service) {
  return await withCarrierBridge(async (baseUrl) => {
    const transport = new HttpClientV2(new URL(`${baseUrl}/mcp/${serverName}`));
    const client = new ClientV2({ name: 'shared-worker-test', version: '1.0.0' });
    await client.connect(transport);
    try {
      return await client.callTool({ name: toolName, arguments: toolArgs });
    } finally {
      await client.close().catch(() => {});
    }
  }, service);
}

async function rawFetchOverCarrier(reqPath, method = 'GET', service) {
  return await withCarrierBridge(async (baseUrl) => {
    const response = await fetch(`${baseUrl}${reqPath}`, { method });
    return {
      status: response.status,
      body: await response.text(),
    };
  }, service);
}

process.on('message', async (message) => {
  if (!message || typeof message !== 'object') return;
  const { id, op } = message;
  try {
    if (op === 'state') {
      sendEvent({
        type: 'reply',
        id,
        ok: true,
        result: {
          pid: process.pid,
          role: hub.role,
          endpoint: hub.endpoint,
          hasEnabled: hub.hasEnabled(),
          offer: hub.getOffer(),
          ...(message.service
            ? {
                offerFor: hub.getOffer(message.service),
                hasEnabledFor: hub.hasEnabled(message.service),
              }
            : {}),
          statuses: hub.getStatuses(),
          logs: [...logs],
          tcpListeners: countTcpListeners(),
        },
      });
      return;
    }
    if (op === 'setEager') {
      hub.setEager(Boolean(message.eager));
      sendEvent({ type: 'reply', id, ok: true, result: { eager: hub.eager } });
      return;
    }
    if (op === 'reload') {
      hub.reload();
      sendEvent({ type: 'reply', id, ok: true, result: {} });
      return;
    }
    if (op === 'openSessionMcp') {
      const { registrationId, servers, service, cwd } = message;
      const registration = await hub.openSessionMcp(registrationId, servers, { service, cwd });
      sessionRegistrations.set(registrationId, registration);
      sendEvent({ type: 'reply', id, ok: true, result: {} });
      return;
    }
    if (op === 'closeSessionMcp') {
      const registration = sessionRegistrations.get(message.registrationId);
      sessionRegistrations.delete(message.registrationId);
      registration?.close();
      await registration?.closed;
      sendEvent({ type: 'reply', id, ok: true, result: {} });
      return;
    }
    if (op === 'call') {
      const result = await callToolOverCarrier(
        message.server,
        message.tool,
        message.args,
        message.service,
      );
      sendEvent({ type: 'reply', id, ok: true, result });
      return;
    }
    if (op === 'rawHttp') {
      const result = await rawFetchOverCarrier(message.path, message.method, message.service);
      sendEvent({ type: 'reply', id, ok: true, result });
      return;
    }
    if (op === 'release') {
      await lease.release();
      sendEvent({ type: 'reply', id, ok: true, result: { role: hub.role } });
      return;
    }
    if (op === 'exit') {
      await lease.release();
      sendEvent({ type: 'reply', id, ok: true, result: {} });
      process.exit(0);
    }
    sendEvent({ type: 'reply', id, ok: false, error: `Unknown op: ${String(op)}` });
  } catch (error) {
    sendEvent({
      type: 'reply',
      id,
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    });
  }
});

sendEvent({
  type: 'boot',
  pid: process.pid,
  role: hub.role,
  endpoint: hub.endpoint,
});
