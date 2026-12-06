import { say } from '../electron/words.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { once } from 'node:events';
import http from 'node:http';
import http2 from 'node:http2';
import { createServer } from 'node:net';
import { Duplex } from 'node:stream';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { WebSocket, WebSocketServer, createWebSocketStream } from 'ws';
import { TUNNEL_CLOSE, TUNNEL_TARGETS } from '@cc-desk-tunnel/protocol';
import { spawnSync } from 'node:child_process';
import { openCarrier } from '../electron/tunnel-carrier.mjs';

// What the device reaches: its SSH service on `port`, and nothing else.
const sshAt = (port) => (authority) =>
  authority === TUNNEL_TARGETS.ssh ? { host: '127.0.0.1', port } : undefined;

const offer = { connectionId: randomUUID(), secret: 's'.repeat(43) };
// A connection that is reset as the other side goes is closed all the same; `once` would take the error that
// comes before its close for a failure.
const closed = (socket) =>
  new Promise((resolve) => socket.on('error', () => {}).once('close', resolve));
// A service end that takes each carrier as the service does: its first frame read, then HTTP/2 spoken over the rest,
// with this test as the client that opens streams. And a local "SSH service" that greets and keeps half-open ends.
async function fixture(t, options = {}) {
  const wss = new WebSocketServer({ port: 0, host: '127.0.0.1', ...options });
  await once(wss, 'listening');
  const arrivals = [];
  wss.on('connection', (socket) => {
    const arrival = { socket, attach: undefined, session: undefined, closed: false };
    socket.on('close', () => (arrival.closed = true));
    socket.once('message', (data, binary) => {
      arrival.attach = binary ? 'binary' : JSON.parse(data.toString());
      const duplex = createWebSocketStream(socket);
      duplex.on('error', () => {});
      arrival.session = http2.connect('http://device.invalid', { createConnection: () => duplex });
      arrival.session.on('error', () => {});
    });
    arrivals.push(arrival);
  });
  const locals = [];
  // Like an SSH service, it ends its side once the other has; a test that looks at each way's end on its own
  // holds that back (`holdEnds`).
  const f = { holdEnds: false };
  const ssh = createServer({ allowHalfOpen: true }, (socket) => {
    locals.push(socket);
    socket.on('error', () => {});
    socket.on('end', () => f.holdEnds || socket.end());
    socket.resume();
    socket.write('SSH-2.0-local\r\n');
  });
  ssh.listen(0, '127.0.0.1');
  await once(ssh, 'listening');
  t.after(async () => {
    for (const client of wss.clients) client.terminate();
    for (const socket of locals) socket.destroy();
    await new Promise((resolve) => wss.close(resolve));
    await new Promise((resolve) => ssh.close(resolve));
  });
  const url = `ws://127.0.0.1:${wss.address().port}`;
  async function dial() {
    const socket = new WebSocket(url);
    await once(socket, 'open');
    return socket;
  }
  async function until(check, what = 'condition') {
    for (let attempt = 0; !check(); attempt++) {
      assert.ok(attempt < 600, `timed out waiting for ${what}`);
      await delay(5);
    }
  }
  // Opens a CONNECT stream on a carrier; resolves to it and the status the device answered with.
  async function stream(arrival, authority = TUNNEL_TARGETS.ssh) {
    await until(() => arrival.session, 'the carrier to be taken');
    const opened = arrival.session.request({ ':method': 'CONNECT', ':authority': authority });
    opened.on('error', () => {});
    const [headers] = await once(opened, 'response');
    return { stream: opened, status: headers[':status'] };
  }
  const read = (readable) => {
    let text = '';
    readable.on('data', (chunk) => (text += chunk));
    return () => text;
  };
  return Object.assign(f, {
    arrivals,
    locals,
    port: ssh.address().port,
    dial,
    until,
    stream,
    read,
  });
}

