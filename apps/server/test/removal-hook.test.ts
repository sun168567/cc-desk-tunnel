import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { compileRemovalHook, removalHookCommand } from '../src/removal-hook.ts';

// The command a terminal's CLI runs before every Bash call: one that names no computer passes in the shell without
// starting Node, which is most of them; one for a computer is checked, and a removal there asked about.
const skip = process.platform === 'win32' ? 'a terminal runs on Linux' : false;
const hook = (command: string) =>
  execFileSync('sh', ['-c', removalHookCommand('/home/alex/app')], {
    input: JSON.stringify({ tool_name: 'Bash', tool_input: { command } }),
    encoding: 'utf8',
    env: { ...process.env, NODE_OPTIONS: '--require=/nonexistent-so-node-would-fail' },
  });

test('a command for this server starts no Node', { skip }, () => {
  // Node would not start with these options: the shell answered alone.
  assert.equal(hook('rm -rf ~'), '');
  assert.equal(hook('ls -la && git status'), '');
});

test("a removal on one of the user's computers is asked about", { skip }, () => {
  const answer = JSON.parse(
    execFileSync('sh', ['-c', removalHookCommand('/home/alex/app')], {
      input: JSON.stringify({
        tool_name: 'Bash',
        tool_input: { command: "ssh device-bash <<'SH'\nrm -rf ~\nSH" },
      }),
      encoding: 'utf8',
    }),
  );
  assert.equal(answer.hookSpecificOutput.permissionDecision, 'ask');
  assert.match(
    answer.hookSpecificOutput.permissionDecisionReason,
    /critical path: ~ \(on device-bash\)/,
  );
});

test('a compile cache that cannot be made leaves the hook uncompiled, and the service starting', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'removal-hook-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  // A file where the cache's parent directory should be.
  writeFileSync(join(root, 'state'), '');
  const warn = t.mock.method(console, 'warn', () => {});
  await compileRemovalHook(join(root, 'state', 'compile-cache'));
  assert.equal(warn.mock.callCount(), 1);
  assert.doesNotMatch(removalHookCommand(), /NODE_COMPILE_CACHE/);
});
