import assert from 'node:assert/strict';
import test from 'node:test';
import { toolCall, toolResult } from '../src/acp-tools.mjs';

const deviceId = '63de44b8-81f7-41a2-88cf-1ba752dfed80';
const device = { id: deviceId, name: 'Studio Mac', platform: 'darwin' };
const other = { id: 'a0ed44b8-81f7-41a2-88cf-1ba752dfed80', name: 'Other Mac' };
const project = '/Users/dev/My Project';
const session = { id: 'session-key', nativeRoot: 'root-key', projectPath: project, device };
const context = { deviceId, session, devices: [other, device] };
const bash = (command, input = {}, placement = context) =>
  toolCall('Bash', JSON.stringify({ command, ...input }), placement);
const script = (...lines) =>
  ["ssh device-zsh <<'SH'", `cd -- '${project}'`, ...lines, 'SH'].join('\n');

test('ACP uses the appropriate tool kind and meaningful details from structured input', () => {
  for (const [name, input, kind, title] of [
    ['Read', { file_path: '/srv/example.txt' }, 'read', 'Read: /srv/example.txt'],
    ['Edit', { file_path: '/srv/example.txt' }, 'edit', 'Edit: /srv/example.txt'],
    ['Delete', { path: '/srv/example.txt' }, 'delete', 'Delete: /srv/example.txt'],
    ['Move', { source: '/srv/example.txt' }, 'move', 'Move: /srv/example.txt'],
    ['Grep', { pattern: 'query' }, 'search', 'Grep: query'],
    ['Bash', { command: 'pwd' }, 'execute', 'Bash: pwd'],
    ['TaskCreate', { subject: 'Check files' }, 'think', 'TaskCreate: Check files'],
    ['WebFetch', { url: 'https://example.com' }, 'fetch', 'WebFetch: https://example.com'],
    ['mcp__hello__greet', {}, 'other', 'mcp__hello__greet'],
  ]) {
    assert.deepEqual(toolCall(name, JSON.stringify(input)), { title, kind, rawInput: input });
  }
  assert.deepEqual(toolCall('WebSearch', '{"query":"query"}').rawInput, {
    variant: 'web_search',
    query: 'query',
  });
});

test('ACP maps synced instruction paths and explicit local device paths', () => {
  const relative = '.claude/skills/example/SKILL.md';
  const read = (file_path) => toolCall('Read', JSON.stringify({ file_path, offset: 3 }), context);
  for (const input of [
    relative,
    `/srv/data/native/root-key/${relative}`,
    `device:${project}/${relative}`,
  ]) {
    const call = read(input);
    assert.deepEqual(call.locations, [{ path: `${project}/${relative}`, line: 3 }]);
    assert.equal(call.rawInput.file_path, `${project}/${relative}`);
    assert.deepEqual(call.rawInput.serverInput, { file_path: input });
  }
  assert.equal(read('/srv/data/native/root-key/src/index.mjs').locations, undefined);
  assert.equal(read('/srv/data/native/another-root/CLAUDE.md').locations, undefined);
  assert.equal(read(`device-other-mac:${project}/CLAUDE.md`).locations, undefined);
  assert.equal(read('/srv/data/native/root-key/../CLAUDE.md').locations, undefined);
  assert.equal(read(`${project}/src/index.mjs`).locations, undefined);
  assert.deepEqual(read('/srv/data/files/notes.txt').rawInput, {
    offset: 3,
    serverInput: { file_path: '/srv/data/files/notes.txt' },
  });
});

test('ACP identifies a heredoc edit, leaves the nested file body alone, and preserves original command input', () => {
  const command = script(`cat > 'src/a file.mjs' <<'FILE'`, `rm unrelated.mjs`, `FILE`);
  assert.deepEqual(bash(command, { description: 'Update source file' }), {
    title: 'Bash: Update source file',
    kind: 'edit',
    rawInput: { command, description: 'Update source file' },
    locations: [{ path: `${project}/src/a file.mjs` }],
  });
});

