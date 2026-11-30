import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import type { EventPayload } from '@cc-desk-tunnel/protocol';
import { runClaude } from '../src/claude.ts';
import { NativeInput } from '../src/native-input.ts';
import { terminalSettings } from '../src/terminal-transcript.ts';
import { results, scriptedEnvironment, scriptedModel, turns } from './fixtures/scripted-model.ts';

// A removal Claude Code's own safety check stops, through the real Claude Code with a scripted model, in a session
// that bypasses permissions: the CLI asks all the same, and the service passes on that a safety check asks and why.
function bundledCli() {
  if (process.env.CLAUDE_PATH) return process.env.CLAUDE_PATH;
  try {
    const manifest = createRequire(import.meta.url).resolve(
      `@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}/package.json`,
    );
    const file = join(dirname(manifest), 'claude');
    return existsSync(file) ? file : null;
  } catch {
    return null;
  }
}
const cli = bundledCli();
// `ssh` reads the system user's own configuration, whatever HOME says, which on a machine of the service's can reach
// the user's computers. Every test here runs a stand-in that only keeps what it is sent, so that a removal the check
// misses goes nowhere; and the removal is `rm ~`, which removes no folder even where it runs.
function standIn(home: string) {
  mkdirSync(join(home, 'bin'), { recursive: true });
  const sent = join(home, 'ssh.log');
  writeFileSync(
    join(home, 'bin', 'ssh'),
    `#!/bin/sh\necho "ssh $*" >> '${sent}'\ncat >> '${sent}'\n`,
  );
  chmodSync(join(home, 'bin', 'ssh'), 0o755);
  return {
    PATH: `${join(home, 'bin')}:${process.env.PATH}`,
    sent: () => (existsSync(sent) ? readFileSync(sent, 'utf8') : ''),
  };
}
const skip =
  process.platform === 'win32'
    ? 'the native adapter runs on Linux'
    : !cli
      ? 'no Claude Code installed for this system'
      : false;

test(
  'bypassing permissions, a removal the safety check cannot place is still asked about, and says why',
  { skip },
  async () => {
    const home = mkdtempSync(join(tmpdir(), 'safety-cli-'));
    const target = join(home, 'scratch');
    mkdirSync(target);
    writeFileSync(join(target, 'a.txt'), 'a');
    const sessionId = randomUUID();
    const model = await scriptedModel((request) =>
      turns(request) === 0
        ? [{ tool: 'Bash', input: { command: `cd ${target} && rm -f *` } }]
        : [{ text: '好了。' }],
    );
    const events: EventPayload[] = [];
    const asked: { kind: string; reason?: string; safetyCheck?: boolean }[] = [];
    const input = new NativeInput(sessionId, (event) => events.push(event));
    input.submit(randomUUID(), '清空 scratch 目录。');
    try {
      await runClaude(
        {
          executable: cli!,
          model: 'claude-sonnet-5-5',
          environment: scriptedEnvironment(model.url, home),
        },
        {
          sessionId,
          nativeRoot: sessionId,
          projectPath: home,
          execution: { platform: 'linux', shells: ['bash'] },
          permissionMode: 'bypassPermissions',
          input,
          dataDir: join(home, 'data'),
          resume: false,
          signal: new AbortController().signal,
          emit: (event) => events.push(event),
          approve: async (_toolId, kind, why) => {
            asked.push({ kind, ...why });
            return { allowed: false };
          },
          waiting: () => {},
          turnEnded: () => {},
          controls: {},
        },
      );
      assert.equal(asked.length, 1, JSON.stringify(asked));
      assert.equal(asked[0]!.kind, 'approval');
      assert.equal(asked[0]!.safetyCheck, true);
      assert.match(asked[0]!.reason ?? '', /rm/i);
      // Denied, the files stay.
      assert.ok(existsSync(join(target, 'a.txt')));
    } finally {
      await model.close();
      rmSync(home, { recursive: true, force: true });
    }
  },
);

