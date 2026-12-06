import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  activateTab,
  closeOtherTabs,
  closeTab,
  closeTabsToRight,
  codeLanguageOf,
  collapseBreadcrumbs,
  emptyTabs,
  fileBreadcrumbs,
  fileIconKind,
  openTab,
  pinTab,
  removeTabsUnder,
  renameTabs,
} from '../src/fileViewer.ts';

test('recognizes syntax languages across extensions, dotfiles and special filenames', () => {
  const cases = [
    ['src/index.ts', 'ts'],
    ['src/App.tsx', 'tsx'],
    ['scripts/build.mjs', 'js'],
    ['src/View.jsx', 'jsx'],
    ['package.json', 'json'],
    ['tsconfig.json', 'json'],
    ['.prettierrc', 'json'],
    ['src/style.css', 'css'],
    ['src/theme.scss', 'scss'],
    ['index.html', 'html'],
    ['icon.svg', 'xml'],
    ['pom.xml', 'xml'],
    ['README.md', 'markdown'],
    ['guide.mdx', 'markdown'],
    ['script.py', 'python'],
    ['server.go', 'go'],
    ['lib.rs', 'rust'],
    ['Main.java', 'java'],
    ['App.kt', 'kotlin'],
    ['native.cpp', 'cpp'],
    ['header.h', 'cpp'],
    ['Program.cs', 'csharp'],
    ['schema.sql', 'sql'],
    ['.github/workflows/ci.yml', 'yaml'],
    ['Cargo.toml', 'toml'],
    ['Cargo.lock', 'toml'],
    ['deploy/manage.sh', 'shell'],
    ['.bashrc', 'shell'],
    ['scripts/prepare.ps1', 'powershell'],
    ['Dockerfile', 'dockerfile'],
    ['Dockerfile.prod', 'dockerfile'],
    ['Containerfile', 'dockerfile'],
    ['config.ini', 'ini'],
    ['.env', 'ini'],
    ['.env.local', 'ini'],
    ['data.bin', null],
    ['LICENSE', null],
  ];
  for (const [path, expected] of cases) {
    assert.equal(codeLanguageOf(path), expected, path);
  }
});

test('classifies file icon categories consistently', () => {
  assert.equal(fileIconKind('src', true), 'folder');
  assert.equal(fileIconKind('logo.png'), 'image');
  assert.equal(fileIconKind('icon.svg'), 'image');
  assert.equal(fileIconKind('bundle.tar.gz'), 'archive');
  assert.equal(fileIconKind('App.tsx'), 'ts');
  assert.equal(fileIconKind('index.mjs'), 'js');
  assert.equal(fileIconKind('Dockerfile'), 'shell');
  assert.equal(fileIconKind('README.md'), 'markdown');
  assert.equal(fileIconKind('notes.txt'), 'text');
  assert.equal(fileIconKind('data.bin'), 'file');
});

test('preview tabs replace in place until pinned, following VS Code rules', () => {
  let state = emptyTabs();
  // Single click opens a preview tab.
  state = openTab(state, { style: 'windows', place: 'local', path: 'C:\\Repo\\a.ts' });
  assert.equal(state.tabs.length, 1);
  assert.equal(state.tabs[0].pinned, false);
  assert.equal(state.active, 'local:c:\\repo\\a.ts');

  // Another single click replaces that preview tab rather than adding a second tab.
  state = openTab(state, { style: 'windows', place: 'local', path: 'C:\\Repo\\b.ts' });
  assert.equal(state.tabs.length, 1);
  assert.equal(state.tabs[0].path, 'C:\\Repo\\b.ts');
  assert.equal(state.tabs[0].pinned, false);

  // Pinning fixes the tab; the next single click opens a new preview tab beside it.
  state = pinTab(state, state.active);
  assert.equal(state.tabs[0].pinned, true);
  state = openTab(state, { style: 'windows', place: 'local', path: 'C:\\Repo\\c.ts' });
  assert.deepEqual(
    state.tabs.map((tab) => [tab.path, tab.pinned]),
    [
      ['C:\\Repo\\b.ts', true],
      ['C:\\Repo\\c.ts', false],
    ],
  );

  // Single-clicking an already-pinned file activates it (case-insensitively on Windows) and keeps it pinned.
  state = openTab(state, { style: 'windows', place: 'local', path: 'c:\\repo\\b.ts' });
  assert.equal(state.active, 'local:c:\\repo\\b.ts');
  assert.equal(state.tabs[0].pinned, true);
  assert.equal(state.tabs.length, 2);

  // Double-clicking the preview tab's file pins it in place.
  state = openTab(
    state,
    { style: 'windows', place: 'local', path: 'C:\\Repo\\c.ts' },
    { pin: true },
  );
  assert.equal(state.tabs[1].pinned, true);

  // Tabs from another computer or the server coexist even with identical paths.
  state = openTab(
    state,
    { style: 'posix', place: 'server', path: '/work/a.md' },
    { line: 15, endLine: 25, at: 99 },
  );
  assert.equal(state.tabs.length, 3);
  assert.equal(state.tabs[2].source, true);
  assert.equal(state.tabs[2].line, 15);
  assert.equal(state.tabs[2].endLine, 25);
});

