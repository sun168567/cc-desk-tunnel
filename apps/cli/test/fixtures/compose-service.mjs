import { randomUUID, X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { writeFileSync } from 'node:fs';
import { createServer } from 'node:https';
import { join } from 'node:path';
import { PROTOCOL_VERSION } from '@cc-desk-tunnel/protocol';
import { WebSocketServer } from 'ws';
import { defaultCertificate } from '../../../server/test/fixtures/web-certificates.ts';

// Loopback protocol-34 stand-in. The fake carrier and token are scoped to the test directory.
export async function composeService(root, handle) {
  const https = createServer(defaultCertificate);
  const wss = new WebSocketServer({ server: https, path: '/ws' });
  https.listen(0, '127.0.0.1');
  await once(https, 'listening');
  const url = `wss://127.0.0.1:${https.address().port}/ws`;
  const fingerprint = new X509Certificate(defaultCertificate.cert).fingerprint256;
  const deviceId = randomUUID();
  const sessionId = randomUUID();
  const terminalId = randomUUID();
  const config = (extra = {}) =>
    writeFileSync(
      join(root, 'config.json'),
      JSON.stringify({
        servers: [{ url, fingerprint }],
        current: url,
        deviceId,
        language: 'zh-CN',
        ...extra,
      }),
    );
  config();
  writeFileSync(join(root, 'online.json'), JSON.stringify({ pid: process.pid, url }));
  wss.on('connection', (socket) => {
    const send = (message) => {
      if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(message));
    };
    const terminal = (type, fields) => send({ type, sessionId, terminalId, ...fields });
    socket.on('message', async (raw) => {
      const message = JSON.parse(raw);
      const answer = (fields) =>
        send({ type: 'response', requestId: message.requestId, ok: true, ...fields });
      if (message.type === 'auth') {
        send({
          type: 'ready',
          protocolVersion: PROTOCOL_VERSION,
          connectionId: randomUUID(),
          adapter: 'claude-code',
          version: '0.3.28',
          serverDeviceId: randomUUID(),
          sessions: [
            {
              id: sessionId,
              title: 'compose fixture',
              projectPath: root,
              activeRun: null,
              createdAt: '2026-12-01T00:00:00.000Z',
              updatedAt: '2026-12-01T00:00:00.000Z',
            },
          ],
          projects: [],
        });
      } else if (message.type === 'device') {
        send({ type: 'devices', devices: [{ id: deviceId, name: 'fixture', ready: true }] });
      } else if (message.type === 'service.update.check') answer();
      else await handle(message, { send, terminal, answer });
    });
  });
  return {
    config,
    sessionId,
    env: {
      HOME: root,
      APPDATA: root,
      XDG_CONFIG_HOME: root,
      CCDT_CONFIG_DIR: root,
      CCDT_TOKEN: 'fake-test-token',
      TERM: 'xterm-256color',
      LANG: 'C.UTF-8',
      PATH: process.env.PATH,
    },
    async close() {
      for (const client of wss.clients) client.terminate();
      await new Promise((resolve) => wss.close(resolve));
      await new Promise((resolve) => https.close(resolve));
    },
  };
}