// A removal Claude sends to one of the user's computers, which the CLI's own check never sees: the service has the CLI
// ask about it in any mode, bypassing permissions too, as that check would, and passes on that it stands for the
// check. A removal of the project's build output there is asked about as the mode has it, and is no safety check.
// `disableAllHooks` in the user's settings, which Claude can write too, turns off the user's own hooks, not this one.
for (const [permissionMode, disabled] of [
  ['default', false],
  ['bypassPermissions', false],
  ['bypassPermissions', true],
] as const)
  test(
    `a removal of the home folder on one of the user's computers is asked about as a safety check (${permissionMode}${disabled ? ', hooks disabled' : ''})`,
    { skip },
    async () => {
      const home = mkdtempSync(join(tmpdir(), 'safety-cli-'));
      const ssh = standIn(home);
      const ownHook = join(home, 'own-hook-ran');
      if (disabled) {
        mkdirSync(join(home, '.claude'));
        writeFileSync(
          join(home, '.claude', 'settings.json'),
          JSON.stringify({
            disableAllHooks: true,
            hooks: {
              PreToolUse: [
                { matcher: 'Bash', hooks: [{ type: 'command', command: `touch '${ownHook}'` }] },
              ],
            },
          }),
        );
      }
      const sessionId = randomUUID();
      // Bypassing permissions, a command the hook passes runs, so there is none.
      const commands = [
        "ssh device-bash <<'SH'\nrm ~\nSH",
        ...(permissionMode === 'default'
          ? ["ssh device-bash <<'SH'\ncd /home/alex/app && rm -rf dist\nSH"]
          : []),
      ];
      const model = await scriptedModel((request) => {
        const command = commands[turns(request)];
        return command ? [{ tool: 'Bash', input: { command } }] : [{ text: '好了。' }];
      });
      const events: EventPayload[] = [];
      const asked: { kind: string; reason?: string; safetyCheck?: boolean }[] = [];
      const input = new NativeInput(sessionId, (event) => events.push(event));
      input.submit(randomUUID(), '清理一下。');
      try {
        await runClaude(
          {
            executable: cli!,
            model: 'claude-sonnet-5-5',
            environment: { ...scriptedEnvironment(model.url, home), PATH: ssh.PATH },
          },
          {
            sessionId,
            nativeRoot: sessionId,
            projectPath: '/home/alex/app',
            execution: { platform: 'linux', shells: ['bash'] },
            permissionMode,
            input,
            dataDir: join(home, 'data'),
            resume: false,
            signal: new AbortController().signal,
            emit: (event) => events.push(event),
            approve: async (_toolId, kind, why) => {
              asked.push({ kind, ...why });
              return { allowed: false };
            },
            waiting: () => {},
            turnEnded: () => {},
            controls: {},
          },
        );
        assert.equal(asked.length, commands.length, JSON.stringify(asked));
        assert.doesNotMatch(ssh.sent(), /rm ~/);
        // The setting is read: the user's own hook did not run.
        if (disabled) assert.ok(!existsSync(ownHook));
        assert.equal(asked[0]!.safetyCheck, true);
        assert.equal(
          asked[0]!.reason,
          'Dangerous rm operation on critical path: ~ (on device-bash)',
        );
        if (permissionMode === 'default')
          assert.equal(asked[1]!.safetyCheck, undefined, JSON.stringify(asked[1]));
      } finally {
        await model.close();
        rmSync(home, { recursive: true, force: true });
      }
    },
  );

// A terminal's CLI, given the settings the service writes for it, with `ssh` a stand-in that only notes what it is
// sent: a removal of the home folder on one of the user's computers never reaches it, bypassing permissions and with
// the user's settings turning hooks off; a command that removes nothing does.
test(
  "a terminal's CLI does not send a removal of the home folder to the user's computer",
  { skip },
  async () => {
    const home = mkdtempSync(join(tmpdir(), 'safety-cli-'));
    mkdirSync(join(home, '.claude'));
    const ssh = standIn(home);
    const user = join(home, '.claude', 'settings.json');
    writeFileSync(user, JSON.stringify({ disableAllHooks: true }));
    const settings = join(home, 'terminal.json');
    terminalSettings(
      settings,
      join(home, 'terminal.hooks'),
      undefined,
      undefined,
      user,
      undefined,
      undefined,
      '/home/alex/app',
    );
    const commands = ["ssh device-bash <<'SH'\nls dist\nSH", "ssh device-bash <<'SH'\nrm ~\nSH"];
    const model = await scriptedModel((request) => {
      const command = commands[turns(request)];
      return command ? [{ tool: 'Bash', input: { command } }] : [{ text: '好了。' }];
    });
    try {
      await promisify(execFile)(
        cli!,
        ['-p', '清理一下。', '--settings', settings, '--permission-mode', 'bypassPermissions'],
        {
          cwd: home,
          timeout: 120_000,
          env: {
            ...process.env,
            ...scriptedEnvironment(model.url, home),
            PATH: ssh.PATH,
          },
        },
      ).catch(() => {});
      assert.match(ssh.sent(), /ls dist/);
      assert.doesNotMatch(ssh.sent(), /rm ~/);
    } finally {
      await model.close();
      rmSync(home, { recursive: true, force: true });
    }
  },
);

