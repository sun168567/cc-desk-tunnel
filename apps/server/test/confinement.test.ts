import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { autoModeRules, withAutoMode } from '../src/auto-mode.ts';
import { cliSettings } from '../src/claude.ts';
import { confinedCli, confinement, landlockAvailable, OPEN_IN_DATA } from '../src/confinement.ts';

test('auto mode is told where the project is on the session’s own computer and keeps its own rules', () => {
  const rules = autoModeRules('D:\\work\\shop', { platform: 'win32', shells: ['pwsh', 'bash'] });
  for (const list of Object.values(rules)) assert.equal(list[0], '$defaults');
  const environment = rules.environment.join('\n');
  assert.match(environment, /"D:\\\\work\\\\shop"/);
  assert.match(environment, /"\/d\/work\/shop" in Git Bash/);
  assert.match(environment, /"\/D:\/work\/shop" for scp and sftp/);
  assert.match(environment, /`device-pwsh`, `device-bash`/);
  assert.ok(rules.allow.some((rule) => rule.startsWith('Device Project Work:')));
  assert.ok(rules.soft_deny.some((rule) => rule.startsWith('Outside the Device Project')));
  assert.ok(rules.soft_deny.some((rule) => rule.startsWith('Other Computer Changes')));

  const posix = autoModeRules('/home/me/app', { platform: 'linux', shells: ['bash'] });
  assert.doesNotMatch(posix.environment.join('\n'), /Git Bash/);

  // A session of the service's own has its project here, and every computer is another one.
  const own = autoModeRules('/data/workspace/notes');
  assert.match(own.environment.join('\n'), /"\/data\/workspace\/notes" on this server/);
  assert.deepEqual(own.allow, ['$defaults']);
  assert.ok(!own.soft_deny.some((rule) => rule.startsWith('Outside the Device Project')));
});

test('the rules join the auto mode settings already there, each once', () => {
  const merged = withAutoMode(
    { env: { A: '1' }, autoMode: { soft_deny: ['$defaults', 'Mine'], classifyAllShell: true } },
    { environment: ['$defaults', 'E'], allow: ['$defaults'], soft_deny: ['$defaults', 'S'] },
  );
  assert.deepEqual(merged, {
    env: { A: '1' },
    autoMode: {
      soft_deny: ['$defaults', 'Mine', 'S'],
      classifyAllShell: true,
      environment: ['$defaults', 'E'],
      allow: ['$defaults'],
    },
  });
});

test('the CLI gets the provider settings as they are read here, with a session’s rules', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'cc-desk-tunnel-settings-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'provider.json');
  writeFileSync(path, '{"env":{"ANTHROPIC_BASE_URL":"https://gateway.example"}}');
  assert.equal(cliSettings(undefined), undefined);
  assert.deepEqual(cliSettings(path), { env: { ANTHROPIC_BASE_URL: 'https://gateway.example' } });
  const rules = autoModeRules('/srv/app', { platform: 'linux', shells: ['bash'] });
  assert.deepEqual(cliSettings(undefined, rules), { autoMode: rules });
  assert.deepEqual(cliSettings(path, rules), {
    env: { ANTHROPIC_BASE_URL: 'https://gateway.example' },
    autoMode: rules,
  });
});

test(
  'a confined CLI works in its directories and cannot reach the service’s secrets or change its program',
  { skip: process.platform !== 'linux' && 'Landlock is Linux only', timeout: 60_000 },
  async (t) => {
    if (!(await landlockAvailable())) return t.skip('the kernel has no Landlock');
    const root = mkdtempSync(join(tmpdir(), 'cc-desk-tunnel-confined-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const dataDir = join(root, 'state');
    const program = join(root, 'program');
    const config = join(root, 'config');
    const elsewhere = join(root, 'elsewhere');
    for (const directory of [
      dataDir,
      join(program, '1.0.0'),
      config,
      elsewhere,
      join(dataDir, 'client'),
    ])
      mkdirSync(directory, { recursive: true });
    writeFileSync(join(config, 'service.env'), 'PROXY_TOKEN=SECRET');
    writeFileSync(join(config, 'other'), 'plain');
    writeFileSync(join(dataDir, 'sessions.sqlite'), 'SECRET');
    writeFileSync(join(dataDir, 'client', 'setup.exe'), 'installer');
    writeFileSync(join(program, '1.0.0', 'main.ts'), 'program');
    const confine = confinement({
      dataDir,
      secrets: [join(config, 'service.env')],
      programDir: program,
    });
    for (const name of OPEN_IN_DATA) assert.ok(existsSync(join(dataDir, name)), name);
    const cli = confinedCli(dataDir, confine, '/bin/sh');
    const can = (script: string) => {
      try {
        execFileSync(cli, ['-c', script], { stdio: 'ignore' });
        return true;
      } catch {
        return false;
      }
    };
    const native = join(dataDir, 'native', 'session');
    assert.equal(
      can(`mkdir '${native}' && echo work > '${native}/file' && cat '${native}/file'`),
      true,
    );
    assert.equal(can(`echo hook >> '${join(dataDir, 'terminals', 'hooks')}'`), true);
    assert.equal(can(`echo made > '${join(elsewhere, 'file')}'`), true);
    assert.equal(can(`cat '${join(config, 'other')}'`), true);
    assert.equal(can(`cat '${join(config, 'service.env')}'`), false);
    assert.equal(can(`cat '${join(dataDir, 'sessions.sqlite')}'`), false);
    assert.equal(can(`echo x >> '${join(dataDir, 'client', 'setup.exe')}'`), false);
    assert.equal(can(`echo x > '${join(dataDir, 'new')}'`), false);
    assert.equal(can(`echo x > '${join(dataDir, 'launchers', 'claude')}'`), false);
    assert.equal(can(`cat '${join(program, '1.0.0', 'main.ts')}'`), true);
    assert.equal(can(`echo x >> '${join(program, '1.0.0', 'main.ts')}'`), false);
    assert.equal(can(`echo x > '${join(program, 'current')}'`), false);
  },
);
