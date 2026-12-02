import http2 from 'node:http2';
import { connect } from 'node:net';
import { createWebSocketStream } from 'ws';
import { TUNNEL_CLOSE, TUNNEL_WINDOWS } from '@cc-desk-tunnel/protocol';
import { phrase } from './failure.cjs';

// The device's side of the execution channel: one connection to the service, its carrier, signed in with the
// tunnel's secret. On it the service opens an HTTP/2 connection (RFC 9113) in which this side is the server, and
// each connection the service forwards here is one CONNECT stream (§8.5), joined to what `reach(authority)`
// gives for the target it names: an address (`{ host, port }`, such as the local SSH service or a user forward)
// or an in-process receiver (`{ accept(stream) }`, such as the local MCP hub, which takes the stream directly
// without opening a listening port). A target it gives none for is refused. HTTP/2 carries their bytes, their
// ends each way, their resets and their flow control as the standard says; nothing here frames or buffers.
//
// `dial` resolves to an open WebSocket to the service whose certificate has already been judged, so the secret
// goes nowhere else; an error it marks `fatal` (the certificate is not the service's) ends the whole connection
// through `onFailure`, as does a secret the service refuses. The carrier is kept for as long as the connection:
// one that drops is dialed again, after a pause that grows while dialing keeps failing. The SSH connections on it
// are lost with it, as with any cut TCP connection; new ones wait at the service for the next carrier.
//
// A path that stops delivering leaves the carrier looking open for good, and the SSH sessions on it running. It
// is therefore asked for a sign of life every `heartbeatMs` and given up after two in a row without an answer,
// as the control connection is by the service.
export function openCarrier(
  { connectionId, secret },
  reach,
  dial,
  onFailure,
  {
    heartbeatMs = 15000,
    // How long a stream whose SSH connection ended has to deliver the rest and close.
    closingMs = 10000,
    // The longest pause between attempts to dial the carrier.
    retryMaxMs = 5000,
  } = {},
) {
  let closed = false;
  let current;
  const locals = new Set();
  const state = { lastError: undefined };
  const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms).unref?.());
  function fail(message) {
    if (closed) return;
    close();
    onFailure(message);
  }
  async function keep() {
    for (let attempt = 0; !closed;) {
      let channel;
      try {
        channel = await dial();
      } catch (error) {
        state.lastError = error;
        if (error?.fatal) return fail(error.phrase ?? error.message);
        // Spread out, so that devices refused together do not all come back together.
        await pause(Math.min(200 * 2 ** attempt++, retryMaxMs) * (0.5 + Math.random()));
        continue;
      }
      if (closed) return channel.terminate();
      attempt = 0;
      state.lastError = undefined;
      const code = await carry(channel);
      if (code === TUNNEL_CLOSE.refused) return fail(phrase('desktop:bridge.channelRefused'));
      if (!closed) await pause(200);
    }
  }
  // Serves one carrier until it closes; resolves to its close code.
  function carry(channel) {
    return new Promise((resolve) => {
      // The service answers the frame below with HTTP/2 at once: its stream is taken first, so nothing is missed.
      const duplex = createWebSocketStream(channel);
      duplex.on('error', () => channel.terminate());
      channel.send(JSON.stringify({ type: 'tunnel.carrier', connectionId, secret }));
      const session = http2.performServerHandshake(duplex, {
        settings: { initialWindowSize: TUNNEL_WINDOWS.stream },
      });
      session.on('error', () => channel.terminate());
      session.once('connect', () => session.setLocalWindowSize(TUNNEL_WINDOWS.connection));
      session.on('stream', serve);
      current = { channel, session };
      let unanswered = 0;
      channel.on('pong', () => (unanswered = 0));
      const heartbeat = setInterval(() => {
        if (unanswered >= 2) return channel.terminate();
        unanswered++;
        channel.ping();
      }, heartbeatMs);
      channel.once('close', (code) => {
        clearInterval(heartbeat);
        if (current?.channel === channel) current = undefined;
        session.destroy();
        resolve(code);
      });
    });
  }
  // One forwarded connection, joined as RFC 9113 §8.5 says: bytes both ways, an end each way as an end, and a
  // reset either way as a reset. A target `reach` does not know is refused. An in-process receiver takes the
  // CONNECT stream directly (`{ accept(stream) }`), avoiding any local TCP socket.
  function serve(stream, headers) {
    stream.on('error', () => {});
    const target = headers[':method'] === 'CONNECT' ? reach(headers[':authority']) : undefined;
    if (!target) {
      stream.respond({ ':status': 404 }, { endStream: true });
      return;
    }
    if (typeof target.accept === 'function') {
      if (stream.closed || stream.destroyed) return;
      locals.add(stream);
      stream.once('close', () => locals.delete(stream));
      stream.respond({ ':status': 200 });
      try {
        const result = target.accept(stream);
        if (result && typeof result.then === 'function')
          result.catch((error) => !stream.destroyed && stream.destroy(error));
      } catch (error) {
        if (!stream.destroyed) stream.destroy(error);
      }
      return;
    }
    const local = connect({ port: target.port, host: target.host, allowHalfOpen: true });
    locals.add(local);
    const reset = () => {
      if (!local.destroyed) local.resetAndDestroy();
    };
    local.once('connect', () => {
      stream.respond({ ':status': 200 });
      local.pipe(stream);
      stream.pipe(local);
    });
    // Node's `close(code)` would end the stream in order before resetting it; `destroy` resets it straight away.
    local.on('error', (error) => stream.destroy(error));
    // A stream over before both ways ended in order was reset, or lost with its carrier.
    stream.on('close', () => {
      if (stream.rstCode !== http2.constants.NGHTTP2_NO_ERROR || !stream.readableEnded) reset();
    });
    // What the SSH service sent before it ended goes on first; a stream that does not end as well is cut after a
    // while. Closed from this side, nothing waits: no timer is left to keep a program that is ending (ccdt) running.
    local.once('close', () => {
      locals.delete(local);
      if (stream.closed) return;
      if (closed) return void stream.destroy();
      const cut = setTimeout(() => stream.destroy(), closingMs);
      stream.once('close', () => clearTimeout(cut));
    });
  }
  function close() {
    closed = true;
    for (const local of locals) local.destroy();
    locals.clear();
    current?.channel.terminate();
    current?.session.destroy();
  }
  void keep();
  return {
    close,
    // Why the carrier could not be opened, while it has not been since; explains a channel that never got ready.
    get lastError() {
      return state.lastError;
    },
    // The SSH connections on the carrier now.
    get size() {
      return locals.size;
    },
  };
}
