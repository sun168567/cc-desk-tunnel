import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { normalizeRemote, reportedRemote } from '@cc-desk-tunnel/protocol';
import { SessionStore } from '../src/store.ts';
import { cliSettings } from '../src/claude.ts';
import { terminalArguments } from '../src/native-terminal.ts';
import { terminalSettings } from '../src/terminal-transcript.ts';
import { sessionPrompt } from '../src/session-prompt.ts';
import { OPEN_IN_DATA, confinement } from '../src/confinement.ts';
import {
  defaultMemoryDirectory,
  memoryDirectory,
  mergeMemory,
  overfull,
} from '../src/shared-memory.ts';

const desktop = { id: randomUUID(), name: '台式机' };
const laptop = { id: randomUUID(), name: '笔记本' };
const server = { id: randomUUID(), name: '服务端', platform: 'linux' as const };

function temporary(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'cc-desk-tunnel-memory-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}
function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'cc-desk-tunnel-memory-'));
  const claudeConfig = join(directory, 'claude');
  const store = new SessionStore(join(directory, 'data'), { claudeConfig });
  t.after(() => {
    store.close();
    rmSync(directory, { recursive: true, force: true });
  });
  // Puts a memory where Claude Code keeps it by itself for a project's directory.
  const remember = (device: { id: string }, path: string, files: Record<string, string>) => {
    const root = store
      .projects()
      .find((project) => project.device.id === device.id && project.path === path)!.root;
    const dir = defaultMemoryDirectory(join(store.directory, 'native', root), claudeConfig);
    mkdirSync(dir, { recursive: true });
    for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
    return dir;
  };
  const project = (device: { id: string }, path: string) =>
    store.projects().find((each) => each.device.id === device.id && each.path === path)!;
  const groupDir = (device: { id: string }, path: string) =>
    memoryDirectory(store.directory, project(device, path).memory!.group);
  return { store, remember, project, groupDir };
}
const session = (store: SessionStore, path: string, device: { id: string; name: string }) =>
  store.create(randomUUID(), '会话', path, device);
const files = (dir: string) => readdirSync(dir).sort();
const memory = (name: string, modified: string, body: string) =>
  `---\nname: ${name}\ndescription: about ${name}\nmetadata:\n  type: project\n  modified: ${modified}\n---\n${body}\n`;

test('remote addresses of one repository come to the same, credentials and all left out', () => {
  for (const address of [
    'git@GitHub.com:owner/repo.git',
    'ssh://git@github.com:22/owner/repo.git',
    'https://github.com/owner/repo',
    'https://user:secret@github.com:443/owner/repo.git/',
    'git://github.com/owner/repo/',
  ])
    assert.equal(normalizeRemote(address), 'github.com/owner/repo', address);
  assert.equal(
    normalizeRemote('https://gitlab.example/group/sub/project.git'),
    'gitlab.example/group/sub/project',
  );
  assert.notEqual(normalizeRemote('git@github.com:fork/repo.git'), 'github.com/owner/repo');
  for (const local of [
    '/srv/git/repo.git',
    'C:\\repos\\a.git',
    'C:/repos/a',
    'file:///srv/repo',
    '',
    'host:',
  ])
    assert.equal(normalizeRemote(local), undefined, local);
});

test('the service takes a remote as a device reports it: already normalized, or still as Git has it', () => {
  // What a device sends is what `normalizeRemote` gave, which that would not read a second time.
  for (const address of [
    'git@github.com:Owner/Repo.git',
    'https://me:secret@gitlab.example/组/项目/',
  ]) {
    const sent = normalizeRemote(address)!;
    assert.equal(normalizeRemote(sent), undefined, sent);
    assert.equal(reportedRemote(sent), sent);
    assert.equal(reportedRemote(address), sent);
  }
  // Not what `normalizeRemote` gives, and no address either.
  for (const not of ['GitHub.com/owner/repo', 'github.com/owner/repo.git', 'C:\\repos\\a', ''])
    assert.equal(reportedRemote(not), undefined, not);
});

