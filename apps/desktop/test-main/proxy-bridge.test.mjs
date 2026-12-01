import { failureText } from '../electron/words.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  certificateMatches,
  connectService,
  connectionWaits,
  controlTlsOptions,
  openProxyBridge,
} from '../electron/proxy-bridge.mjs';
import { WebSocket } from 'ws';

test('WSS pin comparison rejects empty, malformed and mismatched fingerprints', () => {
  const pin = Array(32).fill('AB').join(':');
  assert.equal(certificateMatches(pin, pin.toLowerCase().replaceAll(':', '')), true);
  assert.equal(certificateMatches(pin, 'invalid'), false);
  assert.equal(certificateMatches(undefined, pin), false);
  assert.equal(certificateMatches('CD'.repeat(32), pin), false);
  assert.equal(certificateMatches(':'.repeat(64), ':'.repeat(64)), false);
});
test('native desktop refuses plaintext control connections', async () => {
  await assert.rejects(
    openProxyBridge({ url: 'ws://example.com/ws', fingerprint: 'AB'.repeat(32) }, {}),
    (error) => /WSS/.test(failureText(error)),
  );
});
test('empty certificate pin enables strict CA verification; malformed pins never disable verification', () => {
  assert.deepEqual(controlTlsOptions({ fingerprint: '' }), { rejectUnauthorized: true });
  assert.deepEqual(controlTlsOptions({}), { rejectUnauthorized: true });
  assert.deepEqual(controlTlsOptions({ fingerprint: 'AB'.repeat(32) }), {
    rejectUnauthorized: false,
  });
  assert.throws(
    () => controlTlsOptions({ fingerprint: 'invalid' }),
    (error) => /SHA256/.test(failureText(error)),
  );
});
test('local browser test bridge only accepts its explicitly configured origin', async () => {
  const bridge = await openProxyBridge(
    { url: 'wss://127.0.0.1:1/ws', fingerprint: 'AB'.repeat(32) },
    {},
    () => {},
    ['http://127.0.0.1:15873'],
  );
  try {
    const socket = new WebSocket(bridge.url, { origin: 'http://untrusted.example' });
    await assert.rejects(
      new Promise((resolve, reject) => {
        socket.once('open', resolve);
        socket.once('error', reject);
      }),
      /403/,
    );
  } finally {
    await bridge.close();
  }
});

test('connection waits take the defaults unless given sensible seconds, and the whole outlasts SSH', () => {
  assert.deepEqual(connectionWaits(undefined), { connect: 15000, ssh: 10000, ready: 45000 });
  assert.deepEqual(connectionWaits({ connect: 4, ssh: '30', ready: 601 }), {
    connect: 15000,
    ssh: 10000,
    ready: 45000,
  });
  assert.deepEqual(connectionWaits({ connect: 30, ssh: 40, ready: 50 }), {
    connect: 30000,
    ssh: 40000,
    ready: 75000,
  });
});

test('a service named by its address has its certificate checked against that address, directly or through a proxy', async (t) => {
  const {
    createServer: createTlsServer,
    getCACertificates,
    setDefaultCACertificates,
  } = await import('node:tls');
  const { connect: connectTcp, createServer: createTcpServer } = await import('node:net');
  const { once } = await import('node:events');
  const { ca, custom } = await import('../../server/test/fixtures/web-certificates.ts');
  const previous = getCACertificates('default');
  setDefaultCACertificates([ca]);
  t.after(() => setDefaultCACertificates(previous));
  // A certificate the CA signed for another name: refused, and the refusal names what it was checked against.
  const service = createTlsServer(custom);
  service.listen(0, '127.0.0.1');
  await once(service, 'listening');
  const proxy = createTcpServer((client) => {
    client.once('data', () => {
      const target = connectTcp(service.address().port, '127.0.0.1', () => {
        client.write('HTTP/1.1 200 Connection established\r\n\r\n');
        client.pipe(target).pipe(client);
      });
      target.on('error', () => client.destroy());
    });
    client.on('error', () => {});
  });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  t.after(() => {
    service.close();
    proxy.close();
  });
  const address = new URL(`wss://127.0.0.1:${service.address().port}/ws`);
  for (const resolveProxy of [undefined, async () => `PROXY localhost:${proxy.address().port}`]) {
    const socket = await connectService(address, {}, resolveProxy);
    const [error] = await once(socket, 'error');
    socket.destroy();
    assert.equal(error.code, 'ERR_TLS_CERT_ALTNAME_INVALID');
    assert.equal(error.host, '127.0.0.1');
  }
});
