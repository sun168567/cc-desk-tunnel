import assert from 'node:assert/strict';
import { test } from 'node:test';
import { lineCounts, lineDiff } from '../src/lineDiff.ts';

const parts = (a, b) =>
  lineDiff(a, b).map((change) => [
    a.slice(change.fromA, change.toA),
    b.slice(change.fromB, change.toB),
  ]);
const rebuilt = (a, b) => {
  let text = '';
  let at = 0;
  for (const change of lineDiff(a, b)) {
    assert.ok(change.fromA >= at, 'changes in order');
    text += a.slice(at, change.fromA) + b.slice(change.fromB, change.toB);
    at = change.toA;
  }
  return text + a.slice(at);
};

test('whole lines are added and taken out, and words within a line that changed', () => {
  assert.deepEqual(parts('a\nb\nc\n', 'a\nc\nd\n'), [
    ['b\n', ''],
    ['', 'd\n'],
  ]);
  assert.deepEqual(parts('let size = 10;\nend\n', 'let size = 25;\nend\n'), [['10', '25']]);
  assert.deepEqual(parts('same\n', 'same\n'), []);
});

test('scattered changes in a large file stay apart', () => {
  const lines = (change) =>
    Array.from({ length: 30000 }, (_, index) => change(index)).join('\n') + '\n';
  const before = lines((index) => `"package-${index}": "${index * 7}",`);
  const after = lines((index) => `"package-${index}": "${index % 50 ? index * 7 : 'new'}",`);
  assert.equal(lineDiff(before, after).length, 600);
  assert.equal(rebuilt(before, after), after);
});

test('the changes make one text of the other, whatever the two are', () => {
  const pool = ['', 'a', 'b', 'ab c', '{', '}', '中文😀', 'x y z'];
  // The same texts on every run.
  let seed = 7;
  const pick = (count) => (seed = (seed * 48271) % 2147483647) % count;
  const text = () =>
    Array.from({ length: pick(9) }, () => pool[pick(pool.length)]).join('\n') +
    (pick(2) ? '\n' : '');
  for (let round = 0; round < 1000; round++) {
    const [a, b] = [text(), text()];
    assert.equal(rebuilt(a, b), b, JSON.stringify([a, b]));
  }
  // More different lines than can each be given a character.
  const many = (word) => Array.from({ length: 64000 }, (_, index) => word + index).join('\n');
  assert.equal(rebuilt(many('a'), many('b')), many('b'));
});

test('lines are counted as changed ones, not as all of the passage', () => {
  const passage = (value) => `begin\n${'  same\n'.repeat(9)}timeout = ${value};`;
  assert.deepEqual(lineCounts(passage(3000), passage(5000)), { removed: 1, added: 1 });
  assert.deepEqual(lineCounts('a', 'a\nb'), { removed: 0, added: 1 });
  assert.deepEqual(lineCounts('', 'a\nb\n'), { removed: 0, added: 2 });
  assert.deepEqual(lineCounts('a\nb', ''), { removed: 2, added: 0 });
  // The line itself stays; what goes is its end, which joins the next one to it.
  assert.deepEqual(lineCounts('a\n', 'a'), { removed: 1, added: 1 });
});
