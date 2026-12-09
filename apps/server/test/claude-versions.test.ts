import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import type { ClaudeVersions as State } from '@cc-desk-tunnel/protocol';
import { ClaudeVersions } from '../src/claude-versions.ts';
import { confinedCli, confinement, landlockAvailable } from '../src/confinement.ts';
import { saying, zhOf } from './fixtures/zh.ts';

// A stand-in for npm: `view` names the newest version, `install` puts a "program" that is its version's text where
// npm puts the CLI's link. 9.9.9 is not published; 2.1.401 installs a program that says it is another version.
const NPM = `
const { mkdirSync, writeFileSync, appendFileSync } = require('node:fs');
const { join } = require('node:path');
const args = process.argv.slice(2);
appendFileSync(process.env.NPM_LOG, args.join(' ') + '\\n');
if (args[0] === 'view') { process.stdout.write('2.1.400\\n'); process.exit(0); }
const version = args.at(-1).split('@').at(-1);
if (version === '9.9.9') {
  process.stderr.write('npm notice New major version of npm available!\\nnpm error code ETARGET\\nnpm error notarget No matching version found for @anthropic-ai/claude-code@9.9.9.\\nnpm error A complete log of this run can be found in: /tmp/x.log\\n');
  process.exit(1);
}
const prefix = args[args.indexOf('--prefix') + 1];
mkdirSync(join(prefix, 'bin'), { recursive: true });
writeFileSync(join(prefix, 'bin', 'claude'), version === '2.1.401' ? '2.1.999' : version);
`;