test('ACP resolves literal SSH command operands and marks mixed scripts as execution', () => {
  const locations = (...paths) => paths.map((path) => ({ path: `${project}/${path}` }));
  for (const [command, kind, expected] of [
    [script('cd src && cat a.mjs # file preview'), 'read', locations('src/a.mjs')],
    [script('rm -- old.mjs'), 'delete', locations('old.mjs')],
    [script('mv -- old.mjs new.mjs'), 'move', locations('old.mjs', 'new.mjs')],
    [script(`sed -i '' 's/old/new/' src/a.mjs`), 'edit', locations('src/a.mjs')],
    [script(`rg -n 'term' src`), 'search', locations('src')],
    [script('cat a.mjs && touch new.mjs'), 'execute', locations('a.mjs', 'new.mjs')],
    [
      `ssh device-studio-mac 'cd "${project}" && head -n 5 "src/a b.mjs"'`,
      'read',
      locations('src/a b.mjs'),
    ],
  ]) {
    const call = bash(command);
    assert.equal(call.kind, kind, command);
    assert.deepEqual(call.locations, expected, command);
  }
});

test('ACP skips paths for another device, an unknown cwd or dynamic path expressions', () => {
  const target = `${project}/src/m.mjs`;
  for (const command of [
    `ssh example.org 'cat "${target}"'`,
    `ssh device-other-mac 'cat "${target}"'`,
    `ssh -F custom.conf device 'cat "${target}"'`,
    `ssh device 'cat relative/path'`,
    script('cat "$FILE"'),
    script('cat src/file[12].mjs'),
    script('cd - && cat relative/path'),
    `ssh device 'cat relative/path' > local.txt`,
  ]) {
    assert.equal(bash(command).locations, undefined, command);
  }
  assert.equal(
    bash(script('cat a.mjs'), {}, { ...context, deviceId: other.id }).locations,
    undefined,
  );
});

test('ACP keeps shell commands with side-effecting or ambiguous arguments as execution', () => {
  for (const command of [
    'find src -delete',
    'find src -exec echo {} \\;',
    'rg --pre script term src',
    'cat "$(run-script)"',
    "sed -n '1w out.txt' src/a.mjs",
    '(cd src && cat a.mjs)',
    '(pwd) && cat a.mjs',
    'pwd || cd src',
    'cat a.mjs <<FILE\n$DYNAMIC_TEXT\nFILE',
  ]) {
    const call = bash(script(command));
    assert.equal(call.kind, 'execute', command);
    assert.equal(call.locations, undefined, command);
  }
});

test('ACP passes Bash text and exit codes in the form the command card consumes', () => {
  const contentText = (text) => ({ type: 'content', content: { type: 'text', text } });
  const output = JSON.stringify([
    { type: 'text', text: 'out' },
    { type: 'text', text: 'error' },
  ]);
  assert.deepEqual(toolResult('Bash', output, 2), {
    content: [contentText('out\nerror')],
    rawOutput: { output: 'out\nerror', exitCode: 2 },
  });
  assert.deepEqual(toolResult('Bash', '', 0), { rawOutput: { output: '', exitCode: 0 } });
  assert.deepEqual(toolResult('Bash', 'abc', null).rawOutput, { output: 'abc' });
  assert.equal(toolResult('Bash', 'x'.repeat(21_000), null).rawOutput.output.length, 20_000);
});

test('ACP keeps Read and MCP tool pictures in ACP image blocks', () => {
  const output = JSON.stringify([
    { type: 'text', text: 'Picture' },
    { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AAAA' } },
  ]);
  assert.deepEqual(toolResult('Read', output, null), {
    content: [
      { type: 'content', content: { type: 'text', text: 'Picture' } },
      { type: 'content', content: { type: 'image', mimeType: 'image/png', data: 'AAAA' } },
    ],
  });
});
