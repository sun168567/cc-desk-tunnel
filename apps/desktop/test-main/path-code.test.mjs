import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pathLike, remarkPathCode } from '../src/pathCode.ts';

// As Claude Code and Codex write the files they refer to, and what in code only looks like a path.
test('inline code that is a path reads as one; what only looks like a path does not', () => {
  for (const path of [
    'src/app.ts',
    'src/app.ts:42',
    'src/app.ts:42:5',
    'src/app.ts:42-50',
    'src/app.ts#L42',
    'src/app.ts#L10-L20',
    'apps/server/',
    './scripts/dev.mjs',
    '../README.md',
    '/etc/hosts',
    'C:\\repo\\project\\main.rs:12:5',
    'D:/work/a.txt',
    'docs\\guide.md',
    'README.md',
    'package.json',
    '说明.md',
    '.env',
    '.gitignore',
    'src/__tests__/file.ts',
    'device-laptop:/D:/notes/a.md:12',
    'device-hfdn-11914:D:\\work\\x.ts',
    'server:/srv/app/log.txt',
  ])
    assert.equal(pathLike(path), true, path);
  for (const words of [
    'npm run build',
    'https://example.com/a.ts',
    'device-laptop://x',
    'devices:/a.ts',
    'file:///C:/a.ts',
    'vscode://file/a.ts',
    '@scope/pkg',
    '--out-dir/x',
    'application/json',
    'text/plain',
    'HTTP/2',
    'process.env',
    'obj.method',
    'console.log',
    '1.2.3',
    'v1.2',
    '42',
    '/',
    './',
    '..',
    'a/b c',
    '$HOME/x',
    'src/*.ts',
    'git log --oneline',
    'sharePath=/probe/users/u1',
    '--out=dist/a.js',
    '/…/users/x',
    'src/.../a.ts',
    'x',
  ])
    assert.equal(pathLike(words), false, words);
});

test('a path in inline code becomes a link with that code as its text; code in a link stays as it is', () => {
  const code = (value) => ({ type: 'inlineCode', value });
  const tree = {
    type: 'root',
    children: [
      {
        type: 'paragraph',
        children: [
          { type: 'text', value: '见 ' },
          code('src/a.ts:12'),
          { type: 'text', value: ' 与 ' },
          code('npm test'),
          { type: 'link', url: 'b.ts', children: [code('b.ts')] },
        ],
      },
    ],
  };
  remarkPathCode()(tree);
  assert.deepEqual(tree.children[0].children, [
    { type: 'text', value: '见 ' },
    {
      type: 'link',
      url: 'src/a.ts:12',
      children: [code('src/a.ts:12')],
      data: { hProperties: { dataCodePath: true } },
    },
    { type: 'text', value: ' 与 ' },
    code('npm test'),
    { type: 'link', url: 'b.ts', children: [code('b.ts')] },
  ]);
});