test('projects with the same remote come to share one memory; one alone or without a remote keeps its own', (t) => {
  const { store, remember, project, groupDir } = fixture(t);
  const a = session(store, 'D:\\work\\app', desktop);
  session(store, '/home/me/app', laptop);
  session(store, 'D:\\work\\other', desktop);
  assert.equal(store.remote(desktop.id, 'D:\\work\\app', 'github.com/me/app'), true);
  // Reported again, nothing changes; the only one with its remote has no group.
  assert.equal(store.remote(desktop.id, 'd:/work/app/', 'github.com/me/app'), false);
  assert.equal(project(desktop, 'D:\\work\\app').memory, undefined);
  assert.equal(store.memoryOf(a), undefined);
  remember(desktop, 'D:\\work\\app', { 'MEMORY.md': '- [甲](a.md) — 甲\n', 'a.md': 'A\n' });
  remember(laptop, '/home/me/app', { 'MEMORY.md': '- [乙](b.md) — 乙\n', 'b.md': 'B\n' });
  store.remote(laptop.id, '/home/me/app', 'github.com/me/app');
  store.remote(desktop.id, 'D:\\work\\other', null);
  const group = project(desktop, 'D:\\work\\app').memory!.group;
  assert.equal(project(laptop, '/home/me/app').memory?.group, group);
  assert.equal(project(laptop, '/home/me/app').memory?.manual, undefined);
  assert.equal(project(desktop, 'D:\\work\\other').memory, undefined);
  // What each had is in the group's memory now.
  assert.deepEqual(files(groupDir(desktop, 'D:\\work\\app')), ['MEMORY.md', 'a.md', 'b.md']);
  assert.equal(
    readFileSync(join(groupDir(desktop, 'D:\\work\\app'), 'MEMORY.md'), 'utf8'),
    '- [甲](a.md) — 甲\n- [乙](b.md) — 乙\n',
  );
  assert.deepEqual(store.memoryOf(store.get(a.id).session), {
    directory: memoryDirectory(store.directory, group),
    shared: true,
  });
  // A third with the same remote joins the group there is.
  session(store, 'E:\\clone\\app', desktop);
  store.remote(desktop.id, 'E:\\clone\\app', 'github.com/me/app');
  assert.equal(project(desktop, 'E:\\clone\\app').memory?.group, group);
  // A folder that is no project is not taken in.
  assert.equal(store.remote(laptop.id, '/tmp/elsewhere', 'github.com/me/app'), false);
});

test('a project linked by hand shares the memory of another, also of a computer away; taken out, it is not put back', (t) => {
  const { store, remember, project, groupDir } = fixture(t);
  session(store, 'D:\\notes', desktop);
  session(store, '/home/me/notes', laptop);
  remember(laptop, '/home/me/notes', { 'MEMORY.md': '- [笔记](n.md)\n', 'n.md': 'N\n' });
  store.linkMemory(desktop.id, 'D:\\notes', { deviceId: laptop.id, path: '/home/me/notes' });
  const linked = project(desktop, 'D:\\notes').memory!;
  assert.equal(linked.manual, true);
  // The other project gets the group, keeping what it remembered; the remote does not decide for it.
  assert.equal(project(laptop, '/home/me/notes').memory?.group, linked.group);
  assert.equal(project(laptop, '/home/me/notes').memory?.manual, undefined);
  assert.deepEqual(files(groupDir(desktop, 'D:\\notes')), ['MEMORY.md', 'n.md']);
  assert.throws(
    () => store.linkMemory(desktop.id, 'D:\\notes', { deviceId: desktop.id, path: 'd:/notes' }),
    { code: 'memory_same' },
  );
  assert.throws(
    () => store.linkMemory(desktop.id, 'D:\\notes', { deviceId: laptop.id, path: '/nowhere' }),
    { code: 'not_found' },
  );

  // Taken out: a group of its own, a copy of the memory it shared.
  store.unlinkMemory(desktop.id, 'D:\\notes');
  const apart = project(desktop, 'D:\\notes').memory!;
  assert.notEqual(apart.group, linked.group);
  assert.equal(apart.manual, true);
  assert.deepEqual(files(groupDir(desktop, 'D:\\notes')), ['MEMORY.md', 'n.md']);
  assert.throws(() => store.unlinkMemory(desktop.id, 'D:\\notes'), { code: 'memory_not_shared' });
  // The same remote on both no longer brings it back.
  store.remote(laptop.id, '/home/me/notes', 'github.com/me/notes');
  store.remote(desktop.id, 'D:\\notes', 'github.com/me/notes');
  assert.equal(project(desktop, 'D:\\notes').memory?.group, apart.group);
  // Linked again by hand, it is.
  store.linkMemory(desktop.id, 'D:\\notes', { deviceId: laptop.id, path: '/home/me/notes' });
  assert.equal(project(desktop, 'D:\\notes').memory?.group, linked.group);
  // Taking a project out writes nothing where Claude Code keeps memory by itself.
  assert.equal(existsSync(join(store.directory, '..', 'claude', 'projects')), true);
  const own = readdirSync(join(store.directory, '..', 'claude', 'projects'));
  assert.equal(own.length, 1);
});

