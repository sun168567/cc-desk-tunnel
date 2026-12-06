import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync, realpathSync } from 'node:fs';
import { access, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { stayOnline } from '../../cli/src/online.mjs';
import { useLanguage } from '../../cli/src/i18n.mjs';
import {
  MAX_BG_COMMAND_LENGTH,
  MAX_BG_COMMAND_PREVIEW_LENGTH,
  MAX_BG_CWD_LENGTH,
  MAX_BG_LOG_BYTES,
  MAX_BG_OFFER_BYTES,
  MAX_FRAME_BYTES,
  bgAnswerSchema,
  bgOfferSchema,
  jsonByteLength,
} from '@cc-desk-tunnel/protocol';
import {
  BgServiceManager,
  readPosixProcessStart,
  sanitizeServiceEnvironment,
  sweepPosixOrphans,
} from '../electron/bg-manager.mjs';
import { findGitBash } from '../electron/git-bash.mjs';

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

async function waitUntil(predicate, label, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await delay(40);
  }
  assert.fail(`Timed out waiting for ${label}`);
}

// A command line running a script of the test's with this Node: the script goes in a file of its own.
const scripts = mkdtempSync(join(tmpdir(), 'cc-bg-scripts-'));
process.on('exit', () => rmSync(scripts, { recursive: true, force: true }));
let scriptCount = 0;
function nodeInlineCommand(jsSource) {
  const file = join(scripts, `script-${scriptCount++}.cjs`);
  writeFileSync(file, jsSource);
  if (process.platform === 'win32') {
    const quote = (value) => `'${value.replaceAll("'", "''")}'`;
    return `& ${quote(process.execPath)} ${quote(file)}`;
  }
  const quote = (value) => `'${value.replaceAll("'", "'\\''")}'`;
  return `${quote(process.execPath)} ${quote(file)}`;
}

test('sanitizeServiceEnvironment strips client credentials and internal variables while keeping user and service vars', () => {
  const cleaned = sanitizeServiceEnvironment(
    {
      PATH: '/usr/bin',
      HOME: '/home/dev',
      CCDT_TOKEN: 'secret-token',
      CC_DESK_TUNNEL_START: '{"token":"secret"}',
      CC_DESK_TUNNEL_PWSH: 'C:\\pwsh.exe',
      CC_DESK_TUNNEL_BASH: 'C:\\bash.exe',
      CC_DESK_TUNNEL_FILES: 'server',
      PROXY_TOKEN: 'proxy-secret',
      ELECTRON_RUN_AS_NODE: '1',
      ELECTRON_CUSTOM_FLAG: 'yes',
      CHROME_CRASHPAD_PIPE_NAME: 'pipe',
      OPENSSH_POSIX_FD_STATE: 'fd',
      USER_CUSTOM: 'kept',
    },
    { CC_DESK_TUNNEL_SERVICE: 'wss://example.test:8787/ws' },
  );
  assert.equal(cleaned.USER_CUSTOM, 'kept');
  assert.equal(cleaned.CC_DESK_TUNNEL_SERVICE, 'wss://example.test:8787/ws');
  for (const forbidden of [
    'CCDT_TOKEN',
    'CC_DESK_TUNNEL_START',
    'CC_DESK_TUNNEL_PWSH',
    'CC_DESK_TUNNEL_BASH',
    'CC_DESK_TUNNEL_FILES',
    'PROXY_TOKEN',
    'ELECTRON_RUN_AS_NODE',
    'ELECTRON_CUSTOM_FLAG',
    'CHROME_CRASHPAD_PIPE_NAME',
    'OPENSSH_POSIX_FD_STATE',
  ]) {
    assert.equal(forbidden in cleaned, false, forbidden);
  }
});

