import assert from 'node:assert/strict';
import { test } from 'node:test';
import { diffRows } from '../src/lineDiff.ts';
import { insideOf } from '../src/paths.ts';
import { inputFind, inputParts, seen, timeSpan } from '../src/toolInput.ts';

const parts = (tool, input) => inputParts(tool, JSON.stringify(input, null, 2));

test('a call is shown with all it was given, what it is about on its own', () => {
  assert.deepEqual(
    parts('Bash', {
      command: 'a\nb',
      description: '说明',
      timeout: 120000,
      run_in_background: true,
      dangerouslyDisableSandbox: true,
    }),
    [
      { kind: 'command', text: 'a\nb' },
      { kind: 'timeout', ms: 120000 },
      { kind: 'background' },
      { kind: 'field', name: 'dangerouslyDisableSandbox', text: 'true' },
      { kind: 'described', text: '说明' },
    ],
  );
  const edit = { file_path: '/p/a.ts', old_string: 'a', new_string: 'b' };
  const shown = [
    { kind: 'path', text: '/p/a.ts' },
    { kind: 'edit', before: 'a', after: 'b' },
  ];
  assert.deepEqual(parts('Edit', { ...edit, replace_all: false }), shown);
  assert.deepEqual(parts('Edit', { ...edit, replace_all: true }), [
    ...shown,
    { kind: 'replaceAll' },
  ]);
  assert.deepEqual(parts('Write', { file_path: '/p/a.ts', content: 'x' }), [
    shown[0],
    { kind: 'content', text: 'x' },
  ]);
});

test('what is set for one of several edits stays with that edit', () => {
  const [first, second] = ['a', 'b'].map((text) => ({ old_string: text, new_string: text + text }));
  assert.deepEqual(
    parts('MultiEdit', {
      file_path: '/p/a.ts',
      edits: [
        { ...first, replace_all: true },
        { ...second, replace_all: false },
      ],
      other: 1,
    }),
    [
      { kind: 'path', text: '/p/a.ts' },
      { kind: 'edit', before: 'a', after: 'aa', set: [{ kind: 'replaceAll' }] },
      { kind: 'edit', before: 'b', after: 'bb' },
      { kind: 'field', name: 'other', text: '1' },
    ],
  );
});

test('what is not known is shown as it came', () => {
  // A tool of someone else's may mean something of its own by the same names.
  assert.deepEqual(parts('mcp__x__run', { timeout: 5, replace_all: false, file_path: '/p/a' }), [
    { kind: 'field', name: 'timeout', text: '5' },
    { kind: 'field', name: 'replace_all', text: 'false' },
    { kind: 'field', name: 'file_path', text: '/p/a' },
  ]);
  assert.deepEqual(
    parts('Bash', { command: 'a', timeout: '5', run_in_background: 'no', description: 3 }).slice(1),
    [
      { kind: 'field', name: 'timeout', text: '5' },
      { kind: 'field', name: 'run_in_background', text: 'no' },
      { kind: 'field', name: 'description', text: '3' },
    ],
  );
  for (const input of ['{"command": "a', '[]', '"a"', '{}'])
    assert.equal(inputParts('Bash', input), null);
  assert.deepEqual(inputFind(null, '{"a'), [['toolInput', '{"a']]);
});

test('a time is told in whole units, never rounded', () => {
  assert.deepEqual(timeSpan(120000), { unit: 'minutes', count: 2 });
  assert.deepEqual(timeSpan(90000), { unit: 'seconds', count: 90 });
  assert.deepEqual(timeSpan(90500), { unit: 'milliseconds', count: 90500 });
});

test('a path is told from the project only when it is in it', () => {
  assert.equal(insideOf('D:\\work\\Order\\src\\a.ts', 'd:/work/order/'), 'src/a.ts');
  assert.equal(insideOf('/work/order/src/a.ts', '/work/order'), 'src/a.ts');
  for (const [path, folder] of [
    ['D:\\work\\order-old\\a.ts', 'D:\\work\\order'],
    ['D:\\work\\order\\..\\other\\a.ts', 'D:\\work\\order'],
    ['D:\\work\\order\\.. \\a.ts', 'D:\\work\\order'],
    ['/work/Order/a.ts', '/work/order'],
    ['/work/order', '/work/order'],
    ['src/a.ts', '/work/order'],
    ['/work/order/a.ts', undefined],
  ])
    assert.equal(insideOf(path, folder), null, path);
});

test('characters plain text would hide are named, and nothing is lost', () => {
  const signs = (text) => {
    const pieces = seen(text);
    assert.equal(pieces.map((piece) => piece.text).join(''), text);
    return pieces.flatMap((piece) => piece.sign ?? []);
  };
  assert.deepEqual(signs('a\u202Eb\u200Bc\rd\u00A0e'), [
    '\\u{202E}',
    '\\u{200B}',
    '\\r',
    '\\u{00A0}',
  ]);
  assert.deepEqual(signs(`a${' '.repeat(40)}b${'\n'.repeat(6)}c`), ['␣ ×40', '⏎ ×5']);
  assert.deepEqual(signs(`中文\u3000👩‍💻 ❤️\n\tif (x)${' '.repeat(39)}{\n\n\n}`), []);
});

test('an edit is told line by line, with the words that changed in a line', () => {
  assert.deepEqual(
    diffRows('a\nlet timeout = 3000;\nb', 'a\nlet timeout = 5000;\nb').map(
      ({ kind, text, marks }) => [
        kind,
        text.trimEnd(),
        marks.map(([from, to]) => text.slice(from, to)),
      ],
    ),
    [
      ['same', 'a', []],
      ['removed', 'let timeout = 3000;', ['3']],
      ['added', 'let timeout = 5000;', ['5']],
      ['same', 'b', []],
    ],
  );
});