test('a session uses the memory of the project chosen for it, or its own again', (t) => {
  const { store, project } = fixture(t);
  const plain = store.createOnServer(randomUUID(), '普通会话', server);
  session(store, 'D:\\app', desktop);
  const inApp = session(store, 'D:\\app', desktop);
  assert.equal(store.memoryOf(plain), undefined);
  const bound = store.sessionMemory(plain.id, { deviceId: desktop.id, path: 'D:\\app' });
  assert.deepEqual(bound.memory, { device: desktop.id, path: 'D:\\app' });
  const group = project(desktop, 'D:\\app').memory!.group;
  // The project gets a group for it, which its own sessions use as well, as not shared with another.
  assert.deepEqual(store.memoryOf(bound), {
    directory: memoryDirectory(store.directory, group),
    shared: true,
  });
  assert.deepEqual(store.memoryOf(store.get(inApp.id).session), {
    directory: memoryDirectory(store.directory, group),
    shared: false,
  });
  // A session given its own project, or none, uses its own project's again.
  assert.equal(
    store.sessionMemory(inApp.id, { deviceId: desktop.id, path: 'd:/app' }).memory,
    undefined,
  );
  assert.equal(store.sessionMemory(plain.id, null).memory, undefined);
  assert.equal(store.memoryOf(store.get(plain.id).session), undefined);
  assert.throws(() => store.sessionMemory(plain.id, { deviceId: desktop.id, path: 'D:\\x' }), {
    code: 'not_found',
  });
});

test('a session moved on with its history keeps its first project’s shared memory, unless it is in a group now', (t) => {
  const { store, project } = fixture(t);
  const moved = session(store, 'D:\\grouped', desktop);
  session(store, '/home/me/grouped', laptop);
  store.linkMemory(laptop.id, '/home/me/grouped', { deviceId: desktop.id, path: 'D:\\grouped' });
  const first = project(desktop, 'D:\\grouped').memory!.group;
  store.append(moved.id, randomUUID(), {
    type: 'native.session',
    nativeSessionId: moved.id,
  } as never);
  store.move(moved.id, 'D:\\plain', desktop);
  assert.equal(
    store.memoryOf(store.get(moved.id).session)?.directory,
    memoryDirectory(store.directory, first),
  );
  session(store, '/home/me/plain', laptop);
  store.linkMemory(desktop.id, 'D:\\plain', { deviceId: laptop.id, path: '/home/me/plain' });
  assert.equal(
    store.memoryOf(store.get(moved.id).session)?.directory,
    memoryDirectory(store.directory, project(desktop, 'D:\\plain').memory!.group),
  );
});

test('a project moved to another folder takes its memory and the sessions that chose it along', (t) => {
  const { store, project } = fixture(t);
  session(store, 'D:\\old', desktop);
  session(store, '/home/me/old', laptop);
  store.linkMemory(laptop.id, '/home/me/old', { deviceId: desktop.id, path: 'D:\\old' });
  const plain = store.createOnServer(randomUUID(), '普通会话', server);
  store.sessionMemory(plain.id, { deviceId: desktop.id, path: 'D:\\old' });
  const group = project(desktop, 'D:\\old').memory!.group;
  store.moveProject('D:\\old', 'D:\\new', desktop);
  assert.equal(project(desktop, 'D:\\new').memory?.group, group);
  assert.deepEqual(store.get(plain.id).session.memory, { device: desktop.id, path: 'D:\\new' });
  assert.equal(
    store.memoryOf(store.get(plain.id).session)?.directory,
    memoryDirectory(store.directory, group),
  );
});