test('closing, renaming and deleting update open tabs and active selection cleanly', () => {
  let state = emptyTabs();
  for (const name of ['a.ts', 'b.ts', 'c.ts', 'd.ts']) {
    state = openTab(
      state,
      { style: 'posix', place: 'local', path: `/repo/src/${name}` },
      { pin: true },
    );
  }
  state = activateTab(state, 'local:/repo/src/b.ts');
  // Closing the active tab selects its right neighbor.
  state = closeTab(state, 'local:/repo/src/b.ts');
  assert.equal(state.active, 'local:/repo/src/c.ts');
  assert.deepEqual(
    state.tabs.map((tab) => tab.path),
    ['/repo/src/a.ts', '/repo/src/c.ts', '/repo/src/d.ts'],
  );

  // Close to the right trims trailing tabs and pulls active back if needed.
  state = activateTab(state, 'local:/repo/src/d.ts');
  state = closeTabsToRight(state, 'local:/repo/src/c.ts');
  assert.equal(state.active, 'local:/repo/src/c.ts');
  assert.equal(state.tabs.length, 2);

  // Renaming a parent directory updates every tab inside it.
  state = renameTabs(state, 'posix', 'local', '/repo/src', '/repo/lib');
  assert.deepEqual(
    state.tabs.map((tab) => tab.path),
    ['/repo/lib/a.ts', '/repo/lib/c.ts'],
  );
  assert.equal(state.active, 'local:/repo/lib/c.ts');

  // Close others leaves only the chosen tab.
  state = closeOtherTabs(state, 'local:/repo/lib/a.ts');
  assert.deepEqual(
    state.tabs.map((tab) => tab.path),
    ['/repo/lib/a.ts'],
  );

  // Deleting a folder closes tabs inside it while leaving tabs on other places untouched.
  state = openTab(
    state,
    { style: 'posix', place: 'server', path: '/repo/lib/a.ts' },
    { pin: true },
  );
  state = removeTabsUnder(state, 'posix', 'local', ['/repo/lib']);
  assert.deepEqual(
    state.tabs.map((tab) => [tab.place, tab.path]),
    [['server', '/repo/lib/a.ts']],
  );
});

test('breadcrumbs show project-relative paths inside the project and fold middle folders when narrow', () => {
  const inside = fileBreadcrumbs(
    'windows',
    'D:\\work\\app\\packages\\ui\\src\\components\\Button.tsx',
    'D:\\work\\app',
  );
  assert.deepEqual(
    inside.map((step) => [step.label, step.directory]),
    [
      ['app', true],
      ['packages', true],
      ['ui', true],
      ['src', true],
      ['components', true],
      ['Button.tsx', false],
    ],
  );
  assert.equal(inside[0].path, 'D:\\work\\app');
  assert.equal(inside[3].path, 'D:\\work\\app\\packages\\ui\\src');

  const outside = fileBreadcrumbs('posix', '/etc/nginx/nginx.conf', '/home/me/project');
  assert.deepEqual(
    outside.map((step) => step.label),
    ['/', 'etc', 'nginx', 'nginx.conf'],
  );

  // Plenty of width: nothing collapsed.
  const wide = collapseBreadcrumbs(inside, 900, () => 60);
  assert.equal(wide.collapsed.length, 0);
  assert.equal(wide.head.length, 6);

  // Tight width: keeps project root + "…" + trailing segments that fit.
  const medium = collapseBreadcrumbs(inside, 230, () => 50);
  assert.deepEqual(
    medium.head.map((step) => step.label),
    ['app'],
  );
  assert.deepEqual(
    medium.collapsed.map((step) => step.label),
    ['packages', 'ui', 'src'],
  );
  assert.deepEqual(
    medium.tail.map((step) => step.label),
    ['components', 'Button.tsx'],
  );

  // Very narrow width: collapses all middle folders into "…", keeping root and filename.
  const tight = collapseBreadcrumbs(inside, 120, () => 50);
  assert.deepEqual(
    tight.head.map((step) => step.label),
    ['app'],
  );
  assert.deepEqual(
    tight.collapsed.map((step) => step.label),
    ['packages', 'ui', 'src', 'components'],
  );
  assert.deepEqual(
    tight.tail.map((step) => step.label),
    ['Button.tsx'],
  );
});
