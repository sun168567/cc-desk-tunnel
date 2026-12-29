import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readNativeSettings, updateNativeSettings } from '../src/native-settings.ts';

test('native settings edit only the listed keys of the CLI user settings file', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'proxy-settings-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'nested', 'settings.json');
  assert.equal(
    readNativeSettings(path).autoCompactWindow,
    null,
    'A missing file reads as all defaults',
  );
  updateNativeSettings({ fastMode: true }, path);
  writeFileSync(
    path,
    JSON.stringify({ env: { KEEP: '1' }, hooks: {}, fastMode: true, autoCompactWindow: 'big' }),
  );
  assert.deepEqual(
    (({ fastMode, autoCompactWindow }) => ({ fastMode, autoCompactWindow }))(
      readNativeSettings(path),
    ),
    { fastMode: true, autoCompactWindow: null },
    'A hand-written value outside the accepted range shows as unset',
  );
  const saved = updateNativeSettings(
    { fastMode: null, autoCompactWindow: 500_000, language: 'chinese' },
    path,
  );
  assert.equal(saved.autoCompactWindow, 500_000);
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), {
    env: { KEEP: '1' },
    hooks: {},
    autoCompactWindow: 500_000,
    language: 'chinese',
  });
  // The CLI's own richer forms of a value are left as they are and shown as unset.
  writeFileSync(path, JSON.stringify({ attribution: { commit: '自定义' }, fallbackModel: [] }));
  assert.equal(readNativeSettings(path).attribution, null);
  assert.equal(readNativeSettings(path).fallbackModel, null);
  updateNativeSettings({ fallbackModel: ['sonnet'], bashOutputMaxChars: 60_000 }, path);
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), {
    attribution: { commit: '自定义' },
    fallbackModel: ['sonnet'],
    bashOutputMaxChars: 60_000,
  });
  // A setting the CLI takes as an environment variable lives under `env`, beside whatever else is there.
  writeFileSync(path, JSON.stringify({ env: { KEEP: '1' }, showThinkingSummaries: false }));
  assert.equal(readNativeSettings(path).toolSearch, null);
  assert.equal(readNativeSettings(path).showThinkingSummaries, false);
  assert.equal(updateNativeSettings({ toolSearch: true }, path).toolSearch, true);
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), {
    env: { KEEP: '1', ENABLE_TOOL_SEARCH: 'true' },
    showThinkingSummaries: false,
  });
  assert.equal(updateNativeSettings({ toolSearch: false }, path).toolSearch, false);
  updateNativeSettings({ toolSearch: null, showThinkingSummaries: null }, path);
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), { env: { KEEP: '1' } });
  writeFileSync(path, JSON.stringify({ env: { ENABLE_TOOL_SEARCH: 'auto:20' } }));
  assert.equal(
    readNativeSettings(path).toolSearch,
    null,
    'Another form of the value shows as unset',
  );
  updateNativeSettings({ toolSearch: null }, path);
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), {});
  // The task list is one of them: off there wins over the service's default for the runs it starts.
  assert.equal(updateNativeSettings({ todoTools: false }, path).todoTools, false);
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), {
    env: { CLAUDE_CODE_ENABLE_TODO_TOOLS: 'false' },
  });
  updateNativeSettings({ todoTools: null }, path);
  // Permission settings live under `permissions`, beside the rules there.
  writeFileSync(path, JSON.stringify({ permissions: { allow: ['Read'] } }));
  assert.equal(readNativeSettings(path).denyInsteadOfPrompting, null);
  updateNativeSettings({ denyInsteadOfPrompting: true }, path);
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), {
    permissions: { allow: ['Read'], denyInsteadOfPrompting: true },
  });
  assert.equal(readNativeSettings(path).denyInsteadOfPrompting, true);
  updateNativeSettings({ denyInsteadOfPrompting: null }, path);
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), { permissions: { allow: ['Read'] } });
  writeFileSync(
    path,
    JSON.stringify({ permissions: { blockWritesOutsideWorkingDirectories: true } }),
  );
  assert.equal(readNativeSettings(path).blockWritesOutsideWorkingDirectories, true);
  updateNativeSettings({ blockWritesOutsideWorkingDirectories: null }, path);
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), {});
  const defaults = updateNativeSettings({ model: 'claude-opus-5-5', effortLevel: 'xhigh' }, path);
  assert.equal(defaults.model, 'claude-opus-5-5');
  assert.equal(defaults.effortLevel, 'xhigh');
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), {
    model: 'claude-opus-5-5',
    effortLevel: 'xhigh',
  });
  updateNativeSettings({ model: null, effortLevel: null }, path);
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), {});
  writeFileSync(path, JSON.stringify({ model: '  ', effortLevel: 'unknown' }));
  assert.equal(readNativeSettings(path).model, null);
  assert.equal(readNativeSettings(path).effortLevel, null);
  writeFileSync(path, '{ broken');
  assert.throws(() => updateNativeSettings({ fastMode: true }, path));
  assert.equal(readFileSync(path, 'utf8'), '{ broken', 'An unreadable file is never overwritten');
});