test('the carrier signs in with the tunnel secret, and each CONNECT stream is joined to the local SSH service', async (t) => {
  const f = await fixture(t);
  f.holdEnds = true;
  const failures = [];
  const carrier = openCarrier(offer, sshAt(f.port), f.dial, (message) => failures.push(message));
  t.after(() => carrier.close());
  await f.until(() => f.arrivals[0]?.attach, 'the first frame');
  assert.deepEqual(f.arrivals[0].attach, { type: 'tunnel.carrier', ...offer });
  const { stream, status } = await f.stream(f.arrivals[0]);
  assert.equal(status, 200);
  const fromLocal = f.read(stream);
  await f.until(() => fromLocal() === 'SSH-2.0-local\r\n', 'the greeting');
  const local = f.locals[0];
  const fromService = f.read(local);
  // The stream closes in the same moment as its last end arrives.
  const streamClosed = once(stream, 'close');
  // Each way ends on its own (TCP half-close): the service is done sending, and still hears the local service.
  stream.end('SSH-2.0-remote\r\n');
  await once(local, 'end');
  assert.equal(fromService(), 'SSH-2.0-remote\r\n');
  local.end('last words');
  await once(stream, 'end');
  assert.equal(fromLocal(), 'SSH-2.0-local\r\nlast words');
  await streamClosed;
  assert.equal(stream.rstCode, http2.constants.NGHTTP2_NO_ERROR);
  await f.until(() => carrier.size === 0, 'the connection to be forgotten');
  // A second one on the same carrier.
  const second = await f.stream(f.arrivals[0]);
  assert.equal(second.status, 200);
  assert.equal(f.arrivals.length, 1);
  assert.deepEqual(failures, []);
});
test('no target but the SSH service is reached', async (t) => {
  const f = await fixture(t);
  const carrier = openCarrier(offer, sshAt(f.port), f.dial, () => assert.fail('no failure'));
  t.after(() => carrier.close());
  await f.until(() => f.arrivals.length === 1);
  for (const authority of ['127.0.0.1:22', `127.0.0.1:${f.port}`, 'other.invalid:22'])
    assert.equal((await f.stream(f.arrivals[0], authority)).status, 404);
  assert.equal(f.locals.length, 0);
});
test('a reset either way is a reset: of the local connection, and of the stream', async (t) => {
  const f = await fixture(t);
  const carrier = openCarrier(offer, sshAt(f.port), f.dial, () => assert.fail('no failure'));
  t.after(() => carrier.close());
  await f.until(() => f.arrivals.length === 1);
  // The local SSH service resets its connection: the stream is reset, not ended.
  const first = await f.stream(f.arrivals[0]);
  await f.until(() => f.locals.length === 1);
  f.locals[0].resetAndDestroy();
  await closed(first.stream);
  assert.notEqual(first.stream.rstCode, http2.constants.NGHTTP2_NO_ERROR);
  // The service resets a stream: the local connection is reset.
  const second = await f.stream(f.arrivals[0]);
  await f.until(() => f.locals.length === 2);
  const error = new Promise((resolve) => f.locals[1].once('error', resolve));
  // As the service does: reset at once (`close(code)` would first end the stream in order).
  second.stream.destroy(new Error('reset'));
  assert.equal((await error).code, 'ECONNRESET');
  // Port 1 answers nothing on a development machine: a target that refuses resets the stream.
  const orphan = openCarrier(offer, sshAt(1), f.dial, () => assert.fail('no failure'));
  t.after(() => orphan.close());
  await f.until(() => f.arrivals.length === 2);
  await f.until(() => f.arrivals[1].session, 'the second carrier');
  const lost = f.arrivals[1].session.request({
    ':method': 'CONNECT',
    ':authority': TUNNEL_TARGETS.ssh,
  });
  await closed(lost);
  assert.notEqual(lost.rstCode, http2.constants.NGHTTP2_NO_ERROR);
});
test('a carrier that cannot be dialed is tried again, its last failure kept meanwhile', async (t) => {
  const f = await fixture(t);
  const failures = [];
  let attempts = 0;
  const flaky = () =>
    ++attempts < 3 ? Promise.reject(new Error('Unexpected server response: 429')) : f.dial();
  const carrier = openCarrier(offer, sshAt(f.port), flaky, (message) => failures.push(message));
  t.after(() => carrier.close());
  // Its first frame, sent once the dial succeeded and the failure was forgotten: the service may take the
  // connection before the device knows it is open.
  await f.until(() => f.arrivals[0]?.attach, 'the third attempt');
  assert.equal(attempts, 3);
  assert.equal(carrier.lastError, undefined);

  const refused = openCarrier(
    offer,
    sshAt(f.port),
    () => Promise.reject(new Error('Unexpected server response: 502')),
    (message) => failures.push(message),
    { retryMaxMs: 50 },
  );
  t.after(() => refused.close());
  await f.until(() => refused.lastError, 'the failure to be remembered');
  await delay(300);
  assert.match(refused.lastError.message, /502/);
  assert.equal(f.arrivals.length, 1);
  assert.deepEqual(failures, []);
});
test('a service that is not the one signed in to ends the connection before the secret is sent', async (t) => {
  const f = await fixture(t);
  const failures = [];
  let attempts = 0;
  openCarrier(
    offer,
    sshAt(f.port),
    () => {
      attempts++;
      return Promise.reject(Object.assign(new Error('指纹不匹配'), { fatal: true }));
    },
    (message) => failures.push(message),
  );
  await f.until(() => failures.length, 'the failure');
  await delay(100);
  assert.deepEqual(failures, ['指纹不匹配']);
  assert.equal(attempts, 1);
  assert.equal(f.arrivals.length, 0);
});
test('a carrier the service drops is dialed again; a refused secret ends the connection', async (t) => {
  const f = await fixture(t);
  const failures = [];
  const carrier = openCarrier(offer, sshAt(f.port), f.dial, (message) => failures.push(message));
  t.after(() => carrier.close());
  await f.until(() => f.arrivals.length === 1);
  f.arrivals[0].socket.close(TUNNEL_CLOSE.unknown, 'Unknown tunnel');
  await f.until(() => f.arrivals.length === 2, 'the carrier to be dialed again');
  assert.deepEqual(failures, []);
  f.arrivals[1].socket.close(TUNNEL_CLOSE.refused, 'Unauthorized');
  await f.until(() => failures.length, 'the failure');
  assert.match(say(failures[0]), /认证没有通过/);
  await delay(300);
  assert.equal(failures.length, 1);
  assert.equal(f.arrivals.length, 2);
});
test('a carrier that stops answering is given up with its connections and dialed again', async (t) => {
  const silent = await fixture(t, { autoPong: false });
  // The carrier asks from the moment it opens; setting up the connection below may take most of that time.
  const started = Date.now();
  const carrier = openCarrier(
    offer,
    sshAt(silent.port),
    silent.dial,
    () => assert.fail('no failure'),
    {
      heartbeatMs: 40,
    },
  );
  t.after(() => carrier.close());
  await silent.until(() => silent.arrivals.length === 1);
  await silent.stream(silent.arrivals[0]);
  await silent.until(() => silent.locals.length === 1);
  const localClosed = closed(silent.locals[0]);
  await silent.until(() => silent.arrivals[0].closed, 'the silent carrier to be given up');
  // Two unanswered askings are allowed for; the third interval ends it.
  assert.ok(Date.now() - started >= 80, `given up after ${Date.now() - started}ms`);
  await localClosed;
  await silent.until(() => silent.arrivals.length === 2, 'a new carrier');
});
test('closing ends the carrier and every local connection, and dials no more', async (t) => {
  const f = await fixture(t);
  const carrier = openCarrier(offer, sshAt(f.port), f.dial, () =>
    assert.fail('no failure expected'),
  );
  await f.until(() => f.arrivals.length === 1);
  await f.stream(f.arrivals[0]);
  await f.stream(f.arrivals[0]);
  await f.until(() => f.locals.length === 2 && carrier.size === 2);
  const ended = Promise.all([...f.locals.map(closed), closed(f.arrivals[0].socket)]);
  carrier.close();
  await ended;
  assert.equal(carrier.size, 0);
  await delay(300);
  assert.equal(f.arrivals.length, 1);
});

