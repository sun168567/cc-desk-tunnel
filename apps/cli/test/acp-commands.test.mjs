import './zh.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { availableCommands } from '../src/acp-commands.mjs';
import { useLanguage } from '../src/i18n.mjs';

test('ACP offers Claude commands and skills with their descriptions, arguments and aliases', () => {
  const catalog = availableCommands({
    commands: ['legacy'],
    commandDetails: [
      { name: 'project:release', description: 'Prepare a release', argumentHint: '<version>' },
      { name: 'usage', aliases: ['cost', 'report'] },
      { name: 'report', description: 'Project report' },
      { name: 'model', aliases: ['models'] },
      { name: '__internal' },
      { name: 'not a command' },
    ],
  });
  assert.deepEqual(catalog, [
    {
      name: 'project:release',
      description: 'Prepare a release',
      input: { type: 'text', hint: '<version>' },
    },
    { name: 'usage', description: '查看用量与额度' },
    { name: 'report', description: 'Project report' },
    { name: 'cost', description: '查看用量与额度' },
  ]);
});

test('ACP uses the name-only list from older servers and localizes known commands', (t) => {
  const capabilities = { commands: ['compact', 'local-skill'] };
  assert.deepEqual(availableCommands(capabilities), [
    { name: 'compact', description: '压缩上下文' },
    { name: 'local-skill', description: '' },
  ]);
  useLanguage('en');
  t.after(() => useLanguage('zh-CN'));
  assert.deepEqual(availableCommands(capabilities), [
    { name: 'compact', description: 'Compact context' },
    { name: 'local-skill', description: '' },
  ]);
  assert.deepEqual(availableCommands({ ...capabilities, commandDetails: [] }), []);
});
