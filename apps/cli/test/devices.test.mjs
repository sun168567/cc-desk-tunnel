import './zh.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { PROTOCOL_VERSION } from '@cc-desk-tunnel/protocol';
import { WebSocket } from 'ws';
import { createProxyServer } from '../../server/src/server.ts';
import { Service } from '../src/connection.mjs';
import { computersNamed, devicesCommand } from '../src/devices.mjs';

// `ccdt devices` against a service of the offline simulation, with this computer as ccdt's own connection and a
// laptop sending what its client would.
const token = 'devices-test-' + randomUUID();

async function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'ccdt-devices-test-'));
  const server = createProxyServer({ token, dataDir: directory, stepMs: 2 });
  const url = (await server.listen(0)).replace('http', 'ws') + '/ws';
  const deviceId = randomUUID();
  const closing = [];
  t.after(async () => {
    for (const close of closing) close();
    await server.close();
    rmSync(directory, { recursive: true, force: true });
  });
  async function connect() {
    const service = new Service();
    service.tunnel = false;
    service.bridge = { url, close: async () => {} };
    await service.open(token, deviceId);
    closing.push(() => service.end(false));
    return service;
  }
  async function computer(id, name) {
    const socket = new WebSocket(url);
    await new Promise((done) => socket.once('open', done));
    const ready = new Promise((done) =>
      socket.on('message', (raw) => {
        if (JSON.parse(String(raw)).type === 'ready') done();
      }),
    );
    socket.send(
      JSON.stringify({ type: 'auth', protocolVersion: PROTOCOL_VERSION, token, deviceName: name }),
    );
    socket.send(JSON.stringify({ type: 'device', id }));
    await ready;
    closing.push(() => socket.close());
    return socket;
  }
  async function devices(values, args) {
    const out = [];
    const err = [];
    const code = await devicesCommand(
      {
        deviceId,
        connect,
        out: (text) => out.push(text),
        err: (text) => err.push(text),
      },
      values,
      args,
    );
    return { code, out: out.join('\n'), err: err.join('\n') };
  }
  return { computer, devices, deviceId };
}

test('ccdt devices: lists the computers, names one by any of its names, and gives it its host name back', async (t) => {
  const f = await fixture(t);
  const laptopId = randomUUID();
  await f.computer(laptopId, 'LAPTOP-7Q2');
  await f.computer(randomUUID(), 'BUILD-01');
  let result = await f.devices({ json: true }, []);
  assert.equal(result.code, 0);
  let list = JSON.parse(result.out);
  const laptop = () => list.find((computer) => computer.id === laptopId);
  assert.equal(list[0].here, true);
  assert.equal(list[0].name, hostname());
  assert.deepEqual(
    { ...laptop(), id: undefined },
    {
      id: undefined,
      name: 'LAPTOP-7Q2',
      host: 'device-laptop-7q2',
      platform: 'win32',
      online: true,
      here: false,
    },
  );

  // Named by the host name Claude reaches it by.
  result = await f.devices({}, ['rename', 'device-laptop-7q2', '书房', '笔记本']);
  assert.equal(result.code, 0);
  assert.match(result.err, /现在叫“书房 笔记本”（主机名 LAPTOP-7Q2）/);
  list = JSON.parse((await f.devices({ json: true }, [])).out);
  assert.equal(laptop().name, '书房 笔记本');
  assert.equal(laptop().hostname, 'LAPTOP-7Q2');
  assert.equal(laptop().host, 'device-laptop-7q2');
  result = await f.devices({}, []);
  assert.match(result.out, /（这台电脑）/);
  assert.match(result.out, /书房 笔记本 +主机名 LAPTOP-7Q2 · 在线 · device-laptop-7q2/);

  // A name another computer has is refused; one that names nothing, or a subcommand there is none of, is told so.
  await assert.rejects(f.devices({}, ['rename', 'laptop-7q2', 'build-01']), /已有电脑叫“build-01”/);
  await assert.rejects(
    f.devices({}, ['rename', 'desktop-x', '书房']),
    (error) => error.exit === 2 && /没有找到电脑“desktop-x”/.test(error.message),
  );
  assert.equal((await f.devices({}, ['forget'])).code, 2);

  // Without a name, by its name now: its host name again.
  result = await f.devices({}, ['rename', '书房 笔记本']);
  assert.match(result.err, /恢复为主机名 LAPTOP-7Q2/);
  list = JSON.parse((await f.devices({ json: true }, [])).out);
  assert.equal(laptop().name, 'LAPTOP-7Q2');
  assert.equal(laptop().hostname, undefined);
});

test('a computer is named by its name, its host name, the host name Claude reaches it by, or the start of its ID', () => {
  const computers = [
    { id: 'a1b2c3d4-0000', name: '书房', hostname: 'LAPTOP-7Q2', host: 'device-laptop-7q2' },
    { id: 'a1ffffff-0000', name: 'DESK', host: 'device-desk' },
  ];
  const named = (word) => computersNamed(computers, word).map((computer) => computer.id);
  assert.deepEqual(named('书房'), ['a1b2c3d4-0000']);
  assert.deepEqual(named('laptop-7q2'), ['a1b2c3d4-0000']);
  assert.deepEqual(named('DEVICE-DESK'), ['a1ffffff-0000']);
  assert.deepEqual(named('a1b2'), ['a1b2c3d4-0000']);
  assert.deepEqual(named('a1'), []);
});
