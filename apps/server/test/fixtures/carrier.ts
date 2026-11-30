import http2 from 'node:http2';
import type { IncomingHttpHeaders, ServerHttp2Stream } from 'node:http2';
import { setTimeout as delay } from 'node:timers/promises';
import { createWebSocketStream } from 'ws';
import type { WebSocket } from 'ws';

// The device's end of a carrier as a test plays it: HTTP/2 served on the WebSocket, every CONNECT stream the service
// opens kept for the test to answer (`next`). `attach`, when given, is the frame that signs the carrier in, sent first.
// The stream is taken at once, before the socket is open: the service speaks as soon as it has the carrier.
export function playDevice(socket: WebSocket, attach?: object) {
  const duplex = createWebSocketStream(socket);
  duplex.on('error', () => {});
  if (attach) socket.once('open', () => socket.send(JSON.stringify(attach)));
  const session = http2.performServerHandshake(duplex);
  session.on('error', () => {});
  const arrived: { stream: ServerHttp2Stream; headers: IncomingHttpHeaders }[] = [];
  session.on('stream', (stream, headers) => {
    stream.on('error', () => {});
    arrived.push({ stream, headers });
  });
  return {
    session,
    arrived,
    // The service has taken the carrier: its HTTP/2 settings came.
    ready: new Promise((resolve) => session.once('remoteSettings', resolve)),
    // The next stream the service opens.
    async next() {
      for (let attempt = 0; !arrived.length; attempt++) {
        if (attempt > 600) throw new Error('No stream arrived');
        await delay(5);
      }
      return arrived.shift()!;
    },
  };
}
// Answers a CONNECT stream as a target that took the connection; the stream then carries its bytes both ways.
export function accept(stream: ServerHttp2Stream) {
  stream.respond({ ':status': 200 });
  return stream;
}