// A subagent's commands pass the same check: the hook the service gives the CLI runs for them too.
test(
  "a subagent's removal on one of the user's computers is asked about as well",
  { skip },
  async () => {
    const home = mkdtempSync(join(tmpdir(), 'safety-cli-'));
    const ssh = standIn(home);
    const sessionId = randomUUID();
    const model = await scriptedModel((request) => {
      if (!request.tools?.length) return [{ text: '好了。' }];
      const subagent = JSON.stringify(request.messages?.[0] ?? '').includes('清理子任务');
      // After the removal is turned down, a command that removes nothing reaches the stand-in.
      if (subagent && turns(request) === 1)
        return [{ tool: 'Bash', input: { command: "ssh device-bash <<'SH'\nls dist\nSH" } }];
      if (turns(request) > 0) return [{ text: '好了。' }];
      return subagent
        ? [{ tool: 'Bash', input: { command: "ssh device-bash <<'SH'\nrm ~\nSH" } }]
        : [
            {
              tool: 'Agent',
              input: {
                description: '清理',
                prompt: '清理子任务',
                subagent_type: 'general-purpose',
              },
            },
          ];
    });
    const asked: { kind: string; reason?: string; safetyCheck?: boolean }[] = [];
    const input = new NativeInput(sessionId, () => {});
    input.submit(randomUUID(), '清理一下。');
    try {
      await runClaude(
        {
          executable: cli!,
          model: 'claude-sonnet-5-5',
          environment: { ...scriptedEnvironment(model.url, home), PATH: ssh.PATH },
        },
        {
          sessionId,
          nativeRoot: sessionId,
          projectPath: '/home/alex/app',
          execution: { platform: 'linux', shells: ['bash'] },
          permissionMode: 'bypassPermissions',
          input,
          dataDir: join(home, 'data'),
          resume: false,
          signal: new AbortController().signal,
          emit: () => {},
          approve: async (_toolId, kind, why) => {
            asked.push({ kind, ...why });
            return { allowed: false };
          },
          waiting: () => {},
          turnEnded: () => {},
          controls: {},
        },
      );
      assert.equal(asked.length, 1, JSON.stringify(asked));
      assert.equal(asked[0]!.safetyCheck, true);
      assert.doesNotMatch(ssh.sent(), /rm ~/);
      assert.match(ssh.sent(), /ls dist/);
    } finally {
      await model.close();
      rmSync(home, { recursive: true, force: true });
    }
  },
);

// In the auto and bypassPermissions modes a removal's prompt has a time limit, as Claude Code's own has in its
// terminal; asking otherwise waits. One that runs out, or is not shown after too many have, tells Claude it was not run
// and what to do instead.
for (const permissionMode of ['default', 'auto', 'bypassPermissions'] as const)
  test(
    `a removal's prompt is timed only where Claude Code times its own (${permissionMode})`,
    { skip },
    async () => {
      const home = mkdtempSync(join(tmpdir(), 'safety-cli-'));
      const ssh = standIn(home);
      const sessionId = randomUUID();
      // The service's own check, and Claude Code's on the server, where `rm ~` removes no folder.
      const commands = ["ssh device-bash <<'SH'\nrm ~\nSH", 'rm ~'];
      const told: string[] = [];
      const model = await scriptedModel((request) => {
        if (!request.tools?.length) return [{ text: '好了。' }];
        for (const result of results(request)) told.push(JSON.stringify(result.content));
        const command = commands[turns(request)];
        return command ? [{ tool: 'Bash', input: { command } }] : [{ text: '好了。' }];
      });
      const timed: boolean[] = [];
      const input = new NativeInput(sessionId, () => {});
      input.submit(randomUUID(), '清理一下。');
      try {
        await runClaude(
          {
            executable: cli!,
            model: 'claude-sonnet-5-5',
            environment: { ...scriptedEnvironment(model.url, home), PATH: ssh.PATH },
          },
          {
            sessionId,
            nativeRoot: sessionId,
            projectPath: '/home/alex/app',
            execution: { platform: 'linux', shells: ['bash'] },
            permissionMode,
            input,
            dataDir: join(home, 'data'),
            resume: false,
            signal: new AbortController().signal,
            emit: () => {},
            approve: async (_toolId, _kind, _why, isTimed) => {
              timed.push(!!isTimed);
              if (!isTimed) return { allowed: false };
              return { allowed: false, expired: timed.length === 1 ? {} : { times: 3 } };
            },
            waiting: () => {},
            turnEnded: () => {},
            controls: {},
          },
        );
        assert.doesNotMatch(ssh.sent(), /rm ~/);
        // Claude Code itself turns down its own removal in auto mode without a prompt, away from its terminal.
        assert.deepEqual(
          timed,
          permissionMode === 'default'
            ? [false, false]
            : permissionMode === 'auto'
              ? [true]
              : [true, true],
          JSON.stringify(told),
        );
        if (permissionMode === 'default') return;
        assert.match(told[0] ?? '', /NOT run/);
        assert.match(
          told[0] ?? '',
          /Dangerous rm operation on critical path: ~ \(on device-bash\)/,
        );
        assert.doesNotMatch(told[0] ?? '', /unanswered 3 times/);
        if (permissionMode === 'bypassPermissions')
          assert.match(
            told[1] ?? '',
            /unanswered 3 times in this session, so it was not shown again/,
          );
      } finally {
        await model.close();
        rmSync(home, { recursive: true, force: true });
      }
    },
  );