test(
  'BgServiceManager runs real processes, merges and rotates raw logs, kills only the target process tree on stop, and tracks unexpected exits',
  { timeout: 45_000 },
  async (t) => {
    const root = realpathSync.native(await mkdtemp(join(tmpdir(), 'cc-bg-mgr-')));
    const projectDir = join(root, '项目 目录');
    await mkdir(projectDir, { recursive: true });
    let allow = true;
    const unexpected = [];

    const prevSecret = process.env.CCDT_TOKEN;
    process.env.CCDT_TOKEN = 'must-never-leak-to-bg';
    const manager = new BgServiceManager({
      baseDir: root,
      serviceUrl: 'wss://example.test:8787/ws',
      allowStart: () => allow,
      graceMs: 600,
      rotateBytes: 4096,
      skipLoginEnv: true,
    });
    manager.onUnexpectedExit((evt) => unexpected.push(evt));

    t.after(
      async () => {
        if (prevSecret === undefined) delete process.env.CCDT_TOKEN;
        else process.env.CCDT_TOKEN = prevSecret;
        await manager.close(500);
        await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      },
      { timeout: 20_000 },
    );

    // 1. Validation & allowStart toggle.
    for (const badName of ['', '../escape', 'a..b', 'a/b', 'Upper', '-dash', 'a'.repeat(41)]) {
      const res = await manager.run({ name: badName, command: 'echo hi', cwd: projectDir });
      assert.equal(res.ok, false, badName);
    }
    const badCwd = await manager.run({
      name: 'bad-cwd',
      command: 'echo hi',
      cwd: join(root, 'does-not-exist'),
    });
    assert.equal(badCwd.ok, false);
    assert.equal(badCwd.code, 'invalid_cwd');

    allow = false;
    const blocked = await manager.run({ name: 'denied', command: 'echo hi', cwd: projectDir });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.code, 'disabled');
    allow = true;

    // 2. Environment sanitization, Unicode cwd, stdin EOF, merged stdout+stderr, and log rotation.
    const envCheckCmd = nodeInlineCommand(`
      const chunks = [];
      process.stdin.on('data', (c) => chunks.push(c));
      process.stdin.on('end', () => {
        process.stderr.write('STDERR_RAW_LINE\\n');
        for (let i = 0; i < 100; i++) {
          process.stdout.write('line-' + String(i).padStart(3, '0') + '-' + 'x'.repeat(48) + '\\n');
        }
        process.stdout.write(JSON.stringify({
          cwd: process.cwd(),
          leaked: Boolean(process.env.CCDT_TOKEN),
          service: process.env.CC_DESK_TUNNEL_SERVICE,
          stdinBytes: Buffer.concat(chunks).length,
        }) + '\\n');
      });
    `);
    const started = await manager.run({
      name: 'probe',
      command: envCheckCmd,
      cwd: projectDir,
      session: { id: randomUUID(), title: '探测会话' },
    });
    assert.equal(started.ok, true, started.message);

    await waitUntil(
      () => manager.getOffer().find((s) => s.name === 'probe')?.state === 'exited',
      'probe exit',
    );
    const probeSummary = manager.getOffer().find((s) => s.name === 'probe');
    assert.equal(probeSummary.exitCode, 0);
    assert.equal(unexpected.length, 0);

    // Log rotated because output exceeded 4096 bytes.
    const rotatedExists = await access(join(manager.logsDirectory, 'probe.log.1')).then(
      () => true,
      () => false,
    );
    assert.equal(rotatedExists, true);

    const fullTail = await manager.log('probe', 200);
    assert.equal(fullTail.ok, true);
    assert.match(fullTail.log, /STDERR_RAW_LINE/);
    assert.match(fullTail.log, /line-000-/);
    assert.match(fullTail.log, /line-099-/);
    const jsonLine = fullTail.log.split('\n').find((line) => line.trim().startsWith('{'));
    assert.ok(jsonLine, fullTail.log);
    const parsedProbe = JSON.parse(jsonLine);
    assert.equal(parsedProbe.cwd, resolve(projectDir));
    assert.equal(parsedProbe.leaked, false);
    assert.equal(parsedProbe.service, 'wss://example.test:8787/ws');
    assert.equal(parsedProbe.stdinBytes, 0);

    // 3. Process-tree isolation on `stop`: kills child + grandchild of target service while leaving sibling untouched.
    const childPidFile = join(root, 'grandchild.pid');
    const treeScript = nodeInlineCommand(`
      const { spawn } = require('node:child_process');
      const { writeFileSync } = require('node:fs');
      const grand = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      writeFileSync(${JSON.stringify(childPidFile)}, String(grand.pid));
      setInterval(() => {}, 1000);
    `);
    const siblingScript = nodeInlineCommand(`
      process.stdout.write('sibling-ready\\n');
      setInterval(() => {}, 1000);
    `);

    const treeRun = await manager.run({ name: 'tree-svc', command: treeScript, cwd: projectDir });
    const siblingRun = await manager.run({
      name: 'sibling-svc',
      command: siblingScript,
      cwd: projectDir,
    });
    assert.equal(treeRun.ok, true);
    assert.equal(siblingRun.ok, true);

    const grandchildPid = await waitUntil(async () => {
      try {
        const val = Number((await readFile(childPidFile, 'utf8')).trim());
        return val > 0 && pidAlive(val) ? val : 0;
      } catch {
        return 0;
      }
    }, 'grandchild spawn');
    const treeParentPid = treeRun.service.pid;
    const siblingPid = siblingRun.service.pid;
    assert.equal(pidAlive(treeParentPid), true);
    assert.equal(pidAlive(siblingPid), true);

    // Stopping `tree-svc` kills both parent and grandchild, does NOT trigger unexpected exit, and keeps `sibling-svc` alive!
    const stopRes = await manager.stop('tree-svc');
    assert.equal(stopRes.ok, true);
    assert.equal(stopRes.service.state, 'stopped');
    await waitUntil(
      () => !pidAlive(treeParentPid) && !pidAlive(grandchildPid),
      'tree processes gone',
    );
    assert.equal(pidAlive(siblingPid), true);
    assert.equal(unexpected.length, 0);

    // Restarting `sibling-svc` replaces PID cleanly without firing unexpected exit.
    const restartRes = await manager.restart('sibling-svc');
    assert.equal(restartRes.ok, true);
    assert.notEqual(restartRes.service.pid, siblingPid);
    await waitUntil(() => !pidAlive(siblingPid), 'old sibling pid gone');
    assert.equal(unexpected.length, 0);

    // Disabling `allowStart` blocks Claude-initiated `restart` while keeping running `sibling-svc` alive,
    // whereas user-initiated restart (`byUser: true`) still succeeds!
    allow = false;
    const blockedRestart = await manager.handleRequest({ action: 'restart', name: 'sibling-svc' });
    assert.equal(blockedRestart.ok, false);
    assert.equal(blockedRestart.code, 'disabled');
    assert.equal(pidAlive(restartRes.service.pid), true);

    const userRestart = await manager.handleRequest({
      action: 'restart',
      name: 'sibling-svc',
      byUser: true,
    });
    assert.equal(userRestart.ok, true);
    assert.notEqual(userRestart.service.pid, restartRes.service.pid);
    await waitUntil(() => !pidAlive(restartRes.service.pid), 'replaced sibling pid gone');
    assert.equal(pidAlive(userRestart.service.pid), true);
    allow = true;

    // 4. Unexpected non-zero exit fires `onUnexpectedExit` with sessionId.
    const crashSessionId = randomUUID();
    const crashRun = await manager.run({
      name: 'crasher',
      command: nodeInlineCommand('process.stderr.write("boom\\n"); process.exit(5);'),
      cwd: projectDir,
      session: { id: crashSessionId, title: '崩溃会话' },
    });
    assert.equal(crashRun.ok, true);
    await waitUntil(() => unexpected.length === 1, 'unexpected exit event');
    assert.equal(unexpected[0].name, 'crasher');
    assert.equal(unexpected[0].exitCode, 5);
    assert.equal(unexpected[0].sessionId, crashSessionId);

    // `rm` refuses while running and removes record + logs once stopped.
    assert.equal((await manager.rm('sibling-svc')).code, 'still_running');
    await manager.stop('sibling-svc');
    assert.equal((await manager.rm('sibling-svc')).ok, true);
    assert.equal((await manager.rm('probe')).ok, true);
    const deletedLogExists = await access(join(manager.logsDirectory, 'probe.log')).then(
      () => true,
      () => false,
    );
    assert.equal(deletedLogExists, false);

    // 5. Git Bash on Windows (when installed) runs cleanly with preserved cwd and UTF-8 output.
    if (process.platform === 'win32') {
      const bash = await findGitBash();
      if (bash) {
        const bashRun = await manager.run({
          name: 'git-bash-svc',
          shell: 'bash',
          command: 'pwd && echo "bash-ok"',
          cwd: projectDir,
        });
        assert.equal(bashRun.ok, true, bashRun.message);
        await waitUntil(
          () => manager.getOffer().find((s) => s.name === 'git-bash-svc')?.state === 'exited',
          'git-bash-svc exit',
        );
        const bashLog = await manager.log('git-bash-svc', 20);
        assert.match(bashLog.log, /bash-ok/);
      }
    }
  },
);

