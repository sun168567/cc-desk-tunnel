import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { gitChanges, gitCommitted, PREVIEW_LIMIT } from '../electron/files.mjs';

function repository(t) {
  const base = mkdtempSync(join(tmpdir(), 'cc-git-changes-'));
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 5 }));
  const git = (...args) =>
    execFileSync(
      'git',
      ['-C', base, '-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args],
      { stdio: 'pipe' },
    );
  git('init', '-q');
  return { base, git };
}

test('changes are named from the project’s folder, also inside a larger repository', async (t) => {
  const { base, git } = repository(t);
  const project = join(base, 'apps', '客户端');
  mkdirSync(join(project, 'src'), { recursive: true });
  for (const name of ['src/a.ts', 'gone.ts']) writeFileSync(join(project, name), 'one\n');
  writeFileSync(join(base, 'outside.ts'), 'one\n');
  git('add', '.');
  git('commit', '-qm', 'first');
  writeFileSync(join(project, 'src', 'a.ts'), 'two\n');
  writeFileSync(join(project, 'new.ts'), 'new\n');
  writeFileSync(join(base, 'outside.ts'), 'two\n');
  rmSync(join(project, 'gone.ts'));
  const sorted = (changes) => changes.map(({ path, status }) => `${status} ${path}`).sort();
  assert.deepEqual(sorted(await gitChanges(project)), ['? new.ts', 'D gone.ts', 'M src/a.ts']);
  assert.equal((await gitChanges(base)).length, 4);
});

test('a file as the last commit has it: changed, gone with its folder, new, or too large', async (t) => {
  const { base, git } = repository(t);
  const text = async (...names) => {
    const found = await gitCommitted(join(base, ...names));
    return found && { text: Buffer.from(found.bytes).toString(), gone: found.gone };
  };
  writeFileSync(join(base, 'a.ts'), 'one\n');
  // Nothing is committed yet.
  assert.equal(await text('a.ts'), null);
  mkdirSync(join(base, 'deep', 'er'), { recursive: true });
  writeFileSync(join(base, 'deep', 'er', '说明 1.md'), '旧\n');
  writeFileSync(join(base, 'large.txt'), 'x'.repeat(PREVIEW_LIMIT + 1));
  git('add', '.');
  git('commit', '-qm', 'first');
  writeFileSync(join(base, 'a.ts'), 'two\n');
  // What is staged is still a change since the last commit.
  git('add', '.');
  writeFileSync(join(base, 'new.ts'), 'new\n');
  rmSync(join(base, 'deep'), { recursive: true });
  assert.deepEqual(await text('a.ts'), { text: 'one\n', gone: false });
  assert.deepEqual(await text('deep', 'er', '说明 1.md'), { text: '旧\n', gone: true });
  assert.equal(await text('new.ts'), null);
  assert.equal(await text('large.txt'), null);
  assert.equal(await text('deep'), null);
});
