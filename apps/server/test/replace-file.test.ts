import assert from 'node:assert/strict';
import { linkSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { readInstructions, writeInstructions } from '../src/native-instructions.ts';
import { writeSettingsFile } from '../src/native-settings.ts';

// Claude Code may write to the CLI's directories. What it left beside a file the service replaces, here a hard link
// under the name the service once wrote through, must not take the service's text.
test('the CLI settings and instructions are not written through a file left beside them', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'proxy-replace-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const victim = join(directory, 'service.env');
  writeFileSync(victim, 'PROXY_TOKEN=kept\n');
  const settings = join(directory, 'settings.json');
  const instructions = join(directory, 'CLAUDE.md');
  linkSync(victim, `${settings}.proxy`);
  linkSync(victim, `${instructions}.proxy`);

  writeSettingsFile({ model: 'opus' }, settings);
  writeInstructions('# 约定\n', readInstructions(instructions).version, instructions);

  assert.equal(readFileSync(victim, 'utf8'), 'PROXY_TOKEN=kept\n');
  assert.deepEqual(JSON.parse(readFileSync(settings, 'utf8')), { model: 'opus' });
  assert.equal(readFileSync(instructions, 'utf8'), '# 约定\n');
  // Nothing of the writing is left behind.
  assert.deepEqual(readdirSync(directory).sort(), [
    'CLAUDE.md',
    'CLAUDE.md.proxy',
    'service.env',
    'settings.json',
    'settings.json.proxy',
  ]);
});
