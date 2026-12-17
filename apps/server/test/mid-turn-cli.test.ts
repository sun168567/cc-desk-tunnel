import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { EventPayload } from '@cc-desk-tunnel/protocol';
import { runClaude } from '../src/claude.ts';
import { NativeInput } from '../src/native-input.ts';
import {
  conversing,
  scriptedEnvironment,
  scriptedModel,
  turns,
} from './fixtures/scripted-model.ts';
import type { ModelRequest } from './fixtures/scripted-model.ts';

// A message sent while a foreground tool runs, through the real Claude Code with a scripted model: as in the CLI's own
// prompt, it waits for the tool and goes with Claude's next request of the same turn, and until then it can be taken
// back.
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
// What the user said in a request, the CLI's wrapping of a message sent meanwhile included.
const said = (request: ModelRequest) =>
  JSON.stringify((request.messages ?? []).filter((message) => message.role === 'user'));

async function turn(whileWorking: (input: NativeInput) => Promise<void>) {
  const home = mkdtempSync(join(tmpdir(), 'mid-turn-cli-'));
  const sessionId = randomUUID();
  const model = await scriptedModel((request) =>
    turns(request) === 0
      ? [{ tool: 'Bash', input: { command: 'sleep 4', description: 'wait' } }]
      : [{ text: '好了。' }],
  );
  const events: EventPayload[] = [];
  const input = new NativeInput(sessionId, (event) => events.push(event));
  let working: Promise<void> | undefined;
  input.submit(randomUUID(), '慢慢做。');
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
        permissionMode: 'bypassPermissions',
        input,
        dataDir: join(home, 'data'),
        resume: false,
        signal: new AbortController().signal,
        emit: (event) => {
          events.push(event);
          if (event.type === 'tool.requested' && !working)
            working = new Promise((resolve) => setTimeout(resolve, 1000)).then(() =>
              whileWorking(input),
            );
        },
        approve: async () => ({ allowed: true }),
        waiting: () => {},
        turnEnded: () => {},
        controls: {},
      },
    );
    await working;
    return { events, requests: model.requests.filter(conversing) };
  } finally {
    await model.close();
    rmSync(home, { recursive: true, force: true });
  }
}

test(
  'a message sent while a tool runs goes with the next request of the turn, and is received then',
  { skip },
  async () => {
    const joined = randomUUID();
    const { events, requests } = await turn(async (input) =>
      input.submit(joined, '顺便看看日志。'),
    );
    assert.equal(requests.length, 2);
    assert.ok(!said(requests[0]!).includes('顺便看看日志'));
    assert.ok(said(requests[1]!).includes('顺便看看日志'));
    const received = events.findIndex(
      (event) =>
        event.type === 'message.delivery' &&
        event.messageId === joined &&
        event.status === 'received',
    );
    const reply = events.findIndex((event) => event.type === 'text.delta');
    assert.ok(received >= 0 && received < reply, JSON.stringify(events.map((event) => event.type)));
  },
);

test(
  'a message sent while a tool runs can be taken back before Claude has it',
  { skip },
  async () => {
    const withdrawn = randomUUID();
    let taken: boolean | undefined;
    const { events, requests } = await turn(async (input) => {
      input.submit(withdrawn, '算了，别做了。');
      await new Promise((resolve) => setTimeout(resolve, 500));
      taken = await input.withdraw(withdrawn);
    });
    assert.equal(taken, true);
    assert.ok(requests.every((request) => !said(request).includes('别做了')));
    assert.deepEqual(
      events.flatMap((event) =>
        event.type === 'message.delivery' && event.messageId === withdrawn ? [event.status] : [],
      ),
      ['submitted', 'queued', 'withdrawn'],
    );
  },
);
