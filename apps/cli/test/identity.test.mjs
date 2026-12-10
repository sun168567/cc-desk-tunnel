import assert from 'node:assert/strict';
import { test } from 'node:test';
import { badge, markOf, titler } from '../src/identity.mjs';

test('the title the CLI sets gets the service’s name in front, and nothing else is touched', () => {
  const title = titler('M2-开发');
  assert.equal(title('\x1b]0;✳ 修复登录页\x07正文'), '\x1b]0;M2-开发 · ✳ 修复登录页\x07正文');
  assert.equal(title('\x1b]2;Claude Code\x1b\\'), '\x1b]2;M2-开发 · Claude Code\x1b\\');
  assert.equal(title('\x1b]0;\x07'), '\x1b]0;M2-开发\x07');
  // Other sequences, a link among them, pass as they came.
  const link = '\x1b]8;;https://example.com\x07链接\x1b]8;;\x07\x1b[31m红\x1b[0m';
  assert.equal(title(link), link);
  // One split between two pieces of output waits for its end; a sequence of another kind does not wait.
  assert.equal(title('前\x1b]0;✳ 修'), '前');
  assert.equal(title('复\x07后'), '\x1b]0;M2-开发 · ✳ 修复\x07后');
  assert.equal(title('a\x1b'), 'a');
  assert.equal(title('[2Jb'), '\x1b[2Jb');
  assert.equal(title('c\x1b]8;;x'), 'c\x1b]8;;x');
});

test('the mark is the one chosen or the name’s first letter, on the colour where colour is shown', () => {
  assert.equal(markOf({ name: 'vps409', color: 'green' }), 'V');
  assert.equal(markOf({ name: '开发', color: 'green', mark: '🌿' }), '🌿');
  assert.equal(badge({ name: 'M2-开发', color: 'violet', mark: 'M2' }, false), '[M2] M2-开发');
  assert.match(
    badge({ name: 'M2-开发', color: 'violet', mark: 'M2' }),
    /^\x1b\[48;2;124;92;255m\x1b\[38;2;255;255;255m M2 \x1b\[0m \x1b\[1mM2-开发/,
  );
});
