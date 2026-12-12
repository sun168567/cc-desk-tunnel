import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  defaultScope,
  findPattern,
  matchSpans,
  mayMatch,
  pieceSpans,
  reveals,
  scopeSelector,
} from '../src/conversationSearch.ts';

const plain = { caseSensitive: false, wholeWord: false, regexp: false };
const found = (text, query, options = {}) => {
  const made = findPattern(query, { ...plain, ...options });
  assert.ok(made && 'pattern' in made, `${query} makes a pattern`);
  return matchSpans(text, made.pattern).map(([start, end]) => text.slice(start, end));
};

test('plain queries match literally, case-insensitively unless asked', () => {
  assert.deepEqual(found('Main main MAIN', 'main'), ['Main', 'main', 'MAIN']);
  assert.deepEqual(found('Main main MAIN', 'main', { caseSensitive: true }), ['main']);
  // Characters of a regular expression mean themselves.
  assert.deepEqual(found('a.b axb [x] (y)', 'a.b'), ['a.b']);
  assert.deepEqual(found('[不存在.*] 不存在', '[不存在.*]'), ['[不存在.*]']);
  assert.deepEqual(found('ﬁle Straße STRASSE', 'straße'), ['Straße']);
  assert.equal(findPattern('', plain), null);
});

test('whole words have edges in spaced scripts; Chinese and Japanese characters are words of their own', () => {
  const whole = { wholeWord: true };
  assert.deepEqual(found('API apis rapid API_KEY api.', 'api', whole), ['API', 'api']);
  assert.deepEqual(found('调用API接口', 'API', whole), ['API']);
  assert.deepEqual(found('调用API接口', 'PI', whole), []);
  assert.deepEqual(found('测试中文内容', '中文', whole), ['中文']);
  assert.deepEqual(found('テストケース', 'スト', whole), ['スト']);
  // Korean puts spaces between its words, so its letters have edges as Latin ones do.
  assert.deepEqual(found('한국어 한국', '한국', whole), ['한국']);
  // A query that starts or ends with a mark needs no edge there.
  assert.deepEqual(found('a-x b -x', '-x', whole), ['-x', '-x']);
  assert.deepEqual(
    found('dev/built-in-browser dev/built-in-browsers', 'dev/built-in-browser', whole),
    ['dev/built-in-browser'],
  );
  // Case and edges together.
  assert.deepEqual(found('Api api', 'api', { ...whole, caseSensitive: true }), ['api']);
});

test('regular expressions match per line, report errors instead of throwing, and skip empty matches', () => {
  const regexp = { regexp: true };
  assert.deepEqual(found('v0.3.28 v0.3.29 v1', 'v0\\.3\\.\\d+', regexp), ['v0.3.28', 'v0.3.29']);
  assert.deepEqual(found('one\ntwo\nthree', '^t\\w+', regexp), ['two', 'three']);
  assert.deepEqual(found('aaa b', 'a*', regexp), ['aaa']);
  assert.equal(findPattern('', { ...plain, ...regexp }), null);
  assert.deepEqual(found('😀x😀', '(?:)', regexp), []);
  assert.deepEqual(found('😀x😀', 'x?', regexp), ['x']);
  assert.deepEqual(found('Foo foo', 'f(o)\\1', { ...regexp, caseSensitive: true }), ['foo']);
  assert.deepEqual(found('cat category cat.', 'cat|dog', { ...regexp, wholeWord: true }), [
    'cat',
    'cat',
  ]);
  for (const broken of ['(', '[a-', 'a{2,1}', '(?<x>a)(?<x>b)', '\\']) {
    const made = findPattern(broken, { ...plain, regexp: true });
    assert.ok(made && 'error' in made && made.error.length > 0, broken);
  }
  // Not a pattern by itself, the same text is fine as plain words.
  assert.deepEqual(found('a ( b', '('), ['(']);
});

test('many matches stop at the limit', () => {
  const made = findPattern('a', plain);
  assert.equal(matchSpans('a'.repeat(100), made.pattern, 10).length, 10);
  assert.equal(matchSpans('a'.repeat(100), made.pattern).length, 100);
});

test('a match across inline formatting is placed in the text nodes it spans', () => {
  const made = findPattern('粗体 文字', plain);
  // "这是**粗体** 文字" drawn as three text nodes.
  const pieces = ['这是', '粗体', ' 文字'];
  assert.deepEqual(pieceSpans(pieces, made.pattern), [{ from: [1, 0], to: [2, 3], at: 2 }]);
  // A match that ends where a node ends stays in it; one that starts where a node starts begins in it.
  assert.deepEqual(pieceSpans(['ab', 'cd'], findPattern('ab', plain).pattern), [
    { from: [0, 0], to: [0, 2], at: 0 },
  ]);
  assert.deepEqual(pieceSpans(['ab', 'cd'], findPattern('cd', plain).pattern), [
    { from: [1, 0], to: [1, 2], at: 2 },
  ]);
  // Empty nodes are passed over.
  assert.deepEqual(pieceSpans(['ab', '', 'cd'], findPattern('bc', plain).pattern), [
    { from: [0, 1], to: [2, 1], at: 1 },
  ]);
  assert.deepEqual(pieceSpans([], made.pattern), []);
});

test('a fold opens only for a kind searched that could hold a match, Markdown marks aside', () => {
  const { pattern } = findPattern('粗体 文字', plain);
  const find = (kinds) => ({ pattern, scope: new Set(kinds) });
  assert.equal(reveals([['toolOutput', '有粗体 文字']], find(defaultScope)), false);
  assert.equal(reveals([['toolOutput', '有粗体 文字']], find(['toolOutput'])), true);
  assert.equal(reveals([['toolInput', '有粗体 文字']], find(['toolOutput'])), false);
  assert.equal(reveals([['assistant', '这是**粗体** 文字']], find(defaultScope)), true);
  assert.equal(reveals([['thinking', '没有']], find(['thinking'])), false);
  assert.equal(reveals([['thinking', undefined]], find(['thinking'])), false);
  assert.equal(reveals([['assistant', '这是粗体 文字']], null), false);
  assert.equal(mayMatch('`粗体` 文字', pattern), true);
});

test('the default scope is the conversation itself, and a scope selects only its kinds', () => {
  assert.deepEqual(defaultScope, ['user', 'assistant']);
  assert.equal(
    scopeSelector(defaultScope),
    '[data-search-content="user"], [data-search-content="assistant"]',
  );
  assert.equal(scopeSelector([]), '');
});
