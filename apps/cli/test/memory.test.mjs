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
import { memoryCommand, projectHere, projectsNamed, sessionMemoryLine } from '../src/memory.mjs';

// `ccdt memory` against a service of the offline simulation, with this computer and a laptop as the service meets
// them: the laptop sends what its client would, this computer is ccdt's own connection.
const token = 'memory-test-' + randomUUID();
const windows = process.platform === 'win32';
const app = windows ? 'D:\\work\\app' : '/work/app';
const notes = windows ? 'D:\\work\\notes' : '/work/notes';
const plain = windows ? 'D:\\work\\plain' : '/work/plain';

async function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'ccdt-memory-test-'));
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
  // Another computer, or this one's own client, sending what it would.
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
    const answers = new Map();
    socket.on('message', (raw) => {
      const message = JSON.parse(String(raw));
      answers.get(message.requestId)?.(message);
    });
    return {
      send: (message) => socket.send(JSON.stringify(message)),
      request: (message) =>
        new Promise((done) => {
          const requestId = randomUUID();
          answers.set(requestId, done);
          socket.send(JSON.stringify({ requestId, ...message }));
        }),
    };
  }
  // What a command prints, from the folder given.
  async function memory(values, args, { here = app, readOrigin = async () => null } = {}) {
    const out = [];
    const err = [];
    const code = await memoryCommand(
      {
        here,
        deviceId,
        connect,
        out: (text) => out.push(text),
        err: (text) => err.push(text),
        readOrigin,
      },
      values,
      args,
    );
    return { code, out: out.join('\n'), err: err.join('\n') };
  }
  return { connect, computer, memory, deviceId };
}

test('ccdt memory: a folder in no project, one alone, and one shared by its repository, also from a folder inside', async (t) => {
  const f = await fixture(t);
  const desk = await f.computer(f.deviceId, hostname());
  let result = await f.memory({}, [], { here: plain });
  assert.equal(result.code, 0);
  assert.match(result.err, /不在已登记的项目里/);
  result = await f.memory({ json: true }, [], { here: plain });
  assert.deepEqual(JSON.parse(result.out), { project: null, folder: plain });

  await desk.request({ type: 'project.add', path: app });
  result = await f.memory({}, []);
  assert.match(result.out, /项目：app/);
  assert.match(result.out, /还没有/);
  assert.match(result.out, /记忆：单独一份/);
  assert.match(result.out, /ccdt memory link <项目>/);

  const laptop = await f.computer(randomUUID(), 'laptop');
  await laptop.request({ type: 'project.add', path: '/home/me/app' });
  laptop.send({
    type: 'project.remotes',
    remotes: [{ path: '/home/me/app', remote: 'git@github.com:me/app.git' }],
  });
  // The remote of this computer's project reaches the service as ccdt connects; the state waits for it.
  const later = setTimeout(
    () =>
      desk.send({
        type: 'project.remotes',
        remotes: [{ path: app, remote: 'https://github.com/me/app' }],
      }),
    300,
  );
  t.after(() => clearTimeout(later));
  result = await f.memory({}, [], {
    here: join(app, 'src'),
    readOrigin: async () => 'https://github.com/me/app.git',
  });
  assert.match(result.out, /仓库地址：github\.com\/me\/app/);
  assert.match(result.out, /和下面 1 个项目共用一份/);
  assert.match(result.out, /laptop · app\s+同一仓库地址\s+\/home\/me\/app/);
  assert.match(result.out, /ccdt memory unlink/);
  result = await f.memory({ json: true }, []);
  assert.deepEqual(JSON.parse(result.out), {
    project: { computer: hostname(), name: 'app', path: app },
    remote: 'github.com/me/app',
    memory: 'shared',
    shared_with: [{ computer: 'laptop', name: 'app', path: '/home/me/app', reason: 'remote' }],
    index_too_long: false,
  });

  // A session of the project starts its terminal with a line that says so.
  const service = await f.connect();
  const { sessionId } = await service.request({
    type: 'session.create',
    title: '改一下',
    projectPath: app,
  });
  await new Promise((done) => setTimeout(done, 50));
  assert.equal(
    sessionMemoryLine(service.sessions.get(sessionId), service.projects, service.serverDeviceId),
    '记忆和 laptop · app 共用 · ccdt memory 查看或取消',
  );
});