test('memories merge file by file: the newer keeps a name, the other is kept beside it, and again changes nothing', (t) => {
  const directory = temporary(t);
  const from = join(directory, 'from');
  const into = join(directory, 'into');
  mkdirSync(from);
  mkdirSync(into);
  writeFileSync(
    join(into, 'MEMORY.md'),
    '# Memory\n- [风格](style.md) — 我们的写法\n- [构建](build.md) — 怎么构建\n',
  );
  writeFileSync(join(into, 'style.md'), memory('style', '2026-12-01T00:00:00Z', '用两个空格'));
  writeFileSync(join(into, 'build.md'), memory('build', '2026-12-10T00:00:00Z', 'npm run build'));
  writeFileSync(join(into, 'same.md'), 'same\n');
  writeFileSync(
    join(from, 'MEMORY.md'),
    '# Memory\n\n- [风格](style.md) — 另一台的写法\n- [构建](build.md) — 旧的构建\n- [测试](test.md) — 怎么测试\n- [同样](same.md)\n',
  );
  // Newer than the group's: it takes the name.
  writeFileSync(join(from, 'style.md'), memory('style', '2026-12-05T00:00:00Z', '用四个空格'));
  // Older than the group's: kept beside it.
  writeFileSync(join(from, 'build.md'), memory('build', '2026-11-01T00:00:00Z', 'make'));
  writeFileSync(join(from, 'test.md'), 'npm test\n');
  writeFileSync(join(from, 'same.md'), 'same\n');
  // No `modified` in either: the files' own times decide.
  writeFileSync(join(into, 'plain.md'), 'into\n');
  writeFileSync(join(from, 'plain.md'), 'from\n');
  utimesSync(join(into, 'plain.md'), new Date('2026-01-01'), new Date('2026-01-01'));
  utimesSync(join(from, 'plain.md'), new Date('2026-02-01'), new Date('2026-02-01'));
  mkdirSync(join(from, 'notes'));
  writeFileSync(join(from, 'notes', 'deep.md'), 'deep\n');

  mergeMemory(from, into);
  const index = readFileSync(join(into, 'MEMORY.md'), 'utf8');
  assert.deepEqual(files(into), [
    'MEMORY.md',
    'build-2.md',
    'build.md',
    'notes',
    'plain-2.md',
    'plain.md',
    'same.md',
    'style-2.md',
    'style.md',
    'test.md',
  ]);
  assert.match(readFileSync(join(into, 'style.md'), 'utf8'), /四个空格/);
  assert.match(readFileSync(join(into, 'style-2.md'), 'utf8'), /两个空格/);
  assert.match(readFileSync(join(into, 'build.md'), 'utf8'), /npm run build/);
  assert.match(readFileSync(join(into, 'build-2.md'), 'utf8'), /make/);
  assert.equal(readFileSync(join(into, 'plain.md'), 'utf8'), 'from\n');
  assert.equal(readFileSync(join(into, 'plain-2.md'), 'utf8'), 'into\n');
  assert.equal(readFileSync(join(into, 'notes', 'deep.md'), 'utf8'), 'deep\n');
  assert.equal(
    index,
    '# Memory\n- [风格](style.md) — 另一台的写法\n- [构建](build.md) — 怎么构建\n' +
      '- [测试](test.md) — 怎么测试\n- [同样](same.md)\n' +
      '- [构建](build-2.md) — 旧的构建\n- [plain-2.md](plain-2.md)\n- [风格](style-2.md) — 我们的写法\n',
  );
  // The source is left as it was.
  assert.deepEqual(files(from), [
    'MEMORY.md',
    'build.md',
    'notes',
    'plain.md',
    'same.md',
    'style.md',
    'test.md',
  ]);
  // Again: nothing changes.
  mergeMemory(from, into);
  assert.equal(readFileSync(join(into, 'MEMORY.md'), 'utf8'), index);
  assert.equal(files(into).length, 10);
  // A memory that is not there brings nothing; a group without an index takes the other's as it is.
  mergeMemory(join(directory, 'missing'), into);
  const fresh = join(directory, 'fresh');
  mergeMemory(from, fresh);
  assert.equal(
    readFileSync(join(fresh, 'MEMORY.md'), 'utf8'),
    readFileSync(join(from, 'MEMORY.md'), 'utf8'),
  );
});

