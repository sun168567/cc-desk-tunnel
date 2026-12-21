import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { MAX_FRAME_BYTES, serverMessageSchema } from '@cc-desk-tunnel/protocol';
import type { EventPayload } from '@cc-desk-tunnel/protocol';
import type { SDKMessage, SessionMessage } from '@anthropic-ai/claude-agent-sdk';
import { childActivity } from '../src/terminal-transcript.ts';
import { ClaudeStream } from '../src/claude-stream.ts';
import { agentPage, AgentTasks, Subagents, terminalAgent } from '../src/subagents.ts';
import { SessionStore } from '../src/store.ts';

const message = (
  session_id: string,
  type: SessionMessage['type'],
  content: unknown,
): SessionMessage => ({
  session_id,
  type,
  message: { id: randomUUID(), content },
  uuid: randomUUID(),
  parent_agent_id: null,
  parent_tool_use_id: 'call',
});

test('child content and partial blocks never advance the parent stream, but an approval can settle', () => {
  const events: EventPayload[] = [];
  const stream = new ClaudeStream((event) => events.push(event));
  const accept = (data: object) => stream.accept({ ...data, parent_tool_use_id: 'call' });
  accept({ type: 'stream_event', event: { type: 'message_start' } });
  accept({
    type: 'stream_event',
    event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'hidden' } },
  });
  accept({
    type: 'assistant',
    message: {
      content: [
        { type: 'tool_use', id: 'hidden', name: 'Read', input: {} },
        { type: 'text', text: 'hidden' },
      ],
    },
  });
  accept({
    type: 'user',
    message: { content: [{ type: 'tool_result', tool_use_id: 'hidden', content: 'hidden' }] },
  });
  assert.equal(events.length, 0);
  assert.equal(stream.requests, 0);
  const tool = stream.tool('Bash', { command: 'whoami' }, 'approval');
  tool.denied = true;
  accept({
    type: 'user',
    message: {
      content: [
        { type: 'tool_result', tool_use_id: 'approval', content: 'denied', is_error: true },
      ],
    },
  });
  assert.equal(tool.finished, true);
  assert.ok(events[1].type === 'tool.result' && !events[1].output);
  assert.deepEqual(
    events.map((e) => e.type),
    ['tool.requested', 'tool.result'],
  );
  assert.ok(events[1].type === 'tool.result' && events[1].status === 'denied');
});

test('parallel SDK tasks and terminal hooks are joined by ID, not by description', () => {
  const tasks = new AgentTasks();
  const seen: unknown[] = [];
  const send = (data: object) =>
    tasks.observe(
      {
        type: 'system',
        task_type: 'local_agent',
        task_id: 'one',
        description: 'same',
        subtype: 'task_started',
        ...data,
      } as SDKMessage,
      (c) => seen.push([c.agentId, c.status]),
    );
  send({ run_id: '1' });
  send({ task_id: 'two' });
  send({ task_id: 'bash', task_type: 'local_bash' });
  send({ task_id: 'nested', parent_task_id: 'one' });
  send({ task_id: 'nested', subtype: 'task_notification', status: 'completed' });
  send({ task_id: 'internal', ambient: true });
  send({ task_id: 'internal', subtype: 'task_notification', status: 'completed' });
  send({ run_id: '2' });
  send({ run_id: '1', subtype: 'task_notification', status: 'failed' });
  send({ task_id: 'two', subtype: 'task_notification', status: 'stopped' });
  assert.deepEqual(seen, [
    ['one', 'running'],
    ['two', 'running'],
    ['one', 'running'],
    ['two', 'stopped'],
  ]);
  const launch = terminalAgent({
    hook_event_name: 'PostToolUse',
    tool_name: 'Agent',
    tool_use_id: 'tu',
    tool_response: { agentId: 'one', status: 'async_launched' },
  });
  assert.equal(launch?.toolUseId, 'tu');
  assert.equal(launch?.status, undefined);
  assert.equal(
    terminalAgent({ hook_event_name: 'SubagentStart', agent_id: 'two' })?.status,
    'running',
  );
  assert.equal(
    terminalAgent({ hook_event_name: 'SubagentStop', agent_id: 'one' })?.status,
    'completed',
  );
});