test(
  'POSIX orphan sweep terminates matching startToken process groups and never kills recycled PIDs',
  { timeout: 60_000 },
  async (t) => {
    const dir = realpathSync.native(await mkdtemp(join(tmpdir(), 'cc-bg-orphan-')));
    t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }), {
      timeout: 20_000,
    });
    const runningPath = join(dir, 'running.json');

    await writeFile(
      runningPath,
      JSON.stringify([
        { name: 'owned-orphan', pid: 22222, pgid: 22222, startToken: 'boot:1001' },
        { name: 'recycled-pid', pid: 33333, pgid: 33333, startToken: 'boot:1002' },
        { name: 'dead-pid', pid: 44444, pgid: 44444, startToken: 'boot:1003' },
      ]),
    );

    const signals = [];
    let orphanAlive = true;
    const reclaimed = await sweepPosixOrphans(runningPath, {
      graceMs: 120,
      readProcessStart: async (pid) => {
        if (pid === 22222) return 'boot:1001'; // Exact match: left over by our crashed client.
        if (pid === 33333) return 'boot:9999'; // Different start time: OS reused PID! Must NOT kill!
        return null; // Gone already.
      },
      killGroup: (pgid, sig) => {
        signals.push([pgid, sig]);
        if (pgid === 22222 && sig === 'SIGTERM') {
          orphanAlive = false;
          return true;
        }
        if (pgid === 22222 && sig === 0) return orphanAlive;
        return false;
      },
    });

    assert.deepEqual(reclaimed, ['owned-orphan']);
    assert.equal(
      signals.some(([pgid]) => pgid === 33333 || pgid === 44444),
      false,
      'Recycled or dead PIDs must never receive signals',
    );
    assert.deepEqual(signals[0], [22222, 'SIGTERM']);

    if (process.platform !== 'win32') {
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
        detached: true,
        stdio: 'ignore',
      });
      t.after(
        () => {
          try {
            process.kill(-child.pid, 'SIGKILL');
          } catch {}
        },
        { timeout: 20_000 },
      );
      const token = await readPosixProcessStart(child.pid);
      assert.ok(token);
      await writeFile(
        runningPath,
        JSON.stringify([
          { name: 'real-orphan', pid: child.pid, pgid: child.pid, startToken: token },
        ]),
      );
      const realReclaimed = await sweepPosixOrphans(runningPath, { graceMs: 300 });
      assert.deepEqual(realReclaimed, ['real-orphan']);
      await waitUntil(() => !pidAlive(child.pid), 'real POSIX orphan killed');
    }
  },
);