test('an index longer than Claude Code reads is told', (t) => {
  const directory = temporary(t);
  assert.equal(overfull(directory), false);
  writeFileSync(join(directory, 'MEMORY.md'), '- line\n'.repeat(200));
  assert.equal(overfull(directory), false);
  writeFileSync(join(directory, 'MEMORY.md'), '- line\n'.repeat(201));
  assert.equal(overfull(directory), true);
  writeFileSync(join(directory, 'MEMORY.md'), `${'x'.repeat(25_001)}\n`);
  assert.equal(overfull(directory), true);
});

test('the overfull index of a group shows on its projects', (t) => {
  const { store, project, groupDir } = fixture(t);
  session(store, 'D:\\app', desktop);
  session(store, '/home/me/app', laptop);
  store.linkMemory(desktop.id, 'D:\\app', { deviceId: laptop.id, path: '/home/me/app' });
  assert.equal(project(desktop, 'D:\\app').memory?.overfull, undefined);
  writeFileSync(join(groupDir(desktop, 'D:\\app'), 'MEMORY.md'), '- line\n'.repeat(300));
  assert.equal(project(desktop, 'D:\\app').memory?.overfull, true);
  assert.equal(project(laptop, '/home/me/app').memory?.overfull, true);
});

test('a session that shares a memory starts with it named in its settings, in chat and in a terminal, and is told', (t) => {
  const directory = temporary(t);
  const shared = '/data/memory/group';
  assert.equal(cliSettings(undefined), undefined);
  assert.deepEqual(cliSettings(undefined, undefined, undefined, shared), {
    autoMemoryDirectory: shared,
  });
  const provider = join(directory, 'provider.json');
  writeFileSync(provider, JSON.stringify({ env: { A: '1' } }));
  assert.deepEqual(cliSettings(provider, undefined, '/help', shared), {
    env: { A: '1' },
    permissions: { allow: ['Read(//help/**)'] },
    autoMemoryDirectory: shared,
  });
  assert.equal('autoMemoryDirectory' in cliSettings(provider, undefined, '/help')!, false);
  const file = join(directory, 'terminal.json');
  terminalSettings(
    file,
    join(directory, 'hooks'),
    provider,
    undefined,
    join(directory, 'none'),
    undefined,
    undefined,
    undefined,
    undefined,
    shared,
  );
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).autoMemoryDirectory, shared);
  terminalSettings(file, join(directory, 'hooks'), provider, undefined, join(directory, 'none'));
  assert.equal('autoMemoryDirectory' in JSON.parse(readFileSync(file, 'utf8')), false);

  const told = /auto memory here is shared/;
  assert.match(sessionPrompt('D:\\app', randomUUID(), undefined, undefined, undefined, true), told);
  assert.doesNotMatch(sessionPrompt('D:\\app', randomUUID()), told);
  const terminal = {
    id: randomUUID(),
    title: '会话',
    autoTitle: false,
    projectPath: 'D:\\app',
    permissionMode: 'auto' as const,
    model: null,
    effort: null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    activeRun: null,
  };
  const options = { executable: 'claude' };
  const prompt = (args: string[]) => args[args.indexOf('--append-system-prompt') + 1];
  assert.match(
    prompt(
      terminalArguments(options, terminal, {
        resume: false,
        settingsPath: file,
        memoryShared: true,
      }),
    ),
    told,
  );
  assert.doesNotMatch(
    prompt(terminalArguments(options, terminal, { resume: false, settingsPath: file })),
    told,
  );
});

test('the shared memories are open to the confined CLI, made before it is confined', (t) => {
  const directory = temporary(t);
  assert.ok(OPEN_IN_DATA.includes('memory'));
  const { rules } = confinement({ dataDir: directory, secrets: [], python: 'python3' });
  assert.ok(existsSync(join(directory, 'memory')));
  assert.equal(rules[rules.indexOf(join(directory, 'memory')) - 1], '--open');
});
