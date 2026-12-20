import assert from 'node:assert/strict';
import { test } from 'node:test';
import { drives } from '../electron/files.mjs';
import {
  crumbs,
  sameDisk,
  transferRoots,
  duplicateName,
  isDrives,
  joinPath,
  parentOf,
  pathFromTyped,
  typedPath,
  within,
} from '../src/files.ts';
import { fileBreadcrumbs } from '../src/fileViewer.ts';

const here = { style: 'windows', drives: true };
const windowsOver = { style: 'posix', drives: true };
const posix = { style: 'posix' };
test('drag defaults distinguish remote drives and UNC shares', () => {
  assert.ok(sameDisk(windowsOver, ['/C:/foo', '/c:/bar'], '/C:/dst'));
  assert.ok(!sameDisk(windowsOver, ['/C:/foo'], '/D:/dst'));
  assert.ok(!sameDisk(here, ['C:\\a', 'D:\\b'], 'C:\\dst'));
  assert.ok(!sameDisk(here, ['\\\\host\\one\\a'], '\\\\host\\two\\dst'));
  assert.ok(sameDisk(here, ['\\\\host\\one\\a'], '\\\\HOST\\ONE\\dst'));
  assert.ok(sameDisk(posix, ['/tmp/x'], '/home'));
});
test('a batch includes a picked ancestor once and checks names on the target', () => {
  assert.deepEqual(transferRoots(here, ['C:\\a\\b', 'C:\\A', 'C:\\ab']), ['C:\\A', 'C:\\ab']);
  assert.equal(duplicateName(windowsOver, ['a', 'A']), 'A');
  assert.equal(duplicateName(posix, ['a', 'A']), undefined);
});

test('above a Windows drive’s root are the drives, here as `\\` and over SFTP as `/`', () => {
  assert.equal(parentOf('windows', 'D:\\work\\app'), 'D:\\work');
  assert.equal(parentOf('windows', 'D:\\work'), 'D:\\');
  assert.equal(parentOf('windows', 'D:\\'), '\\');
  assert.equal(parentOf('windows', 'D:'), '\\');
  assert.equal(parentOf('windows', '\\'), '\\');
  assert.equal(joinPath('windows', '\\', 'D:'), 'D:\\');
  assert.deepEqual(
    crumbs('windows', 'D:\\work').map(({ label, path }) => [label, path]),
    [
      ['/', '\\'],
      ['D:', 'D:\\'],
      ['work', 'D:\\work'],
    ],
  );
  assert.ok(within('windows', 'D:\\work', '\\'));
  assert.ok(isDrives(here, '\\') && !isDrives(here, 'D:\\'));

  // A Windows computer's OpenSSH lists its drives at `/`, each as `C:`.
  assert.equal(parentOf('posix', '/C:/Users/me'), '/C:/Users');
  assert.equal(parentOf('posix', '/C:/Users'), '/C:');
  assert.equal(parentOf('posix', '/C:/'), '/');
  assert.equal(parentOf('posix', '/C:'), '/');
  assert.equal(joinPath('posix', '/', 'C:'), '/C:');
  assert.deepEqual(
    crumbs('posix', '/C:/Users').map(({ label }) => label),
    ['/', 'C:', 'Users'],
  );
  assert.ok(isDrives(windowsOver, '/') && !isDrives(posix, '/'));
  assert.equal(parentOf('posix', '/'), '/');
  assert.equal(parentOf('posix', '/home/me'), '/home');

  // A file's own breadcrumbs start at its drive.
  assert.deepEqual(
    fileBreadcrumbs('windows', 'D:\\work\\a.txt').map(({ label }) => label),
    ['D:', 'work', 'a.txt'],
  );
});

test('a typed path is taken as the place writes it, pasted from anywhere', () => {
  for (const [typed, path] of [
    ['D:\\projects\\app', 'D:\\projects\\app'],
    ['  "d:/projects/app/"  ', 'D:\\projects\\app'],
    ["'D:\\projects\\.\\app\\..\\web'", 'D:\\projects\\web'],
    ['D:', 'D:\\'],
    ['e:\\', 'E:\\'],
    ['\\', '\\'],
    ['/', '\\'],
    ['', null],
    ['projects', null],
    ['D:projects', null],
    ['\\Users', null],
    ['\\\\server\\share', null],
  ])
    assert.equal(pathFromTyped(here, typed), path, typed);
  for (const [typed, path] of [
    ['D:\\projects\\app', '/D:/projects/app'],
    ['/d:/projects', '/D:/projects'],
    ['C:', '/C:'],
    ['/', '/'],
    ['/Users', null],
  ])
    assert.equal(pathFromTyped(windowsOver, typed), path, typed);
  for (const [typed, path] of [
    ['/home/me/project/', '/home/me/project'],
    ['"/home/me/a b"', '/home/me/a b'],
    ['/home//me/../you', '/home/you'],
    ['/', '/'],
    ['C:\\x', null],
    ['~/x', null],
  ])
    assert.equal(pathFromTyped(posix, typed), path, typed);

  assert.equal(typedPath(here, 'D:\\projects'), 'D:\\projects');
  assert.equal(typedPath(here, '\\'), '');
  assert.equal(typedPath(windowsOver, '/D:/projects/app'), 'D:\\projects\\app');
  assert.equal(typedPath(windowsOver, '/D:'), 'D:\\');
  assert.equal(typedPath(windowsOver, '/'), '');
  assert.equal(typedPath(posix, '/'), '/');
  assert.equal(typedPath(posix, '/home/me'), '/home/me');
});

test('the drives of this computer are those that answer ready, all asked at once and waited for a while', async () => {
  const asked = [];
  const started = Date.now();
  const found = await drives((root) => {
    asked.push(root);
    if (root === 'C:\\' || root === 'D:\\') return Promise.resolve({ mtimeMs: 5 });
    // No card in the reader: it says so.
    if (root === 'F:\\')
      return Promise.reject(Object.assign(new Error('not ready'), { code: 'UNKNOWN' }));
    // A network drive gone away: no answer.
    if (root === 'Z:\\') return new Promise(() => {});
    return Promise.reject(Object.assign(new Error('none'), { code: 'ENOENT' }));
  });
  assert.equal(asked.length, 26);
  assert.deepEqual(
    found.map(({ name, kind, mtime }) => [name, kind, mtime]),
    [
      ['C:', 'directory', 5],
      ['D:', 'directory', 5],
      ['Z:', 'directory', 0],
    ],
  );
  assert.ok(Date.now() - started < 5000);
});
