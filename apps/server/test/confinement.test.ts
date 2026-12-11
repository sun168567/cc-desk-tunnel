import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { autoModeRules, withAutoMode } from '../src/auto-mode.ts';
import { cliSettings } from '../src/claude.ts';
import {
  COMPILE_CACHE,
  confinedCli,
  confinement,
  landlockAvailable,
  OPEN_IN_DATA,
} from '../src/confinement.ts';

test('auto mode is told where the project is on the session’s computer, and nothing else', () => {
  const rules = autoModeRules('D:\\work\\shop', { platform: 'win32', shells: ['pwsh', 'bash'] });
  for (const list of Object.values(rules)) assert.equal(list[0], '$defaults');
  assert.equal(rules.environment.length, 2);
  const [, project] = rules.environment;
  assert.match(project!, /"D:\\\\work\\\\shop"/);
  assert.match(project!, /Git Bash: "\/d\/work\/shop"/);
  assert.match(project!, /scp and sftp: "\/D:\/work\/shop"/);
  assert.match(project!, /`device`, `device-pwsh`, `device-bash`/);
  assert.equal(rules.soft_deny.length, 2);
  assert.match(rules.soft_deny[1]!, /^Outside the Project:/);

  const posix = autoModeRules('/home/me/app', { platform: 'linux', shells: ['bash'] });
  assert.doesNotMatch(posix.environment.join('\n'), /Git Bash/);

  // A session of the service's own works here: only a project apart from its working directory is told.
  assert.deepEqual(autoModeRules('/data/state/native/s', undefined, '/data/state/native/s'), {
    environment: ['$defaults'],
    soft_deny: ['$defaults'],
  });
  assert.match(
    autoModeRules('/data/workspace/notes', undefined, '/data/state/native/s').environment[1]!,
    /"\/data\/workspace\/notes" on this machine/,
  );
});

test('the rules join the auto mode settings already there, each once', () => {
  const merged = withAutoMode(
    { env: { A: '1' }, autoMode: { soft_deny: ['$defaults', 'Mine'], classifyAllShell: true } },
    { environment: ['$defaults', 'E'], soft_deny: ['$defaults', 'S'] },
  );
  assert.deepEqual(merged, {
    env: { A: '1' },
    autoMode: {
      soft_deny: ['$defaults', 'Mine', 'S'],
      classifyAllShell: true,
      environment: ['$defaults', 'E'],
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
  // A session may read the help without asking; the provider's own rules stay, and none is listed twice.
  const read = 'Read(//app/apps/server/help/**)';
  assert.deepEqual(cliSettings(undefined, undefined, '/app/apps/server/help/'), {
    permissions: { allow: [read] },
  });
  assert.deepEqual(cliSettings(path, rules, '/app/apps/server/help'), {
    env: { ANTHROPIC_BASE_URL: 'https://gateway.example' },
    autoMode: rules,
    permissions: { allow: [read] },
  });
  writeFileSync(
    path,
    JSON.stringify({ permissions: { allow: ['Bash(git status)', read], deny: ['Read(./.env)'] } }),
  );
  assert.deepEqual(cliSettings(path, rules, '/app/apps/server/help'), {
    permissions: { allow: ['Bash(git status)', read], deny: ['Read(./.env)'] },
    autoMode: rules,
  });
  assert.deepEqual(cliSettings(path, rules), {
    permissions: { allow: ['Bash(git status)', read], deny: ['Read(./.env)'] },
    autoMode: rules,
  });
  assert.equal(JSON.stringify(cliSettings(undefined, rules)).includes('permissions'), false);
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
    // The removal check's compiled code may be read, not changed.
    writeFileSync(join(dataDir, COMPILE_CACHE, 'code'), 'compiled');
    assert.equal(can(`cat '${join(dataDir, COMPILE_CACHE, 'code')}'`), true);
    assert.equal(can(`echo x >> '${join(dataDir, COMPILE_CACHE, 'code')}'`), false);
    assert.equal(can(`echo x > '${join(dataDir, COMPILE_CACHE, 'new')}'`), false);
  },
);
