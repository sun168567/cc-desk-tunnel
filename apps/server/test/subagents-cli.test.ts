import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, realpathSync, mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import type { EventPayload } from '@cc-desk-tunnel/protocol';
import { scriptedEnvironment, scriptedModel } from './fixtures/scripted-model.ts';

function executable() {
  if (process.env.CLAUDE_PATH) return process.env.CLAUDE_PATH;
  try {
    const file = join(
      dirname(
        createRequire(import.meta.url).resolve(
          `@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}/package.json`,
        ),
      ),
      process.platform === 'win32' ? 'claude.exe' : 'claude',
    );
    if (existsSync(file)) return file;
  } catch {}
}
const cli = executable();

// A real parallel delegation and a fresh read of what the CLI saved, using only a local
// scripted model. Both agents finish after their launch results, in either order.
test(
  'CLI subagents stay isolated and remain readable after the parent process exits',
  { skip: !cli, timeout: 45000 },
  async () => {
    // Windows runners can expose TEMP as RUNNER~1. The CLI keys history by the
    // spelling passed to it, but SDK reads resolve the long path. Use one spelling.
    const home = mkdtempSync(join(realpathSync.native(tmpdir()), 'ccdt-agents-'));
    const cwd = join(home, 'test');
    mkdirSync(cwd);
    writeFileSync(join(cwd, 'note.txt'), 'child-read-marker');
    const model = await scriptedModel((req) => {
      const content = JSON.stringify(req.messages);
      const top = content.includes('parent-only');
      if (top && req.messages?.length === 1)
        return ['A', 'B'].map((key) => ({
          tool: 'Agent',
          input: {
            description: 'Inspect ' + key,
            prompt: 'child-task-' + key + ' read note.txt',
            subagent_type: 'general-purpose',
            run_in_background: true,
          },
        }));
      if (!top && content.includes('child-task-') && req.messages?.length === 1)
        return [
          { text: 'child-step' },
          { tool: 'Read', input: { file_path: join(cwd, 'note.txt') } },
        ];
      return [
        {
          text: top
            ? 'parent-answer'
            : content.includes('child-task-B')
              ? 'child-answer-B'
              : 'child-answer-A',
        },
      ];
    });
    const env = {
      ...Object.fromEntries(
        Object.entries(process.env).filter(([k]) =>
          /^(Path|SystemRoot|ComSpec|WINDIR|PATHEXT|ProgramFiles|ProgramFiles\(x86\)|NUMBER_OF_PROCESSORS|PROCESSOR_ARCHITECTURE)$/i.test(
            k,
          ),
        ),
      ),
      ...scriptedEnvironment(model.url, home),
      TEMP: home,
      TMP: home,
      APPDATA: home,
      LOCALAPPDATA: home,
      CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
    };
    const old = process.env;
    process.env = { ...env };
    try {
      const { query } = await import('@anthropic-ai/claude-agent-sdk');
      const { SessionStore } = await import('../src/store.ts');
      const { ClaudeStream } = await import('../src/claude-stream.ts');
      const { Subagents, AgentTasks } = await import('../src/subagents.ts');
      const store = new SessionStore(join(home, 'data'));
      try {
        const sessionId = store.create(randomUUID(), 'test', cwd, {
          id: randomUUID(),
          name: 'test',
        }).id;
        const tasks = new AgentTasks();
        const agents = new Subagents(store, () => {});
        const events: EventPayload[] = [];
        const stream = new ClaudeStream((event) => events.push(event));
        const control = new AbortController();
        const stop = setTimeout(() => control.abort(), 35000);
        let finish!: () => void;
        const end = new Promise<void>((resolve) => {
          finish = resolve;
        });
        async function* prompt() {
          yield {
            type: 'user' as const,
            session_id: sessionId,
            parent_tool_use_id: null,
            message: { role: 'user' as const, content: 'parent-only' },
          };
          await end;
        }
        const q = query({
          prompt: prompt(),
          options: {
            sessionId,
            cwd,
            env,
            abortController: control,
            pathToClaudeCodeExecutable: cli,
            settingSources: [],
            settingsDelivery: 'argv',
            persistSession: true,
            includePartialMessages: true,
            tools: ['Read', 'Agent'],
            allowedTools: ['Read', 'Agent'],
            strictMcpConfig: true,
            model: 'claude-sonnet-4-6',
            maxTurns: 6,
          },
        });
        const launched = new Set<string>();
        try {
          for await (const message of q) {
            tasks.observe(message, (change) => agents.change(sessionId, change));
            stream.accept(message);
            if (message.type === 'user' && !message.parent_tool_use_id) {
              const result = message.tool_use_result as
                { agentId?: string; status?: string } | undefined;
              if (result?.agentId && result.status === 'async_launched') {
                assert.equal(store.subagent(sessionId, result.agentId)?.status, 'running');
                launched.add(result.agentId);
              }
            }
            if (
              message.type === 'result' &&
              launched.size === 2 &&
              store.subagents(sessionId).every((a) => a.status === 'completed')
            )
              break;
          }
        } finally {
          clearTimeout(stop);
          finish();
          q.close();
        }
        assert.equal(launched.size, 2);
        assert.equal(
          events.filter((e) => e.type === 'tool.requested' && e.name === 'Agent').length,
          2,
        );
        assert.ok(!events.some((e) => e.type === 'tool.requested' && e.name === 'Read'));
        assert.ok(!events.some((e) => e.type === 'text.delta' && e.text.includes('child-')));
        const list = await agents.read(
          { type: 'subagent.list', sessionId, requestId: randomUUID() },
          cwd,
        );
        assert.equal(list.type, 'subagent.list');
        assert.equal(list.agents.length, 2);
        for (const agent of list.agents) {
          assert.equal(agent.status, 'completed');
          const page = await agents.read(
            {
              type: 'subagent.history',
              sessionId,
              requestId: randomUUID(),
              agentId: agent.agentId,
            },
            cwd,
          );
          assert.equal(page.type, 'subagent.page');
          const key = agent.description!.slice(-1);
          const data = JSON.stringify(page.events);
          for (const part of [
            'child-task-' + key,
            'child-step',
            'child-read-marker',
            'child-answer-' + key,
          ])
            assert.ok(data.includes(part), part);
          assert.ok(!data.includes('parent-only'));
        }
      } finally {
        store.close();
      }
    } finally {
      process.env = old;
      await model.close();
      rmSync(home, { recursive: true, force: true, maxRetries: 5 });
    }
  },
);