test('index survives reopen without mutating parent history, requires native membership, and cascades on delete', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ccdt-agent-'));
  let store = new SessionStore(dir);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const session = store.create(randomUUID(), 'parent', 'test', {
    id: randomUUID(),
    name: 'device',
  });
  const sessionId = session.id;
  const sdk = {
    listSubagents: async () => ['historical'],
    getSubagentMessages: async (id: string, agentId: string, options?: { dir?: string }) => {
      assert.equal(options?.dir, dir);
      assert.equal(id, sessionId);
      assert.equal(agentId, 'historical');
      return [
        message(id, 'user', 'assignment'),
        message(id, 'assistant', [{ type: 'text', text: 'report' }]),
      ];
    },
    getSessionMessages: async () => [
      {
        ...message(sessionId, 'assistant', [
          { type: 'tool_use', name: 'Agent', id: 'call', input: { description: 'Past task' } },
        ]),
        parent_tool_use_id: null,
      },
    ],
  };
  const agents = new Subagents(store, () => {}, sdk);
  const request = { sessionId, requestId: randomUUID() };
  const history = { type: 'subagent.history' as const, ...request };
  await assert.rejects(agents.read({ ...history, agentId: 'foreign' }, dir));
  agents.change(sessionId, { agentId: 'live', status: 'running' });
  const waiting = await agents.read({ ...history, agentId: 'live' }, dir);
  assert.equal(waiting.type, 'subagent.page');
  assert.equal(waiting.preparing, true);
  const list = await agents.read({ type: 'subagent.list', ...request }, dir);
  assert.equal(list.type, 'subagent.list');
  assert.equal(list.agents[1].description, 'Past task');
  const page = await agents.read({ ...history, agentId: 'historical' }, dir);
  assert.equal(page.type, 'subagent.page');
  assert.ok(serverMessageSchema.safeParse(page).success);
  assert.equal(page.events[0].payload.type, 'message.user');
  store.close();
  store = new SessionStore(dir);
  assert.equal(store.subagent(sessionId, 'live')?.status, 'unknown');
  assert.equal(store.get(sessionId).session.subagentCount, 2);
  const reopened = new Subagents(store, () => {}, sdk);
  reopened.change(sessionId, terminalAgent({ hook_event_name: 'SubagentStop', agent_id: 'live' })!);
  reopened.change(
    sessionId,
    terminalAgent({
      hook_event_name: 'PostToolUse',
      tool_name: 'Agent',
      tool_use_id: 'tu',
      tool_response: { agentId: 'live', status: 'async_launched' },
    })!,
  );
  assert.equal(store.subagent(sessionId, 'live')?.status, 'completed');
  assert.equal(store.subagent(sessionId, 'live')?.toolUseId, 'tu');
  assert.equal(store.get(sessionId).session.updatedAt, session.updatedAt);
  assert.deepEqual(store.get(sessionId).events, []);
  store.delete(sessionId);
  assert.deepEqual(store.subagents(sessionId), []);
});

test('UTF-8 and escaped text fit every page and all cursors make progress', () => {
  const id = randomUUID();
  const messages = Array.from({ length: 250 }, (_, i) =>
    message(id, 'user', i === 10 ? '\u0001'.repeat(MAX_FRAME_BYTES) : '年'.repeat(300)),
  );
  let before: number | undefined,
    shortened = false;
  const seen = new Set<number>();
  for (;;) {
    const page = agentPage(id, messages, 'completed', new Date().toISOString(), before);
    const frame = {
      ...page,
      type: 'subagent.page',
      requestId: randomUUID(),
      sessionId: id,
      agentId: 'a',
    };
    assert.ok(serverMessageSchema.safeParse(frame).success);
    assert.ok(Buffer.byteLength(JSON.stringify(frame)) <= MAX_FRAME_BYTES);
    shortened ||= !!page.truncated;
    for (const item of page.events) {
      assert.ok(!seen.has(item.sequence));
      seen.add(item.sequence);
    }
    if (!page.hasEarlier) break;
    assert.ok(page.firstSequence < (before ?? Infinity));
    before = page.firstSequence;
  }
  assert.equal(shortened, true);
  assert.equal(seen.size, 251);
});

test('an unrelated child tool never wakes its parent or clears another permission request', () => {
  const waiting = new Set<string>();
  const seen = (agent_id: string, hook_event_name: string) =>
    childActivity({ agent_id, hook_event_name }, waiting);
  assert.equal(seen('a', 'PostToolUse'), undefined);
  assert.equal(seen('a', 'PermissionRequest'), 'waiting');
  assert.equal(seen('b', 'PostToolUse'), undefined);
  assert.equal(seen('b', 'PermissionRequest'), 'waiting');
  assert.equal(seen('a', 'PostToolUse'), 'waiting');
  assert.equal(seen('b', 'PostToolUseFailure'), 'working');
  assert.equal(seen('b', 'SubagentStop'), undefined);
  assert.equal(seen('b', 'PostToolUse'), undefined);
});
test('a stale cursor never silently skips a gap', () => {
  assert.throws(() => agentPage(randomUUID(), [], 'unknown', new Date().toISOString(), 20), {
    code: 'invalid_cursor',
  });
});

test('CLI internal, unreadable and nested records cannot be opened by guessing an ID; recovered calls publish once', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'ccdt-agent-index-'));
  const store = new SessionStore(root);
  t.after(() => {
    store.close();
    rmSync(root, { recursive: true, force: true });
  });
  const sessionId = store.create(randomUUID(), 'test', root, { id: randomUUID(), name: 'dev' }).id;
  const publications: unknown[] = [];
  const agents = new Subagents(store, (_id, agent) => publications.push(agent), {
    listSubagents: async () => ['nested', 'internal', 'broken', 'a', 'b'],
    getSubagentMessages: async (id, agent) => {
      if (agent === 'broken') throw new Error();
      return [
        {
          ...message(id, 'user', 'task'),
          parent_tool_use_id: agent === 'nested' ? 'a' : agent,
          parent_agent_id: agent === 'nested' ? 'agent' : null,
        },
      ];
    },
    getSessionMessages: async () => [
      {
        ...message(
          sessionId,
          'assistant',
          ['a', 'b'].map((id) => ({ type: 'tool_use', name: 'Agent', id })),
        ),
        parent_tool_use_id: null,
      },
    ],
  });
  const req = { sessionId, requestId: randomUUID() };
  const result = await agents.read({ ...req, type: 'subagent.list' }, root);
  assert.equal(result.type, 'subagent.list');
  assert.deepEqual(
    result.agents.map((a) => a.agentId),
    ['a', 'b'],
  );
  assert.deepEqual(publications, [undefined]);
  for (const agentId of ['nested', 'internal', 'broken'])
    await assert.rejects(agents.read({ ...req, type: 'subagent.history', agentId }, root), {
      code: 'subagent_unavailable',
    });
});
