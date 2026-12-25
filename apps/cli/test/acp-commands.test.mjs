import './zh.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { availableCommands, commandNames } from '../src/acp-commands.mjs';
import { useLanguage } from '../src/i18n.mjs';

test('the commands offered are Claude Code’s without those an editor cannot use, the everyday ones first', () => {
  const command = (name, more = {}) => ({ name, description: '', argumentHint: '', ...more });
  const capabilities = {
    commands: ['not', 'read'],
    commandDetails: [
      command('release', { description: 'Prepare a release', argumentHint: '<version>' }),
      command('usage', { description: 'Show usage', aliases: ['cost'] }),
      command('clear', { aliases: ['reset', 'new'] }),
      command('model'),
      command('__internal'),
      command('compact', { description: 'Free up context', argumentHint: '<instructions>' }),
      command('review', { description: 'Review a pull request' }),
    ],
  };
  assert.deepEqual(availableCommands(capabilities), [
    { name: 'review', description: '审查代码改动' },
    { name: 'usage', description: '查看用量与额度' },
    { name: 'compact', description: '压缩上下文', input: { hint: '<instructions>' } },
    { name: 'release', description: 'Prepare a release', input: { hint: '<version>' } },
  ]);
  // All of them are commands, by their other names too.
  assert.deepEqual(
    [...commandNames(capabilities)],
    [
      'release',
      'usage',
      'cost',
      'clear',
      'reset',
      'new',
      'model',
      '__internal',
      'compact',
      'review',
    ],
  );
});

test('a service that gives the names alone has its commands offered by them, in the language of ccdt', (t) => {
  const capabilities = { commands: ['compact', 'clear', 'my-skill', 'init'] };
  assert.deepEqual(availableCommands(capabilities), [
    { name: 'init', description: '为项目写一份 CLAUDE.md' },
    { name: 'compact', description: '压缩上下文' },
    { name: 'my-skill', description: '' },
  ]);
  assert.ok(commandNames(capabilities).has('clear'));
  useLanguage('en');
  t.after(() => useLanguage('zh-CN'));
  assert.equal(availableCommands(capabilities)[1].description, 'Compact context');
});
