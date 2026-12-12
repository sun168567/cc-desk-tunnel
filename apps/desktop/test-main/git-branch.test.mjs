import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const { gitBranch } = createRequire(import.meta.url)('../electron/git-branch.cjs');

test('the branch is read from the repository files, from any directory inside it', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'git-branch-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.equal(await gitBranch(join(root, '不存在')), null);

  const repository = join(root, '仓库');
  mkdirSync(join(repository, '.git'), { recursive: true });
  mkdirSync(join(repository, 'src', '深'), { recursive: true });
  writeFileSync(join(repository, '.git', 'HEAD'), 'ref: refs/heads/dev/功能\n');
  assert.equal(await gitBranch(repository), 'dev/功能');
  assert.equal(await gitBranch(join(repository, 'src', '深')), 'dev/功能');

  // A detached HEAD is named by its commit.
  writeFileSync(join(repository, '.git', 'HEAD'), '0123456789abcdef0123456789abcdef01234567\n');
  assert.equal(await gitBranch(repository), '0123456');

  // A linked working tree keeps its HEAD in the directory its .git file names.
  const linked = join(root, '工作树');
  mkdirSync(join(repository, '.git', 'worktrees', 'w'), { recursive: true });
  mkdirSync(linked);
  writeFileSync(join(repository, '.git', 'worktrees', 'w', 'HEAD'), 'ref: refs/heads/side\n');
  writeFileSync(join(linked, '.git'), `gitdir: ${join(repository, '.git', 'worktrees', 'w')}\n`);
  assert.equal(await gitBranch(linked), 'side');
});

test('the origin remote is read from the repository, a linked working tree’s from the main one', async (t) => {
  const { gitOrigin, originOf } = createRequire(import.meta.url)('../electron/git-branch.cjs');
  const root = mkdtempSync(join(tmpdir(), 'git-origin-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.equal(await gitOrigin(root), null);
  const repository = join(root, '仓库');
  mkdirSync(join(repository, '.git', 'worktrees', 'w'), { recursive: true });
  mkdirSync(join(repository, 'src'));
  writeFileSync(
    join(repository, '.git', 'config'),
    '[core]\n\tbare = false\n[remote "upstream"]\n\turl = git@github.com:them/app.git\n' +
      '[remote "origin"]\n\turl = https://github.com/me/app.git ; mine\n\tfetch = +refs/heads/*:refs/remotes/origin/*\n',
  );
  assert.equal(await gitOrigin(join(repository, 'src')), 'https://github.com/me/app.git');
  // A linked working tree names its own git directory, and that one the main one in `commondir`.
  const linked = join(root, '工作树');
  mkdirSync(linked);
  writeFileSync(join(repository, '.git', 'worktrees', 'w', 'commondir'), '../..\n');
  writeFileSync(join(linked, '.git'), `gitdir: ${join(repository, '.git', 'worktrees', 'w')}\n`);
  assert.equal(await gitOrigin(linked), 'https://github.com/me/app.git');
  // Without an origin, none.
  assert.equal(originOf('[remote "upstream"]\n\turl = x:y\n'), null);
  assert.equal(originOf('[Remote "origin"]\n  URL = "git@host:a b/c.git"\n'), 'git@host:a b/c.git');
});

test('a connection reports each of its computer’s projects’ remotes once, where the service has another', async () => {
  const { remotesToReport, remoteFrames } = await import('../electron/project-remotes.mjs');
  const here = '11111111-1111-4111-8111-111111111111';
  const project = (path, remote, id = here) => ({
    device: { id, name: 'pc' },
    path,
    ...(remote ? { remote } : {}),
  });
  const origins = {
    'D:\app': 'https://me:token@github.com/me/app.git',
    'D:\same': 'git@github.com:me/same.git',
    'D:\plain': null,
    'D:\gone': null,
  };
  const checked = new Set();
  const read = async (path) => origins[path];
  const projects = [
    project('D:\app'),
    project('D:\same', 'github.com/me/same'),
    project('D:\plain'),
    project('D:\gone', 'github.com/me/gone'),
    project('E:\theirs', undefined, '22222222-2222-4222-8222-222222222222'),
  ];
  assert.deepEqual(await remotesToReport(projects, here, checked, read), [
    { path: 'D:\app', remote: 'github.com/me/app' },
    { path: 'D:\gone', remote: null },
  ]);
  // Looked at once a connection; a project that comes later is looked at when it comes.
  assert.deepEqual(await remotesToReport(projects, here, checked, read), []);
  origins['d:\new'] = 'git@github.com:me/new';
  assert.deepEqual(await remotesToReport([...projects, project('d:\new')], here, checked, read), [
    { path: 'd:\new', remote: 'github.com/me/new' },
  ]);
  const many = Array.from({ length: 1001 }, (_, index) => ({ path: `D:\${index}`, remote: null }));
  assert.deepEqual(
    remoteFrames(many).map((frame) => frame.remotes.length),
    [500, 500, 1],
  );
});
