import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { EventPayload } from '@cc-desk-tunnel/protocol';
import { nativeDirectory, runClaude } from '../src/claude.ts';
import type { ClaudeRun } from '../src/claude.ts';
import { NativeInput } from '../src/native-input.ts';
import { scriptedEnvironment, scriptedModel } from './fixtures/scripted-model.ts';
import type { ModelRequest, Reply } from './fixtures/scripted-model.ts';
import { until } from './fixtures/wait.ts';

// A message sent while Claude waits on a command, through the real Claude Code run by the service's adapter, with a
// scripted model in place of Claude: as in the CLI, it takes effect at Claude's next step, can be taken back until
// then, and goes on as a turn of its own when the user stops the one under way. A run that is ended does nothing
// more, the message included. `CLAUDE_PATH` names another CLI.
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
const skip =
  process.platform === 'win32'
    ? 'the native adapter runs on Linux'
    : !cli
      ? 'no Claude Code installed for this system'
      : false;

const JOINED = '改做别的：先看日志';
const strings = (value: unknown): string[] =>
  typeof value === 'string'
    ? [value]
    : Array.isArray(value)
      ? value.flatMap(strings)
      : value && typeof value === 'object'
        ? Object.values(value).flatMap(strings)
        : [];
const said = (request: ModelRequest) => strings(request.messages).join('\n');

type Act = {
  input: NativeInput;
  controls: ClaudeRun['controls'];
  joined: string;
  // Ends the whole run, as the service does when its computer leaves.
  end: () => void;
};
// A run of the real CLI in `directory`; `act` is called at the first event `when` holds for.
async function start(
  reply: (request: ModelRequest, directory: string) => Reply | Promise<Reply>,
  when: (event: EventPayload) => boolean,
  act: (run: Act, event: EventPayload) => Promise<void>,
) {
  const home = mkdtempSync(join(tmpdir(), 'mid-turn-cli-'));
  const sessionId = randomUUID();
  const directory = nativeDirectory(join(home, 'data'), sessionId);
  const model = await scriptedModel((request) => reply(request, directory));
  const controller = new AbortController();
  const events: EventPayload[] = [];
  const input = new NativeInput(sessionId, (event) => events.push(event));
  const controls: ClaudeRun['controls'] = {};
  const joined = randomUUID();
  input.submit(randomUUID(), '跑一遍测试');
  let acted: Promise<void> | undefined;
  try {
    const status = await runClaude(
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
        signal: controller.signal,
        emit: (event) => {
          events.push(event);
          if (acted || !when(event)) return;
          acted = act({ input, controls, joined, end: () => controller.abort() }, event);
          void acted.catch(() => controller.abort());
        },
        approve: async () => ({ allowed: true }),
        waiting: () => {},
        turnEnded: () => {},
        controls,
      },
    );
    await acted;
    const delivery = events.flatMap((event) =>
      event.type === 'message.delivery' && event.messageId === joined ? [event.status] : [],
    );
    return {
      status,
      events,
      delivery,
      requests: model.requests,
      written: Object.fromEntries(
        readdirSync(directory, { withFileTypes: true })
          .filter((file) => file.isFile())
          .map(({ name }) => [name, statSync(join(directory, name)).mtimeMs]),
      ),
    };
  } finally {
    await model.close();
    rmSync(home, { recursive: true, force: true });
  }
}
// Claude runs a command that takes a while; told anything more, it answers that.
async function run(act: (run: Act & { toolId: string }) => Promise<void>) {
  let finishedAtFirstRead: boolean | undefined;
  const result = await start(
    (request, directory) => {
      const text = said(request);
      if (text.includes(JOINED)) {
        finishedAtFirstRead ??= existsSync(join(directory, 'command-finished'));
        return [{ text: '收到，改做别的。' }];
      }
      if (text.includes('tool_result') || /\(No output\)|interrupted/i.test(text))
        return [{ text: '测试跑完了。' }];
      return [
        {
          tool: 'Bash',
          input: {
            command: `node -e "setTimeout(() => require('fs').writeFileSync('command-finished', ''), 8000)"`,
            description: '运行测试',
          },
        },
      ];
    },
    // Once the command is under way.
    (event) => event.type === 'tool.task',
    (started, event) => act({ ...started, toolId: event.type === 'tool.task' ? event.toolId : '' }),
  );
  return { ...result, finishedAtFirstRead, finished: 'command-finished' in result.written };
}
const received = (requests: ModelRequest[]) => requests.filter((r) => said(r).includes(JOINED));

test(
  'a message sent while a command runs takes effect at Claude next step, after the command',
  { skip },
  async () => {
    const result = await run(async ({ input, joined }) => {
      input.submit(joined, JOINED);
    });
    assert.equal(result.status, 'completed');
    assert.deepEqual(result.delivery, ['submitted', 'queued', 'received']);
    // One request of the same turn, the one after the command, carried it.
    const carried = received(result.requests);
    assert.equal(carried.length, 1);
    assert.match(said(carried[0]), /while you were working/);
    assert.equal(result.finishedAtFirstRead, true);
    assert.ok(!result.events.some((event) => event.type === 'run.error'));
  },
);