function setup(t: TestContext, root = true) {
  const dir = mkdtempSync(join(tmpdir(), 'claude-versions-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const npm = join(dir, 'npm.cjs');
  writeFileSync(npm, NPM);
  const log = join(dir, 'npm.log');
  writeFileSync(log, '');
  process.env.NPM_LOG = log;
  const bundled = join(dir, 'bundled-claude');
  writeFileSync(bundled, '2.1.321');
  const states: State[] = [];
  const make = () =>
    new ClaudeVersions({
      ...(root && { root: join(dir, 'program', 'claude') }),
      dataDir: dir,
      bundled,
      launcher: (path) => `launch:${path}`,
      npm: [process.execPath, npm],
      versionOf: async (program) => `${readFileSync(program, 'utf8')} (Claude Code)`,
      publish: (state) => states.push(state),
    });
  return { dir, root: join(dir, 'program', 'claude'), bundled, states, make, log };
}

test('without a place for it there is only the bundled Claude Code', async (t) => {
  const { make, bundled } = setup(t, false);
  const versions = make();
  assert.deepEqual(await versions.state(), {
    available: false,
    bundled: '2.1.321',
    uses: { chat: 'bundled', terminal: 'bundled' },
    state: 'idle',
  });
  assert.equal(versions.executable('chat'), bundled);
  assert.throws(() => versions.install('latest'), saying(/只能使用自带/));
  await versions.check();
  assert.equal((await versions.state()).latest, undefined);
});

test('the newest version is installed beside the bundled one and chosen per kind of session', async (t) => {
  const { make, root, bundled, states } = setup(t);
  const versions = make();
  await versions.check();
  assert.equal((await versions.state()).latest, '2.1.400');
  await versions.install('latest');
  const state = await versions.state();
  assert.equal(state.custom, '2.1.400');
  assert.equal(state.state, 'idle');
  assert.equal(readFileSync(join(root, 'current'), 'utf8'), '2.1.400\n');
  assert.ok(!existsSync(join(root, '.npm-cache')));
  // Installing a version chooses it for nothing.
  assert.equal(versions.executable('chat'), bundled);
  assert.ok(states.some((s) => s.state === 'installing' && s.target === '2.1.400'));
  versions.use({ chat: 'custom' });
  assert.equal(versions.executable('chat'), `launch:${join(root, '2.1.400', 'bin', 'claude')}`);
  assert.equal(versions.executable('terminal'), bundled);
  assert.deepEqual((await versions.state()).uses, { chat: 'custom', terminal: 'bundled' });
  // What was installed and chosen is found again when the service starts.
  const again = make();
  assert.equal((await again.state()).custom, '2.1.400');
  assert.equal(again.executable('chat'), `launch:${join(root, '2.1.400', 'bin', 'claude')}`);
});

test('a version typed in replaces the custom one; the one replaced goes when the service starts again', async (t) => {
  const { make, root, log } = setup(t);
  const versions = make();
  await versions.install('2.1.330');
  versions.use({ terminal: 'custom' });
  await versions.install('2.1.332');
  assert.equal((await versions.state()).custom, '2.1.332');
  // A session may still run it.
  assert.ok(existsSync(join(root, '2.1.330')));
  assert.equal(versions.executable('terminal'), `launch:${join(root, '2.1.332', 'bin', 'claude')}`);
  // The same version again installs nothing.
  const installs = () =>
    readFileSync(log, 'utf8')
      .split('\n')
      .filter((l) => l.startsWith('install')).length;
  const before = installs();
  await versions.install('2.1.332');
  assert.equal(installs(), before);
  // Nor does taking back the one replaced.
  await versions.install('2.1.330');
  assert.equal(installs(), before);
  assert.equal((await versions.state()).custom, '2.1.330');
  await versions.install('2.1.332');
  make();
  assert.ok(!existsSync(join(root, '2.1.330')));
  assert.ok(existsSync(join(root, '2.1.332')));
});

test('a failed installation leaves the custom version as it was and says why', async (t) => {
  const { make, root } = setup(t);
  const versions = make();
  await versions.install('2.1.330');
  await versions.install('9.9.9');
  let state = await versions.state();
  assert.equal(state.state, 'failed');
  assert.equal(state.custom, '2.1.330');
  assert.match(zhOf(state.detail!), /9\.9\.9 没有装上.*No matching version found/);
  assert.ok(!existsSync(join(root, '9.9.9')));
  await versions.install('2.1.401');
  state = await versions.state();
  assert.match(zhOf(state.detail!), /报告版本是 2\.1\.999/);
  assert.equal(state.custom, '2.1.330');
  assert.ok(!existsSync(join(root, '2.1.401')));
});

test('one installation at a time', async (t) => {
  const { make } = setup(t);
  const versions = make();
  const first = versions.install('2.1.330');
  assert.throws(() => versions.install('2.1.331'), saying(/正在安装/));
  await assert.rejects(versions.remove(), saying(/正在安装/));
  await first;
  assert.equal((await versions.state()).custom, '2.1.330');
});

test('uninstalling the custom version brings back the bundled one for all', async (t) => {
  const { make, root, bundled } = setup(t);
  const versions = make();
  assert.throws(() => versions.use({ chat: 'custom' }), saying(/还没有安装自定义版本/));
  await versions.install('2.1.330');
  versions.use({ chat: 'custom', terminal: 'custom' });
  await versions.remove();
  assert.equal(versions.executable('chat'), bundled);
  assert.equal(versions.executable('terminal'), bundled);
  assert.ok(!existsSync(join(root, 'current')));
  assert.ok(existsSync(join(root, '2.1.330')));
  const state = await versions.state();
  assert.equal(state.custom, undefined);
  assert.deepEqual(state.uses, { chat: 'bundled', terminal: 'bundled' });
  // A custom version installed later is chosen anew.
  await versions.install('2.1.331');
  assert.equal(versions.executable('chat'), bundled);
  await versions.remove();
  make();
  assert.deepEqual(readdirSync(root), []);
});

test('a custom version gone from its place leaves the bundled one in use', async (t) => {
  const { make, root, bundled } = setup(t);
  const versions = make();
  await versions.install('2.1.330');
  versions.use({ chat: 'custom' });
  rmSync(join(root, '2.1.330'), { recursive: true });
  assert.equal(versions.executable('chat'), bundled);
  const again = make();
  assert.equal((await again.state()).custom, undefined);
  assert.equal((await again.state()).uses.chat, 'bundled');
});

test(
  'a custom version installed while the service runs starts confined and cannot change itself',
  { skip: process.platform !== 'linux' && 'Landlock is Linux only', timeout: 60_000 },
  async (t) => {
    if (!(await landlockAvailable())) return t.skip('the kernel has no Landlock');
    const dir = mkdtempSync(join(tmpdir(), 'claude-versions-confined-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const dataDir = join(dir, 'state');
    const config = join(dir, 'config');
    // A service that never upgraded has no directory of programs yet.
    const program = join(dir, 'program');
    for (const directory of [dataDir, config]) mkdirSync(directory, { recursive: true });
    const secret = join(config, 'service.env');
    writeFileSync(secret, 'PROXY_TOKEN=SECRET');
    const confine = confinement({ dataDir, secrets: [secret], programDir: program });
    // npm that installs a CLI which tells whether it could change its own program and read the secret.
    const template = join(dir, 'claude.sh');
    writeFileSync(
      template,
      [
        '#!/bin/sh',
        'if [ "$1" = --version ]; then echo "VERSION (Claude Code)"; exit 0; fi',
        '(echo x >> "$0") 2>/dev/null && echo changed || echo unchanged',
        `(cat '${secret}') >/dev/null 2>&1 && echo read || echo unread`,
        '',
      ].join('\n'),
    );
    const npm = join(dir, 'npm.cjs');
    writeFileSync(
      npm,
      `
const { mkdirSync, readFileSync, writeFileSync } = require('node:fs');
const { join } = require('node:path');
const args = process.argv.slice(2);
const version = args.at(-1).split('@').at(-1);
const prefix = args[args.indexOf('--prefix') + 1];
mkdirSync(join(prefix, 'bin'), { recursive: true });
const program = readFileSync(${JSON.stringify(template)}, 'utf8').replace('VERSION', version);
writeFileSync(join(prefix, 'bin', 'claude'), program, { mode: 0o755 });
`,
    );
    const versions = new ClaudeVersions({
      root: join(program, 'claude'),
      dataDir,
      bundled: '/bin/true',
      launcher: (path) => confinedCli(dataDir, confine, path, 'claude-custom'),
      npm: [process.execPath, npm],
      publish: () => {},
    });
    await versions.install('2.1.500');
    const state = await versions.state();
    assert.equal(state.custom, '2.1.500', state.detail && zhOf(state.detail));
    versions.use({ chat: 'custom' });
    const launcher = versions.executable('chat');
    assert.equal(launcher, join(dataDir, 'launchers', 'claude-custom'));
    assert.equal(execFileSync(launcher, ['go'], { encoding: 'utf8' }), 'unchanged\nunread\n');
    assert.equal(versions.executable('terminal'), '/bin/true');
  },
);
