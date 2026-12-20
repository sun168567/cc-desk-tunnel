import assert from 'node:assert/strict';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Duplex, PassThrough } from 'node:stream';
import { test } from 'node:test';
import { createFiles, sftpRead } from '../electron/files.mjs';
import { FileService, sftpPath } from '../../server/src/files.ts';
import { failureText } from '../electron/words.mjs';
// What a failure says, in the catalogs' source language: the tests read its words.
const told = (pattern) => (error) => pattern.test(failureText(error));

// The service's side of the file connection, with OpenSSH's SFTP server as it finds one (Git's on Windows), joined
// to the client by a pair of streams instead of the service's WebSocket.
const sftpServer = [
  '/usr/lib/openssh/sftp-server',
  '/usr/libexec/openssh/sftp-server',
  '/usr/libexec/sftp-server',
  'C:/Program Files/Git/usr/lib/ssh/sftp-server.exe',
].find((path) => existsSync(path));
const skip = sftpServer ? false : 'no OpenSSH SFTP server on this machine';

async function fixture(t) {
  const base = mkdtempSync(join(tmpdir(), 'cc-files-'));
  const service = new FileService(join(base, 'data'), {
    sftpServer: [sftpServer],
    landlock: false,
  });
  mkdirSync(join(base, 'data'));
  await service.start();
  let opened = 0;
  const files = createFiles({
    open: async () => {
      opened++;
      const up = new PassThrough();
      const down = new PassThrough();
      service.serve(Duplex.from({ readable: up, writable: down }), () => service.ownServer());
      return Duplex.from({ readable: down, writable: up });
    },
  });
  t.after(() => {
    files.close();
    service.close();
    rmSync(base, { recursive: true, force: true });
  });
  const local = join(base, 'local');
  const remote = join(base, 'data', 'native', 'root');
  mkdirSync(local);
  mkdirSync(remote, { recursive: true });
  return { files, local, remote, at: (file) => sftpPath(file), opened: () => opened };
}

test(
  'lists, reads, makes, renames and removes files on the service and here alike',
  { skip, timeout: 30000 },
  async (t) => {
    const f = await fixture(t);
    writeFileSync(join(f.remote, 'notes.md'), '# 笔记\n');
    mkdirSync(join(f.remote, 'sub'));
    writeFileSync(join(f.remote, 'sub', 'inner.txt'), 'x');
    for (const [target, directory] of [
      ['server', f.at(f.remote)],
      ['local', f.remote],
    ]) {
      const entries = await f.files.list(target, directory);
      assert.deepEqual(
        entries.map(({ name, kind }) => [name, kind]).sort(),
        [
          ['notes.md', 'file'],
          ['sub', 'directory'],
        ],
        target,
      );
    }
    const read = await f.files.read('server', f.at(join(f.remote, 'notes.md')));
    assert.equal(read.bytes.toString(), '# 笔记\n');
    assert.equal(read.truncated, false);
    const part = await f.files.read('server', f.at(join(f.remote, 'notes.md')), 3);
    assert.deepEqual([part.bytes.length, part.size, part.truncated], [3, 9, true]);
    await f.files.mkdir('server', f.at(join(f.remote, 'made')));
    await f.files.rename('server', f.at(join(f.remote, 'made')), f.at(join(f.remote, 'renamed')));
    assert.deepEqual(await f.files.exists('server', f.at(f.remote), ['renamed', 'made']), [
      true,
      false,
    ]);
    // A directory goes with what is in it.
    await f.files.remove('server', [f.at(join(f.remote, 'sub')), f.at(join(f.remote, 'renamed'))]);
    assert.deepEqual(
      (await f.files.list('server', f.at(f.remote))).map((entry) => entry.name),
      ['notes.md'],
    );
    await assert.rejects(f.files.read('server', f.at(join(f.remote, 'gone.txt'))), told(/不存在/));
    // The panel's sessions share one connection.
    assert.equal(f.opened(), 1);
  },
);

test(
  'reads a file of many pieces up to the limit asked for, here and on the service',
  { skip, timeout: 30000 },
  async (t) => {
    const f = await fixture(t);
    const big = Buffer.alloc(3 * 1024 * 1024 + 5);
    for (let index = 0; index < big.length; index++)
      big[index] = (index * 31 + (index >> 15)) & 255;
    for (const directory of [f.local, f.remote]) {
      writeFileSync(join(directory, 'big.bin'), big);
      writeFileSync(join(directory, 'empty'), '');
    }
    for (const [target, at] of [
      ['server', (name) => f.at(join(f.remote, name))],
      ['local', (name) => join(f.local, name)],
    ]) {
      for (const [limit, length] of [
        [undefined, 2 * 1024 * 1024],
        [10 * 1024 * 1024, big.length],
        [3, 3],
      ]) {
        const read = await f.files.read(target, at('big.bin'), limit);
        assert.ok(read.bytes.equals(big.subarray(0, length)), `${target} ${limit}`);
        assert.deepEqual([read.size, read.truncated], [big.length, length < big.length]);
      }
      const empty = await f.files.read(target, at('empty'));
      assert.deepEqual([empty.bytes.length, empty.size, empty.truncated], [0, 0, false]);
      await assert.rejects(f.files.read(target, at('gone')), told(/不存在/));
    }
  },
);

