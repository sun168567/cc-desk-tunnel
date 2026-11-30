import assert from 'node:assert/strict';
import { createI18n, wordsText, type Words } from '@cc-desk-tunnel/i18n';
import { wordsOf } from '../../src/errors.ts';

// What a user of the Chinese interface reads: the service's words said in Chinese, the way a client says them.
const zh = createI18n('zh-CN');
export const zhOf = (words: Words) => wordsText(zh.t, words);
// For `assert.throws`: the failure says, to a user of the Chinese interface, words that match `pattern`.
export const saying = (pattern: RegExp) => (error: unknown) => {
  assert.match(zhOf(wordsOf(error)), pattern);
  return true;
};