test(
  'Windows Job Object automatically terminates background services when the owning client crashes abruptly',
  { skip: process.platform !== 'win32', timeout: 30_000 },
  async (t) => {
    const root = realpathSync.native(await mkdtemp(join(tmpdir(), 'cc-bg-wincrash-')));
    const pidFile = join(root, 'service.pid');
    const mgrModuleUrl = new URL('../electron/bg-manager.mjs', import.meta.url).href;

    const childCmd = nodeInlineCommand(`
      const { writeFileSync } = require('node:fs');
      writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
      setInterval(() => {}, 1000);
    `);
    const ownerScript = `
      import(${JSON.stringify(mgrModuleUrl)}).then(async ({ BgServiceManager }) => {
        const mgr = new BgServiceManager({
          baseDir: ${JSON.stringify(root)},
          serviceUrl: 'wss://crash.test:8787/ws',
        });
        const res = await mgr.run({
          name: 'survivor-not',
          command: ${JSON.stringify(childCmd)},
          cwd: ${JSON.stringify(root)},
        });
        if (!res.ok) {
          console.error(res.message);
          process.exit(1);
        }
        setInterval(() => {}, 1000);
      });
    `;

    const owner = spawn(process.execPath, ['--input-type=module', '-e', ownerScript], {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    t.after(
      async () => {
        if (owner.exitCode === null && owner.pid) {
          await new Promise((res) =>
            execFile(
              'taskkill.exe',
              ['/PID', String(owner.pid), '/T', '/F'],
              { windowsHide: true },
              res,
            ),
          );
        }
        await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      },
      { timeout: 20_000 },
    );

    const servicePid = await waitUntil(async () => {
      try {
        const pid = Number((await readFile(pidFile, 'utf8')).trim());
        return pid > 0 && pidAlive(pid) ? pid : 0;
      } catch {
        return 0;
      }
    }, 'background service spawned by owner');

    // Kill ONLY the owner client process (without `/T`): bg-host watches OwnerProcessId and closes Job handles.
    await new Promise((res) =>
      execFile('taskkill.exe', ['/PID', String(owner.pid), '/F'], { windowsHide: true }, res),
    );
    await waitUntil(() => !pidAlive(servicePid), 'background service reclaimed after owner crash');
  },
);

test(
  'ccdt stayOnline stops running background services on exit and prints a summary line',
  { timeout: 60_000 },
  async () => {
    useLanguage('zh-CN');
    const lines = [];
    let stopResolve;
    const stop = new Promise((res) => {
      stopResolve = res;
    });
    let closedCount = 0;

    let closeConn;
    const closed = new Promise((res) => {
      closeConn = res;
    });
    const fakeService = {
      tunnel: true,
      ended: false,
      closed,
      channel: async () => {
        stopResolve();
      },
      close: async () => {
        fakeService.ended = true;
        closeConn();
      },
    };

    const code = await stayOnline({
      connect: async () => fakeService,
      say: (line) => lines.push(line),
      stop,
      closeServices: async () => {
        closedCount++;
        return 2;
      },
    });
    assert.equal(code, 0);
    assert.equal(closedCount, 1);
    assert.ok(lines.some((line) => line.includes('已结束 2 个后台服务')));
  },
);

test(
  'BgServiceManager bounds log JSON bytes on CJK + ANSI lines and evicts oldest exited records when bg.offer exceeds byte budget',
  { timeout: 60_000 },
  async (t) => {
    const root = realpathSync.native(await mkdtemp(join(tmpdir(), 'ccdt-bg-bytes-')));
    const workDir = join(root, '中'.repeat(60));
    await mkdir(workDir, { recursive: true });
    const manager = new BgServiceManager({
      baseDir: root,
      serviceUrl: 'wss://bytes.example.test/ws',
      graceMs: 300,
      skipLoginEnv: true,
      maxOfferBytes: 4 * 1024,
    });
    t.after(
      async () => {
        await manager.close(300);
        await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      },
      { timeout: 20_000 },
    );

    // 1. 1,000 long Chinese + ANSI escape lines produce >350 KB of JSON if unbounded; `log()` clips by JSON bytes.
    const ansiCmd = nodeInlineCommand(`
    const line = "\\x1b[31m【中文构建日志】🚀 正在执行大规模模块编译与静态类型检查输出测试\\x1b[0m\\n";
    process.stdout.write(line.repeat(1000));
  `);
    const runAnsi = await manager.run({
      name: 'ansi-cjk',
      command: ansiCmd,
      cwd: workDir,
      session: { id: randomUUID(), title: '中文会话标题'.repeat(15) },
    });
    assert.equal(runAnsi.ok, true);
    await waitUntil(
      () => manager.getOffer().find((s) => s.name === 'ansi-cjk')?.state === 'exited',
      'ansi-cjk exited',
      20_000,
    );

    const logRes = await manager.log('ansi-cjk', 1000);
    assert.equal(logRes.ok, true);
    assert.equal(logRes.truncated, true);
    assert.equal(logRes.log.isWellFormed(), true);
    assert.ok(jsonByteLength(logRes.log) <= MAX_BG_LOG_BYTES);
    const answerFrame = {
      type: 'bg.answer',
      requestId: randomUUID(),
      ok: true,
      log: logRes.log,
      truncated: logRes.truncated,
    };
    assert.equal(bgAnswerSchema.safeParse(answerFrame).success, true);
    assert.ok(Buffer.byteLength(JSON.stringify(answerFrame), 'utf8') < MAX_FRAME_BYTES);

    // 2. Keep one service running while adding heavy exited entries: `getOffer()` evicts oldest exited first,
    // never evicting the running entry, and keeps the serialized `bg.offer` within `maxOfferBytes` (12 KiB).
    const keepCmd = nodeInlineCommand('setInterval(() => {}, 1000);');
    const keepRun = await manager.run({
      name: 'keep-running',
      command: keepCmd,
      cwd: workDir,
      session: { id: randomUUID(), title: '常驻开发服务器' },
    });
    assert.equal(keepRun.ok, true);

    const padComment =
      process.platform === 'win32' ? `# ${'中'.repeat(700)}` : `# ${'中'.repeat(700)}`;
    const noopCmd = `${nodeInlineCommand('process.exit(0);')}\n${padComment}`;
    assert.ok(noopCmd.length <= MAX_BG_COMMAND_LENGTH);
    assert.ok(workDir.length <= MAX_BG_CWD_LENGTH);

    for (let i = 0; i < 4; i++) {
      const res = await manager.run({
        name: `heavy-${i}`,
        command: noopCmd,
        cwd: workDir,
        session: { id: randomUUID(), title: `批次任务-${'长'.repeat(90)}-${i}` },
      });
      assert.equal(res.ok, true);
      await waitUntil(
        () => manager.getOffer().find((s) => s.name === `heavy-${i}`)?.state === 'exited',
        `heavy-${i} exited`,
        20_000,
      );
      await delay(5);
    }

    const offerServices = manager.getOffer();
    const offerFrame = { type: 'bg.offer', services: offerServices };
    assert.ok(jsonByteLength(offerFrame) <= 4 * 1024);
    assert.ok(jsonByteLength(offerFrame) <= MAX_BG_OFFER_BYTES);
    assert.equal(bgOfferSchema.safeParse(offerFrame).success, true);
    assert.equal(
      offerServices.some((s) => s.name === 'keep-running' && s.state === 'running'),
      true,
    );
    // Oldest exited (`ansi-cjk`, `heavy-0`) were evicted to stay under 4 KiB, while newest `heavy-3` remains.
    assert.equal(
      offerServices.some((s) => s.name === 'ansi-cjk'),
      false,
    );
    assert.equal(
      offerServices.some((s) => s.name === 'heavy-0'),
      false,
    );
    assert.equal(
      offerServices.some((s) => s.name === 'heavy-3'),
      true,
    );
  },
);

test(
  'BgServiceManager keeps names unique and at most 16 running under concurrent starts, and frees a name whose start failed',
  { timeout: 60_000 },
  async (t) => {
    const root = realpathSync.native(await mkdtemp(join(tmpdir(), 'ccdt-bg-race-')));
    const manager = new BgServiceManager({
      baseDir: root,
      serviceUrl: 'wss://race.example.test/ws',
      graceMs: 300,
      skipLoginEnv: true,
    });
    t.after(
      async () => {
        await manager.close(300);
        await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      },
      { timeout: 20_000 },
    );

    const sleepCmd = nodeInlineCommand('setInterval(() => {}, 1000);');

    // 1. Failed run() (e.g. non-existent cwd) releases the reserved name and running slot immediately.
    const failedRace = await Promise.all([
      manager.run({ name: 'recover-me', command: sleepCmd, cwd: join(root, 'missing-1') }),
      manager.run({ name: 'recover-me', command: sleepCmd, cwd: join(root, 'missing-2') }),
    ]);
    assert.equal(
      failedRace.some((r) => !r.ok && r.code === 'invalid_cwd'),
      true,
    );
    assert.equal(
      failedRace.some((r) => !r.ok && r.code === 'already_running'),
      true,
    );
    assert.equal(manager.runningCount(), 0);

    // 2. A burst of starts: the first 16 names run, the 17th is over the limit, and a second start of a name
    // already being started is refused, whichever finishes first.
    const burstResults = await Promise.all(
      [...Array.from({ length: 17 }, (_, i) => `burst-${i}`), 'burst-0'].map((name) =>
        manager.run({ name, command: sleepCmd, cwd: root }),
      ),
    );
    assert.equal(burstResults.filter((r) => r.ok).length, 16);
    assert.equal(burstResults[16].code, 'limit_reached');
    assert.equal(burstResults[17].code, 'already_running');
    assert.equal(manager.runningCount(), 16);
  },
);

test(
  'BgServiceManager runs ~16K commands with CJK, quotes, $, and backticks via __CC_BG_CMD, truncates offer previews, and serves full command on log(command: true)',
  { timeout: 60_000 },
  async (t) => {
    const root = realpathSync.native(await mkdtemp(join(tmpdir(), 'ccdt-bg-16k-')));
    const manager = new BgServiceManager({
      baseDir: root,
      serviceUrl: 'wss://cmd16k.example.test/ws',
      graceMs: 300,
      skipLoginEnv: true,
    });
    t.after(
      async () => {
        await manager.close(300);
        await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      },
      { timeout: 20_000 },
    );

    if (process.platform === 'win32') {
      // 1. PowerShell ~16K command with CJK, single/double quotes, $, backticks, and emoji at preview boundary 255.
      const prefix = `$v = '变量OK'; $lit = '中文''单引号''$字面\`反引号'; `;
      const padCount = 16_000 - prefix.length - 180;
      const pwsh16k =
        `${prefix}$pad = '${'a'.repeat(Math.max(1, 255 - prefix.length - 8))}🚀${'汉'.repeat(padCount)}'; ` +
        `Write-Output ("PWSH16K|" + $pad.Length + "|" + $v + "|" + $lit + "|double=""quote""|env=" + ([string][Environment]::GetEnvironmentVariable('__CC_BG_CMD'))); exit 5`;
      assert.ok(pwsh16k.length > 15_800 && pwsh16k.length <= MAX_BG_COMMAND_LENGTH);

      const startedPwsh = await manager.run({
        name: 'pwsh-16k',
        command: pwsh16k,
        shell: 'pwsh',
        cwd: root,
      });
      assert.equal(startedPwsh.ok, true);
      assert.equal(startedPwsh.service.commandTruncated, true);
      assert.ok(startedPwsh.service.command.length <= MAX_BG_COMMAND_PREVIEW_LENGTH);
      assert.equal(startedPwsh.service.command.isWellFormed(), true);

      await waitUntil(
        () => manager.getOffer().find((s) => s.name === 'pwsh-16k')?.state === 'exited',
        'pwsh-16k exited',
      );
      assert.equal(manager.getOffer().find((s) => s.name === 'pwsh-16k')?.exitCode, 5);

      const pwshLog = await manager.log('pwsh-16k', 200, { command: true });
      assert.equal(pwshLog.ok, true);
      assert.equal(pwshLog.command, pwsh16k);
      assert.match(
        pwshLog.log,
        /PWSH16K\|\d+\|变量OK\|中文'单引号'\$字面`反引号\|double="quote"\|env=/,
      );
      assert.doesNotMatch(pwshLog.log, /env=.+/);

      // Restart uses the full ~16K command stored on the client.
      const restartedPwsh = await manager.restart('pwsh-16k', { byUser: true });
      assert.equal(restartedPwsh.ok, true);
      await waitUntil(
        () => manager.getOffer().find((s) => s.name === 'pwsh-16k')?.state === 'exited',
        'pwsh-16k restarted exited',
      );
      const restartedLog = await manager.log('pwsh-16k', 200, { command: true });
      assert.equal(restartedLog.command, pwsh16k);
      assert.match(restartedLog.log, /PWSH16K\|/);

      // A command whose last statement fails ends in failure, as under `pwsh -Command`: a program not found gives 1,
      // a program that fails last gives its own code.
      for (const [name, command] of [
        ['pwsh-missing', 'Write-Output start; nosuch-command-ccdt-test'],
        ['pwsh-native', 'Write-Output start; cmd /c exit 3'],
      ])
        assert.equal((await manager.run({ name, command, shell: 'pwsh', cwd: root })).ok, true);
      await waitUntil(
        () =>
          ['pwsh-missing', 'pwsh-native'].every(
            (name) => manager.getOffer().find((s) => s.name === name)?.state === 'exited',
          ),
        'pwsh failures exited',
      );
      assert.equal(manager.getOffer().find((s) => s.name === 'pwsh-missing')?.exitCode, 1);
      assert.equal(manager.getOffer().find((s) => s.name === 'pwsh-native')?.exitCode, 3);

      // 2. Git Bash ~16K command with CJK, single/double quotes, $, and backticks.
      const gitBash = await findGitBash();
      if (gitBash) {
        const bashPad = '汉'.repeat(15_700);
        const bash16k =
          `v="变量OK"; pad="${bashPad}"; bytes=$(printf '%s' "$pad" | wc -c | tr -d ' '); ` +
          `printf 'BASH16K|%s|%s|%s|%s|env=%s\\n' "$bytes" "$v" '中文$字面\`反引号\`' "双引号\\\`字面" "\${__CC_BG_CMD:-EMPTY}"`;
        assert.ok(bash16k.length > 15_800 && bash16k.length <= MAX_BG_COMMAND_LENGTH);

        const startedBash = await manager.run({
          name: 'bash-16k',
          command: bash16k,
          shell: 'bash',
          cwd: root,
        });
        assert.equal(startedBash.ok, true);
        assert.equal(startedBash.service.commandTruncated, true);
        await waitUntil(
          () => manager.getOffer().find((s) => s.name === 'bash-16k')?.state === 'exited',
          'bash-16k exited',
        );
        assert.equal(manager.getOffer().find((s) => s.name === 'bash-16k')?.exitCode, 0);

        const bashLog = await manager.log('bash-16k', 200, { command: true });
        assert.equal(bashLog.ok, true);
        assert.equal(bashLog.command, bash16k);
        assert.match(
          bashLog.log,
          /BASH16K\|47100\|变量OK\|中文\$字面`反引号`\|双引号`字面\|env=EMPTY/,
        );
      }
    }

    // 3. Heavy log + ~16K CJK command deducts command JSON bytes from log budget and stays under MAX_FRAME_BYTES.
    const heavy16k = `${nodeInlineCommand(
      'process.stdout.write(("\\x1b[33m【输出】" + "重负载日志内容".repeat(12) + "\\x1b[0m\\n").repeat(1000));',
    )}\n# ${'注'.repeat(15_500)}`;
    assert.ok(heavy16k.length <= MAX_BG_COMMAND_LENGTH);
    const heavyRun = await manager.run({ name: 'heavy-cmd-log', command: heavy16k, cwd: root });
    assert.equal(heavyRun.ok, true);
    await waitUntil(
      () => manager.getOffer().find((s) => s.name === 'heavy-cmd-log')?.state === 'exited',
      'heavy-cmd-log exited',
    );
    const withCmd = await manager.log('heavy-cmd-log', 1000, { command: true });
    assert.equal(withCmd.ok, true);
    assert.equal(withCmd.command, heavy16k);
    assert.equal(withCmd.truncated, true);
    assert.ok(jsonByteLength(withCmd.log) + jsonByteLength(withCmd.command) <= MAX_BG_LOG_BYTES);
    const frame = {
      type: 'bg.answer',
      requestId: randomUUID(),
      ok: true,
      log: withCmd.log,
      truncated: withCmd.truncated,
      command: withCmd.command,
    };
    assert.equal(bgAnswerSchema.safeParse(frame).success, true);
    assert.ok(Buffer.byteLength(JSON.stringify(frame), 'utf8') < MAX_FRAME_BYTES);
  },
);

test(
  'a service that ends while its start time is still being read is seen to end',
  { skip: process.platform === 'win32', timeout: 30_000 },
  async (t) => {
    const root = realpathSync.native(await mkdtemp(join(tmpdir(), 'cc-bg-quick-')));
    const manager = new BgServiceManager({
      baseDir: root,
      serviceUrl: 'wss://quick.example.test/ws',
      skipLoginEnv: true,
      // As slow as `ps` can be on macOS.
      readProcessStart: async (pid) => {
        await delay(800);
        return `slow:${pid}`;
      },
    });
    t.after(async () => {
      await manager.close(300);
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    });
    const started = await manager.run({ name: 'quick', command: 'exit 3', cwd: root });
    assert.equal(started.ok, true, started.message);
    await waitUntil(
      () => manager.getOffer().find((s) => s.name === 'quick')?.state === 'exited',
      'quick exit',
      5000,
    );
    assert.equal(manager.getOffer().find((s) => s.name === 'quick').exitCode, 3);
  },
);