test('ccdt memory link, unlink and use: by path, by computer and path, refusing to guess', async (t) => {
  const f = await fixture(t);
  const desk = await f.computer(f.deviceId, hostname());
  const laptop = await f.computer(randomUUID(), 'laptop');
  await desk.request({ type: 'project.add', path: app });
  await desk.request({ type: 'project.add', path: notes });
  await laptop.request({ type: 'project.add', path: '/home/me/notes' });
  await laptop.request({ type: 'project.add', path: '/home/me/app', name: 'mobile' });

  // `notes` is the name of a project of each computer: both are listed, none is chosen.
  await assert.rejects(f.memory({}, ['link', 'notes']), (error) => {
    assert.match(error.message, /对得上不止一个项目/);
    assert.match(error.message, new RegExp(`${hostname()}:${notes.replaceAll('\\', '\\\\')}`));
    assert.match(error.message, /laptop:\/home\/me\/notes/);
    return true;
  });
  await assert.rejects(f.memory({}, ['link', 'nowhere']), /没有找到项目“nowhere”/);
  // Away from a terminal, a link to no project named lists those to choose from.
  await assert.rejects(f.memory({}, ['link']), (error) => {
    assert.equal(error.exit, 2);
    assert.match(error.message, /laptop:\/home\/me\/app\s+mobile/);
    return true;
  });
  await assert.rejects(f.memory({}, ['unlink']), /没有和别的项目共用记忆/);

  let result = await f.memory({}, ['link', 'laptop:/home/me/notes']);
  assert.equal(result.code, 0);
  assert.match(result.err, /「app」现在和 laptop · notes 共用记忆（手动关联）/);
  result = await f.memory({}, []);
  assert.match(result.out, /laptop · notes\s+手动关联/);

  // A project's name alone, where one project has it; and a relative path of this computer.
  result = await f.memory({}, ['link', 'mobile'], { here: notes });
  assert.match(result.err, /「notes」现在和 laptop · mobile 共用记忆/);
  result = await f.memory({}, ['unlink'], { here: notes });
  assert.match(result.err, /「notes」改用自己的一份记忆/);
  result = await f.memory({ json: true }, [], { here: notes });
  assert.equal(JSON.parse(result.out).memory, 'own');
  assert.equal(JSON.parse(result.out).unlinked, true);
  result = await f.memory({}, ['link', join('..', 'app')], { here: notes });
  assert.match(result.err, /「notes」现在和 .* · app 共用记忆/);

  // A session uses another project's memory, and its own again.
  const service = await f.connect();
  const { sessionId } = await service.request({
    type: 'session.create',
    title: '看看',
    projectPath: plain,
  });
  await assert.rejects(f.memory({}, ['use', 'mobile']), (error) => error.exit === 2);
  result = await f.memory({ session: sessionId.slice(0, 8) }, ['use', 'mobile']);
  assert.match(result.err, /会话「看看」改用 laptop · mobile 的记忆/);
  await new Promise((done) => setTimeout(done, 50));
  assert.equal(
    sessionMemoryLine(service.sessions.get(sessionId), service.projects, service.serverDeviceId),
    `记忆用的是 laptop · mobile 的（为这个会话选的）· ccdt memory use default --session ${sessionId.slice(0, 8)} 恢复`,
  );
  result = await f.memory({ session: sessionId }, ['use', 'default']);
  assert.match(result.err, /恢复用默认的记忆/);
  await new Promise((done) => setTimeout(done, 50));
  assert.equal(
    sessionMemoryLine(service.sessions.get(sessionId), service.projects, service.serverDeviceId),
    undefined,
  );
  assert.equal((await f.memory({}, ['forget'])).code, 2);
});

test('a project is the folder or the nearest one around it, and named in any of the ways', () => {
  const device = (id, name = id) => ({ id, name });
  const projects = [
    { device: device('here', 'desk'), path: app, root: 'a', createdAt: '' },
    { device: device('here', 'desk'), path: join(app, 'sub'), root: 'b', createdAt: '' },
    { device: device('srv'), path: '/srv/app', root: 'c', createdAt: '' },
  ];
  assert.equal(projectHere(projects, 'here', join(app, 'src'))?.root, 'a');
  assert.equal(projectHere(projects, 'here', join(app, 'sub', 'x'))?.root, 'b');
  assert.equal(projectHere(projects, 'here', `${app}x`), undefined);
  assert.equal(projectHere(projects, 'other', app), undefined);
  const where = { here: app, deviceId: 'here', serverDeviceId: 'srv' };
  // The service's own computer goes by the word the desktop client gives it, or its name.
  assert.deepEqual(
    projectsNamed(projects, '服务端:/srv/app', where).map((project) => project.root),
    ['c'],
  );
  assert.deepEqual(
    projectsNamed(projects, 'srv:/srv/app', where).map((project) => project.root),
    ['c'],
  );
  assert.deepEqual(
    projectsNamed(projects, 'sub', where).map((project) => project.root),
    ['b'],
  );
  assert.deepEqual(
    projectsNamed(projects, 'app', where).map((project) => project.root),
    ['a', 'c'],
  );
  if (windows)
    assert.deepEqual(
      projectsNamed(projects, 'd:/WORK/app/', where).map((project) => project.root),
      ['a'],
    );
});