// ccdt ends when nothing is left to do: a carrier closed from here leaves nothing behind that would keep it running.
test('a program ends at once after closing its carrier', () => {
  const script = `
    import http2 from 'node:http2';
    import { createServer } from 'node:net';
    import { once } from 'node:events';
    import { WebSocket, WebSocketServer, createWebSocketStream } from 'ws';
    import { openCarrier } from ${JSON.stringify(new URL('../electron/tunnel-carrier.mjs', import.meta.url).href)};
    const wss = new WebSocketServer({ port: 0, host: '127.0.0.1' });
    await once(wss, 'listening');
    const ssh = createServer((socket) => socket.on('error', () => {}).resume().write('SSH-2.0-local\\r\\n'));
    ssh.listen(0, '127.0.0.1');
    await once(ssh, 'listening');
    const joined = new Promise((resolve) => ssh.once('connection', resolve));
    wss.on('connection', (socket) => socket.once('message', () => {
      const duplex = createWebSocketStream(socket);
      duplex.on('error', () => {});
      const session = http2.connect('http://device.invalid', { createConnection: () => duplex });
      session.on('error', () => {});
      session.request({ ':method': 'CONNECT', ':authority': 'ssh.invalid:22' }).on('error', () => {}).resume();
    }));
    const dial = async () => {
      const socket = new WebSocket('ws://127.0.0.1:' + wss.address().port);
      await once(socket, 'open');
      return socket;
    };
    const carrier = openCarrier({ connectionId: 'c', secret: 's' }, () => ({ host: '127.0.0.1', port: ssh.address().port }), dial, () => {});
    await joined;
    carrier.close();
    for (const client of wss.clients) client.terminate();
    wss.close();
    ssh.close();
  `;
  const started = Date.now();
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: new URL('..', import.meta.url),
    encoding: 'utf8',
    timeout: 20000,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.ok(Date.now() - started < 5000, `ended after ${Date.now() - started} ms`);
});