// An SFTP server of its own, over a file in memory, that answers as told: less than asked for, or that the file has
// ended before the size it gave.
function fakeSftp(content, { size = content.length, short = () => false } = {}) {
  const asked = [];
  const sftp = {
    asked,
    closed: 0,
    stat: (_file, done) => setImmediate(done, null, { size }),
    open: (_file, _flags, done) => setImmediate(done, null, Buffer.from('h')),
    close: (_handle, done) => (sftp.closed++, setImmediate(done)),
    read(_handle, buffer, offset, length, position, done) {
      asked.push([position, length]);
      const count = Math.max(
        0,
        Math.min(length, content.length - position, short(asked.length) || length),
      );
      if (count) content.copy(buffer, offset, position, position + count);
      setImmediate(done, null, count);
    },
  };
  return sftp;
}

test('reads over SFTP all at once, asking again for what a short read left and ending where the file ends', async () => {
  const content = Buffer.alloc(100 * 1024);
  for (let index = 0; index < content.length; index++) content[index] = index % 251;
  // Four pieces asked for together; the first comes back short, and its rest is asked for once more.
  const shortly = fakeSftp(content, { short: (nth) => nth === 1 && 20000 });
  const whole = await sftpRead(shortly, '/f', 10 * 1024 * 1024);
  assert.ok(whole.bytes.equals(content));
  assert.equal(whole.size, content.length);
  assert.deepEqual(
    shortly.asked.slice(0, 4).map(([position]) => position),
    [0, 32768, 65536, 98304],
  );
  assert.deepEqual(shortly.asked.slice(4), [[20000, 32768 - 20000]]);
  assert.equal(shortly.closed, 1);
  // Shorter than it was when its size was asked: what there is, and the size it gave.
  const shrunk = fakeSftp(content.subarray(0, 70000), { size: content.length });
  const cut = await sftpRead(shrunk, '/f', 10 * 1024 * 1024);
  assert.ok(cut.bytes.equals(content.subarray(0, 70000)));
  assert.equal(cut.size, content.length);
  assert.equal(shrunk.asked.length, 5);
  // Up to the limit only.
  const limited = fakeSftp(content);
  assert.equal((await sftpRead(limited, '/f', 50000)).bytes.length, 50000);
  assert.deepEqual(limited.asked, [
    [0, 32768],
    [32768, 50000 - 32768],
  ]);
  // One the system makes up as it is read says it is empty, and is read to its end all the same.
  const made = fakeSftp(content.subarray(0, 40000), { size: 0 });
  const madeUp = await sftpRead(made, '/proc/f', 10 * 1024 * 1024);
  assert.ok(madeUp.bytes.equals(content.subarray(0, 40000)));
  assert.deepEqual(
    made.asked.map(([position]) => position),
    [0, 32768, 40000],
  );
  assert.equal(made.closed, 1);
  // A file that opens but cannot be looked at is closed again.
  const unseen = fakeSftp(content);
  unseen.stat = (_file, done) =>
    setImmediate(done, Object.assign(new Error('denied'), { code: 3 }));
  await assert.rejects(sftpRead(unseen, '/f', 1024), /denied/);
  assert.deepEqual([unseen.asked.length, unseen.closed], [0, 1]);
});

test('moves and copies do not replace a name that has already been taken', async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'files-moves-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const f = createFiles({});
  const source = join(base, 'empty.txt'),
    dir = join(base, 'dest'),
    target = join(dir, 'empty.txt');
  mkdirSync(dir);
  writeFileSync(source, '');
  writeFileSync(target, 'existing');
  await assert.rejects(f.rename('local', source, target));
  const other = join(base, '文件 $(1).txt'),
    moved = join(dir, '文件 $(1).txt');
  writeFileSync(other, 'other');
  const [conflict, success] = await f.renameLocal('local', [source, other], [target, moved]);
  assert.notEqual(conflict, 'ok');
  assert.equal(success, 'ok');
  assert.equal(readFileSync(moved, 'utf8'), 'other');
  assert.equal(readFileSync(target, 'utf8'), 'existing');
  assert.ok(existsSync(source));
  const transfer = (conflict) =>
    f.transfer({
      from: { target: 'local', paths: [source] },
      to: { target: 'local', dir },
      conflict,
    });
  await assert.rejects(transfer('exclusive'));
  await assert.rejects(transfer('resume'));
  assert.equal(readFileSync(target, 'utf8'), 'existing');
  await transfer('replace');
  assert.equal(statSync(target).size, 0);
});
test('zero-byte files exist after SFTP upload, download and remote copy', { skip }, async (t) => {
  const f = await fixture(t);
  const dir = join(f.remote, 'to');
  mkdirSync(dir);
  const filename = 'empty.txt';
  writeFileSync(join(f.local, filename), '');
  const copy = (source, file, target, folder) =>
    f.files.transfer({
      from: { target: source, paths: [file] },
      to: { target, dir: folder },
      conflict: 'exclusive',
    });
  await copy('local', join(f.local, filename), 'server', f.at(f.remote));
  const remote = f.at(join(f.remote, filename));
  assert.equal(statSync(join(f.remote, filename)).size, 0);
  await copy('server', remote, 'server', f.at(dir));
  assert.equal(statSync(join(dir, filename)).size, 0);
  mkdirSync(join(f.local, 'back'));
  await copy('server', remote, 'local', join(f.local, 'back'));
  assert.equal(statSync(join(f.local, 'back', filename)).size, 0);
  writeFileSync(join(f.remote, filename), 'existing');
  await assert.rejects(copy('local', join(f.local, filename), 'server', f.at(f.remote)));
  assert.equal(readFileSync(join(f.remote, filename), 'utf8'), 'existing');
});