test(
  'apply now reaches the model before the command finishes and leaves it running',
  { skip },
  async () => {
    let backgrounded = false;
    const result = await run(async ({ input, joined, controls, toolId }) => {
      input.submit(joined, JOINED);
      backgrounded = await controls.backgroundTask!(toolId);
    });
    assert.equal(backgrounded, true);
    assert.equal(result.status, 'completed');
    assert.deepEqual(result.delivery, ['submitted', 'queued', 'received']);
    assert.equal(result.finishedAtFirstRead, false);
    assert.equal(result.finished, true);
  },
);

test('a message taken back before Claude has it never reaches Claude', { skip }, async () => {
  let withdrawn: boolean | undefined;
  const result = await run(async ({ input, joined }) => {
    input.submit(joined, JOINED);
    await new Promise((resolve) => setTimeout(resolve, 1000));
    withdrawn = await input.withdraw(joined);
  });
  assert.equal(withdrawn, true);
  assert.equal(result.status, 'completed');
  assert.deepEqual(result.delivery, ['submitted', 'queued', 'withdrawn']);
  assert.equal(received(result.requests).length, 0);
});

test(
  'a stop goes on with what was sent meanwhile, as a turn of its own, without a failure',
  { skip },
  async () => {
    const result = await run(async ({ input, controls, joined }) => {
      input.submit(joined, JOINED);
      await new Promise((resolve) => setTimeout(resolve, 1000));
      await controls.interrupt!();
    });
    assert.equal(result.status, 'completed');
    assert.deepEqual(result.delivery, ['submitted', 'queued', 'received']);
    assert.equal(received(result.requests).length, 1);
    assert.ok(result.events.some((event) => event.type === 'turn.stopped'));
    assert.ok(!result.events.some((event) => event.type === 'run.error'));
  },
);

test('a stop with nothing sent meanwhile ends the run stopped', { skip }, async () => {
  const result = await run(async ({ controls }) => {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    await controls.interrupt!();
  });
  assert.equal(result.status, 'cancelled');
  assert.ok(!result.events.some((event) => event.type === 'run.error'));
});

// The model is overloaded and the CLI waits to try again, with a message it holds. Once the run is ended the model
// answers again, having Claude write a file for whichever of the two it is asked about.
async function retried(act: (run: Act) => Promise<void>) {
  let refused = false;
  let ended = false;
  return start(
    (request, directory) => {
      refused = true;
      if (!ended) return { status: 529 };
      if (strings(request.messages?.at(-1)).some((text) => text.includes('File created')))
        return [{ text: '写好了。' }];
      const name = said(request).includes(JOINED) ? 'message-ran' : 'turn-ran';
      return [{ tool: 'Write', input: { file_path: join(directory, name), content: '' } }];
    },
    (event) => event.type === 'native.session',
    async (run) => {
      await until(() => refused, 'the first request');
      run.input.submit(run.joined, JOINED);
      await new Promise((resolve) => setTimeout(resolve, 200));
      ended = true;
      await act(run);
    },
  );
}

test(
  'a run that is ended while Claude Code waits to try again does nothing more, nor with what was sent',
  { skip },
  async () => {
    const result = await retried(async ({ end }) => end());
    assert.equal(result.status, 'cancelled');
    assert.deepEqual(result.written, {});
    assert.deepEqual(result.delivery, ['submitted', 'queued', 'not_sent']);
  },
);

test(
  'a run that is ended right after the user stopped its turn does not go on',
  { skip },
  async () => {
    const result = await retried(async ({ controls, end }) => {
      void controls.interrupt!().catch(() => {});
      end();
    });
    assert.equal(result.status, 'cancelled');
    assert.deepEqual(result.written, {});
    assert.deepEqual(result.delivery, ['submitted', 'queued', 'not_sent']);
  },
);

test('a background agent stops with the run it belongs to', { skip }, async () => {
  let endedAt = 0;
  let steps = 0;
  const result = await start(
    async (request, directory) => {
      const text = said(request);
      if (text.includes('逐步处理') && !text.includes('跑一遍测试')) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        const file_path = join(directory, `step-${++steps}`);
        return [{ tool: 'Write', input: { file_path, content: '' } }];
      }
      if (steps || JSON.stringify(request.messages).includes('tool_result'))
        return [{ text: '等它做完。' }];
      return [
        {
          tool: 'Agent',
          input: {
            description: '处理',
            prompt: '逐步处理',
            subagent_type: 'general-purpose',
            run_in_background: true,
          },
        },
      ];
    },
    (event) => event.type === 'native.progress' && (event.toolUses ?? 0) > 1,
    async ({ end }) => {
      endedAt = Date.now();
      end();
    },
  );
  assert.equal(result.status, 'cancelled');
  assert.ok(steps > 1);
  // What it was writing as the run ended may still have come through.
  const late = Object.values(result.written).filter((at) => at > endedAt + 500);
  assert.deepEqual(late, []);
});