// It hung once on a macOS runner until the job's ten minutes ran out, saying nothing of where: a minute tells it as a
// failure of this test instead.
test(
  'an in-process receiver serves HTTP POST, keep-alive, SSE, half-close, and reset without listening on any port',
  { timeout: 60_000 },
  async (t) => {
    const f = await fixture(t);
    let sseClosed = 0;
    const server = http.createServer((req, res) => {
      if (req.method === 'POST' && req.url === '/echo') {
        const chunks = [];
        req.on('data', (chunk) => chunks.push(chunk));
        req.on('end', () => {
          const body = Buffer.concat(chunks);
          res.writeHead(200, {
            'content-type': 'application/json',
            'content-length': String(Buffer.byteLength(JSON.stringify({ size: body.length }))),
          });
          res.end(JSON.stringify({ size: body.length }));
        });
        return;
      }
      if (req.method === 'GET' && req.url === '/sse') {
        res.writeHead(200, {
          'content-type': 'text/event-stream',
          'cache-control': 'no-cache',
        });
        res.flushHeaders();
        res.write('data: first\n\n');
        let ticks = 0;
        const interval = setInterval(() => {
          ticks++;
          if (!res.destroyed) res.write(`data: tick-${ticks}\n\n`);
        }, 25);
        res.once('close', () => {
          clearInterval(interval);
          sseClosed++;
        });
        return;
      }
      res.writeHead(404);
      res.end();
    });
    // Keep half-closed requests open so a peer that ends its side right after sending still gets its response.
    server.httpAllowHalfOpen = true;
    t.after(() => server.close());

    const listenCountBefore = process
      ._getActiveHandles()
      .filter((handle) => handle?.constructor?.name === 'TCP' && handle.listening).length;

    // Wrap the Http2Stream in a plain Duplex writing single Buffers to avoid Node 24's
    // `Http2Stream._writev` mixed-encoding corruption under `http.ServerResponse` cork/uncork.
    const wrapForHttp = (stream) => {
      const proxy = new Duplex({
        read() {
          stream.resume();
        },
        write(chunk, encoding, callback) {
          if (stream.destroyed || stream.closed) return callback(new Error('closed'));
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding);
          if (buf.length === 0) return callback();
          if (stream.write(buf)) callback();
          else stream.once('drain', callback);
        },
        final(callback) {
          if (!stream.destroyed && !stream.closed) stream.end(callback);
          else callback();
        },
        destroy(error, callback) {
          if (!stream.destroyed) stream.destroy(error ?? undefined);
          callback(error);
        },
      });
      stream.on('data', (chunk) => {
        if (!proxy.push(chunk)) stream.pause();
      });
      stream.on('end', () => !proxy.destroyed && proxy.push(null));
      stream.on('error', (error) => !proxy.destroyed && proxy.destroy(error));
      stream.on('close', () => !proxy.destroyed && proxy.destroy());
      return proxy;
    };

    const reach = (authority) => {
      if (authority === 'inproc.invalid:1')
        return { accept: (stream) => server.emit('connection', wrapForHttp(stream)) };
      if (authority === 'sync-fail.invalid:1')
        return {
          accept() {
            throw new Error('sync boom');
          },
        };
      if (authority === 'async-fail.invalid:1')
        return {
          accept() {
            return Promise.reject(new Error('async boom'));
          },
        };
      return undefined;
    };

    const carrier = openCarrier(offer, reach, f.dial, () => assert.fail('no failure'));
    t.after(() => carrier.close());
    await f.until(() => f.arrivals[0]?.session, 'carrier ready');

    // Verify the in-process HTTP server opened zero listening ports.
    assert.equal(server.listening, false);
    assert.equal(server.address(), null);
    const listenCountAfter = process
      ._getActiveHandles()
      .filter((handle) => handle?.constructor?.name === 'TCP' && handle.listening).length;
    assert.equal(listenCountAfter, listenCountBefore);

    // 1) POST + keep-alive second large POST on the same CONNECT stream.
    const conn = await f.stream(f.arrivals[0], 'inproc.invalid:1');
    assert.equal(conn.status, 200);
    const readHttp = f.read(conn.stream);
    conn.stream.write('POST /echo HTTP/1.1\r\nHost: mcp.local\r\nContent-Length: 5\r\n\r\nhello');
    await f.until(() => readHttp().includes('{"size":5}'), 'first keep-alive POST');
    const big = 'A'.repeat(128 * 1024);
    conn.stream.write(
      `POST /echo HTTP/1.1\r\nHost: mcp.local\r\nContent-Length: ${big.length}\r\nConnection: close\r\n\r\n`,
    );
    conn.stream.write(big);
    await f.until(() => readHttp().includes(`{"size":${big.length}}`), 'second keep-alive POST');
    conn.stream.end();
    await closed(conn.stream);
    await f.until(() => carrier.size === 0, 'POST stream cleaned up');

    // 2) Client half-close right after sending request still receives full response and closes cleanly.
    const half = await f.stream(f.arrivals[0], 'inproc.invalid:1');
    assert.equal(half.status, 200);
    const readHalf = f.read(half.stream);
    half.stream.end(
      'POST /echo HTTP/1.1\r\nHost: mcp.local\r\nContent-Length: 4\r\nConnection: close\r\n\r\nhalf',
    );
    await closed(half.stream);
    assert.match(readHalf(), /\{"size":4\}/);
    assert.equal(half.stream.rstCode, http2.constants.NGHTTP2_NO_ERROR);

    // 3) SSE long-lived stream + peer RST_STREAM cancellation notifies server immediately.
    const sse = await f.stream(f.arrivals[0], 'inproc.invalid:1');
    assert.equal(sse.status, 200);
    const readSse = f.read(sse.stream);
    sse.stream.write('GET /sse HTTP/1.1\r\nHost: mcp.local\r\n\r\n');
    await f.until(() => readSse().includes('data: tick-1\n\n'), 'SSE event stream');
    assert.equal(carrier.size, 1);
    sse.stream.destroy(new Error('cancel'));
    await f.until(() => sseClosed === 1 && carrier.size === 0, 'SSE closed on reset');

    // 4) Sync throw or async rejection from accept() resets the stream and leaves carrier healthy.
    for (const bad of ['sync-fail.invalid:1', 'async-fail.invalid:1']) {
      const failed = await f.stream(f.arrivals[0], bad);
      assert.equal(failed.status, 200);
      await closed(failed.stream);
      assert.notEqual(failed.stream.rstCode, http2.constants.NGHTTP2_NO_ERROR);
    }
    await f.until(() => carrier.size === 0, 'failed streams cleaned up');

    // 5) Closing the carrier terminates active in-process streams cleanly.
    const active = await f.stream(f.arrivals[0], 'inproc.invalid:1');
    const readActive = f.read(active.stream);
    active.stream.write('GET /sse HTTP/1.1\r\nHost: mcp.local\r\n\r\n');
    await f.until(() => readActive().includes('data: first\n\n'), 'second SSE active');
    assert.equal(carrier.size, 1);
    carrier.close();
    await f.until(() => sseClosed === 2 && carrier.size === 0, 'SSE closed on carrier close');
  },
);