test(
  'copies between this computer and the service, folders whole, resuming a copy that stopped',
  { skip, timeout: 30000 },
  async (t) => {
    const f = await fixture(t);
    const big = Buffer.alloc(3 * 1024 * 1024);
    for (let index = 0; index < big.length; index++) big[index] = (index * 31) & 255;
    mkdirSync(join(f.local, 'dataset', 'deep'), { recursive: true });
    writeFileSync(join(f.local, 'dataset', 'big.bin'), big);
    writeFileSync(join(f.local, 'dataset', 'deep', 'small.txt'), 'small');
    const reports = [];
    const up = await f.files.transfer({
      from: { target: 'local', paths: [join(f.local, 'dataset')] },
      to: { target: 'server', dir: f.at(f.remote) },
      progress: (report) => reports.push(report),
    });
    assert.deepEqual(up, { files: 2, bytes: big.length + 5 });
    assert.deepEqual(readFileSync(join(f.remote, 'dataset', 'big.bin')), big);
    assert.equal(readFileSync(join(f.remote, 'dataset', 'deep', 'small.txt'), 'utf8'), 'small');
    assert.equal(reports.at(-1).done, reports.at(-1).total);
    // Back down, after the first megabyte had come before: only the rest is fetched.
    mkdirSync(join(f.local, 'back'));
    writeFileSync(join(f.local, 'back', 'big.bin'), big.subarray(0, 1024 * 1024));
    const resumed = [];
    await f.files.transfer({
      from: { target: 'server', paths: [f.at(join(f.remote, 'dataset', 'big.bin'))] },
      to: { target: 'local', dir: join(f.local, 'back') },
      conflict: 'resume',
      progress: (report) => resumed.push(report),
    });
    assert.deepEqual(readFileSync(join(f.local, 'back', 'big.bin')), big);
    assert.ok(resumed[0].done >= 1024 * 1024);
    // A file there already is left alone when asked to skip it.
    writeFileSync(join(f.local, 'back', 'big.bin'), 'mine');
    await f.files.transfer({
      from: { target: 'server', paths: [f.at(join(f.remote, 'dataset', 'big.bin'))] },
      to: { target: 'local', dir: join(f.local, 'back') },
      conflict: 'skip',
    });
    assert.equal(readFileSync(join(f.local, 'back', 'big.bin'), 'utf8'), 'mine');
    // Between two places that are not this computer, through a file here.
    mkdirSync(join(f.remote, 'copy'));
    await f.files.transfer({
      from: { target: 'server', paths: [f.at(join(f.remote, 'dataset', 'big.bin'))] },
      to: { target: 'server', dir: f.at(join(f.remote, 'copy')) },
    });
    assert.deepEqual(readFileSync(join(f.remote, 'copy', 'big.bin')), big);
  },
);

// A copy that does not end when stopped would otherwise hold the run until the job's own limit.
test(
  'a copy stopped part way ends at once and keeps what it wrote',
  { skip, timeout: 30000 },
  async (t) => {
    const f = await fixture(t);
    writeFileSync(join(f.local, 'huge.bin'), Buffer.alloc(40 * 1024 * 1024, 1));
    const controller = new AbortController();
    const copy = f.files.transfer({
      from: { target: 'local', paths: [join(f.local, 'huge.bin')] },
      to: { target: 'server', dir: f.at(f.remote) },
      // At the first bytes told of: progress is told ten times a second at most, and a fast computer has
      // written all of it by the second time.
      progress: ({ done }) => done > 0 && controller.abort(),
      signal: controller.signal,
    });
    await assert.rejects(copy, (error) => error.cancelled === true);
    const kept = statSync(join(f.remote, 'huge.bin')).size;
    assert.ok(kept > 0 && kept < 40 * 1024 * 1024, `kept ${kept}`);
    // The panel's own session is still there.
    assert.equal((await f.files.list('server', f.at(f.remote))).length, 1);
  },
);
