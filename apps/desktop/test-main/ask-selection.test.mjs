import assert from 'node:assert/strict';
import { test } from 'node:test';
import { EditorState } from '@codemirror/state';
import { selectedLines } from '../src/askLines.ts';
import { quotePassage } from '../src/attachments.ts';
import { nativePath, sftpPath } from '../src/files.ts';

test('the lines a selection covers, not one it only reaches', () => {
  const lines = (anchor, head) =>
    selectedLines(EditorState.create({ doc: 'one\ntwo\n\nfour', selection: { anchor, head } }));
  assert.deepEqual(lines(1, 2), { from: 1, to: 1 });
  assert.deepEqual(lines(0, 4), { from: 1, to: 1 });
  assert.deepEqual(lines(13, 5), { from: 2, to: 4 });
  // Nothing, or only an empty line.
  assert.equal(lines(2, 2), null);
  assert.equal(lines(7, 9), null);
});

test('a passage is quoted after what is written already', () => {
  assert.equal(quotePassage('', 'one'), '> one\n\n');
  assert.equal(quotePassage('First.\n', 'one\r\n\n\n\ntwo'), 'First.\n\n> one\n>\n> two\n\n');
  assert.equal(quotePassage('Look:', 'one', '"/a/b.md"'), 'Look:\n\n"/a/b.md"\n> one\n\n');
  assert.equal(quotePassage('> one\n\n', 'two'), '> one\n\n> two\n\n');
});

test('a path of another Windows computer is told as that computer writes it', () => {
  assert.equal(nativePath('/D:/work/a b.ts', 'win32'), 'D:\\work\\a b.ts');
  assert.equal(sftpPath(nativePath('/D:/work/a.ts', 'win32'), 'win32'), '/D:/work/a.ts');
  assert.equal(nativePath('/home/me/a.ts', 'linux'), '/home/me/a.ts');
});
