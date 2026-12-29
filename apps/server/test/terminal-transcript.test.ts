import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SessionMessage } from '@anthropic-ai/claude-agent-sdk';
import type { EventPayload } from '@cc-desk-tunnel/protocol';
import { phrase } from '@cc-desk-tunnel/i18n';
import {
  activitySteps,
  endsTurn,
  focusIn,
  RecordReader,
  statusLineContext,
  leavesTasks,
  terminalActivity,
  terminalEvents,
  TerminalFollow,
  unpasted,
  terminalHooks,
  terminalPermissionMode,
  terminalSettings,
  TerminalTranscript,
  watchPath,
} from '../src/terminal-transcript.ts';
import { until } from './fixtures/wait.ts';
import { zhOf } from './fixtures/zh.ts';

const session = '11111111-2222-4333-8444-555555555555';
const entry = (uuid: string, type: SessionMessage['type'], message: unknown, extra = {}) =>
  ({
    type,
    uuid,
    session_id: session,
    message,
    parent_tool_use_id: null,
    parent_agent_id: null,
    ...extra,
  }) as SessionMessage;
const answer = (uuid: string, id: string, content: unknown[]) =>
  entry(uuid, 'assistant', { id, role: 'assistant', model: 'claude-opus-5-5', content });

// Shapes as `getSessionMessages` of SDK 0.3.286 returns them for CLI 2.1.293, including after a /compact.
test('what was pasted into a prompt shows as it was, without the marks the CLI puts around it for the model', () => {
  assert.equal(
    unpasted(
      '看看这段：\n<pasted_content id="fe80">\n第一行\n</pasted_content> 第二行\n</pasted_content id="fe80">\n怎么样',
    ),
    '看看这段：\n第一行\n</pasted_content> 第二行\n怎么样',
  );
  assert.equal(unpasted('<pasted_content>a</pasted_content>'), 'a');
  // As a message the window sent comes when nothing was typed before it.
  assert.equal(
    unpasted('\n\n<pasted_content id="4865">\n第一行\n第二行\n</pasted_content id="4865">'),
    '第一行\n第二行',
  );
});

test('a terminal turn comes back as the events of a chat run, without what was there before', () => {
  const events: EventPayload[] = [];
  terminalEvents(
    [
      entry('old-1', 'user', { role: 'user', content: '图形界面里问的' }),
      answer('old-2', 'msg_0', [{ type: 'text', text: '已经显示过' }]),
      entry(
        'new-1',
        'user',
        { role: 'user', content: '终端里问的' },
        { origin: { kind: 'human' } },
      ),
      answer('new-2', 'msg_1', [{ type: 'text', text: '先看看' }]),
      answer('new-3', 'msg_1', [
        { type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'ls' } },
      ]),
      entry('new-4', 'user', {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'a.txt' }],
      }),
      answer('new-5', 'msg_2', [{ type: 'text', text: '有一个文件' }]),
      entry('new-6', 'system', undefined),
      // What the CLI writes after a turn the user interrupted.
      entry('new-7', 'assistant', {
        id: 'msg_3',
        role: 'assistant',
        model: '<synthetic>',
        content: [{ type: 'text', text: 'No response requested.' }],
      }),
    ],
    new Set(['old-1', 'old-2']),
    (event) => events.push(event),
  );
  assert.deepEqual(
    events.map((event) => event.type),
    ['message.user', 'text.delta', 'tool.requested', 'tool.result', 'text.delta'],
  );
  const [prompt, first, tool, result, second] = events as never[] as Record<string, unknown>[];
  assert.equal(prompt.text, '终端里问的');
  assert.equal(first.text, '先看看');
  assert.equal(tool.name, 'Bash');
  assert.equal(result.status, 'completed');
  assert.equal(result.output, 'a.txt');
  assert.equal(second.text, '有一个文件');
  assert.notEqual(first.messageId, second.messageId);
});

test('each event keeps the time the CLI recorded it at', () => {
  const times: (string | undefined)[] = [];
  terminalEvents(
    [
      entry(
        'q',
        'user',
        { role: 'user', content: '问' },
        { timestamp: '2026-11-01T02:00:00.000Z' },
      ),
      answer('a', 'msg_1', [{ type: 'text', text: '答' }]),
    ],
    new Set(),
    (_, at) => times.push(at),
  );
  assert.deepEqual(times, ['2026-11-01T02:00:00.000Z', undefined]);
});

test('a compaction is one mark: the summary, notes, kept messages and the command said again are not shown', () => {
  const events: EventPayload[] = [];
  terminalEvents(
    [
      entry('boundary', 'system', undefined),
      entry(
        'summary',
        'user',
        { role: 'user', content: 'This session is being continued from a previous conversation…' },
        { isCompactSummary: true, is_meta: true },
      ),
      answer('kept', 'msg_4', [{ type: 'text', text: '压缩前保留的' }]),
      entry(
        'caveat',
        'user',
        { role: 'user', content: '<local-command-caveat>…' },
        { is_meta: true },
      ),
      entry('command', 'user', {
        role: 'user',
        content:
          '<command-name>/compact</command-name>\n<command-message>compact</command-message>\n<command-args> 保留要点 </command-args>',
      }),
      entry('printed', 'user', {
        role: 'user',
        content: '<local-command-stdout>\u001b[2mCompacted\u001b[22m</local-command-stdout>',
      }),
      entry('task', 'user', { role: 'user', content: '任务结束' }, { origin: { kind: 'task' } }),
      entry('after', 'user', {
        role: 'user',
        content: [
          { type: 'text', text: '<system-reminder>给模型的</system-reminder>' },
          { type: 'text', text: '压缩之后' },
        ],
      }),
    ],
    new Set(['kept']),
    (event) => events.push(event),
  );
  assert.deepEqual(events, [
    { type: 'native.compact', trigger: 'unknown', previousTokens: null },
    {
      type: 'message.user',
      messageId: (events[1] as { messageId: string }).messageId,
      text: '压缩之后',
      scenario: 'chat',
    },
  ]);
});

// Lines as CLI 2.1.293 writes them to its record of a session, with what does not matter here left out.
const line = (fields: object) =>
  `${JSON.stringify({ sessionId: session, isSidechain: false, timestamp: '2026-11-06T03:00:00.000Z', ...fields })}\n`;
const said = (uuid: string, content: unknown, fields = {}) =>
  line({ type: 'user', uuid, message: { role: 'user', content }, ...fields });
const replied = (uuid: string, id: string, content: unknown[], ttl?: '5m' | '1h', fields = {}) =>
  line({
    type: 'assistant',
    uuid,
    ...fields,
    message: {
      id,
      role: 'assistant',
      model: 'claude-opus-5-5',
      content,
      usage: {
        input_tokens: 4,
        cache_read_input_tokens: 9000,
        cache_creation_input_tokens: ttl ? 300 : 0,
        cache_creation: {
          ephemeral_1h_input_tokens: ttl === '1h' ? 300 : 0,
          ephemeral_5m_input_tokens: ttl === '5m' ? 300 : 0,
        },
      },
    },
  });

test('the record is read as the CLI writes it, and a turn shows part by part as one chat run would', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'cc-desk-tunnel-terminal-record-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, `${session}.jsonl`);
  writeFileSync(path, said('before', '终端打开前的'));
  const events: EventPayload[] = [];
  const transcript = new TerminalTranscript((event) => events.push(event));
  // What the record held as the terminal opened, and from where it was when the terminal's first hook named it.
  const known = new Set(['before']);
  const reader = new RecordReader(path, statSync(path).size);
  const read = () => {
    const messages = reader.read();
    transcript.accept(messages, known);
    for (const message of messages) known.add(message.uuid);
    return events
      .splice(0)
      .map((event) =>
        event.type === 'message.user' || event.type === 'text.delta'
          ? `${event.type} ${event.text}`
          : event.type === 'native.notice'
            ? `${event.type} ${zhOf(event.text)}`
            : event.type === 'native.compact'
              ? `${event.type} ${event.trigger} ${event.previousTokens}`
              : event.type,
      );
  };
  const none = new RecordReader(join(directory, 'none.jsonl'));
  assert.deepEqual(none.read(), []);
  assert.equal(none.offset, 0);
  // A title the record gains (the CLI's own, a /rename) is told of once, for the session's title to be read anew.
  const titled = join(directory, 'titled.jsonl');
  writeFileSync(
    titled,
    line({ type: 'custom-title', customTitle: '终端里起的名字', sessionId: 's' }),
  );
  const names = new RecordReader(titled);
  assert.equal(names.named(), false);
  names.read();
  assert.equal(names.named(), true);
  assert.equal(names.named(), false);

  // A question and the first parts of the answer, with a line the CLI is still writing.
  const rest = replied('a3', 'msg_2', [{ type: 'text', text: '有一个文件' }], '5m');
  appendFileSync(
    path,
    line({ type: 'mode', mode: 'normal' }) +
      said('q1', '看看目录', { origin: { kind: 'human' }, promptId: 'p1' }) +
      replied('a1', 'msg_1', [{ type: 'text', text: '先看看' }], '1h') +
      replied('a2', 'msg_1', [
        { type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'ls' } },
      ]) +
      line({ type: 'attachment', uuid: 'x1', attachment: {} }) +
      said('r1', [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'a.txt' }]) +
      rest.slice(0, 30),
  );
  assert.deepEqual(read(), [
    'message.user 看看目录',
    'text.delta 先看看',
    'tool.requested',
    'tool.result',
  ]);
  assert.equal(transcript.cacheTtl(), '1h');
  assert.equal(transcript.cacheTtl(), undefined);

  // The rest of that line and the answer, which the CLI writes a moment after the turn is over; a subagent's lines and
  // a task's report are not the conversation's.
  appendFileSync(
    path,
    rest.slice(30) +
      line({ type: 'assistant', uuid: 's1', isSidechain: true, message: { content: [] } }) +
      said('t1', '任务结束', { origin: { kind: 'task-notification' } }),
  );
  assert.deepEqual(read(), ['text.delta 有一个文件']);
  assert.equal(transcript.cacheTtl(), '5m');

  // A local command is one line of what it did; /exit says nothing.
  appendFileSync(
    path,
    said('c1', '<local-command-caveat>Caveat…</local-command-caveat>', { isMeta: true }) +
      said(
        'c2',
        '<command-name>/model</command-name>\n<command-message>model</command-message>\n<command-args></command-args>',
      ) +
      said(
        'c3',
        '<local-command-stdout>Set model to \u001b[1m`Opus 5.5`\u001b[22m</local-command-stdout>',
      ) +
      said('c4', '<command-name>/exit</command-name>\n<command-args></command-args>') +
      said('c5', '<local-command-stdout>Bye!</local-command-stdout>'),
  );
  assert.deepEqual(read(), ['native.notice 在终端里执行了 /model：Set model to Opus 5.5']);

  // As CLI 2.1.321 records a local command that draws a chart, and one it does not know, which the model never sees.
  const note = (uuid: string, subtype: string, content: string) =>
    line({ type: 'system', subtype, uuid, content, isMeta: false });
  appendFileSync(
    path,
    note(
      'n1',
      'local_command',
      '<command-name>/context</command-name>\n  <command-args></command-args>',
    ) +
      note(
        'n2',
        'local_command',
        '<local-command-stdout>\u001b[1mContext Usage\u001b[22m\n⛀ ⛀ ⛶</local-command-stdout>',
      ) +
      said('n3', '## Context Usage', { isMeta: true }) +
      note('n4', 'informational', 'Unknown command: /foo-bar') +
      note('n5', 'informational', 'Args from unknown skill: hello'),
  );
  assert.deepEqual(read(), [
    'native.notice 在终端里执行了 /context',
    'native.notice Unknown command: /foo-bar',
    'native.notice Args from unknown skill: hello',
  ]);

  // /compact: what the user typed, and one mark with what the boundary says of it. The CLI writes the command and what
  // it printed again after the summary.
  appendFileSync(
    path,
    said('k1', '/compact') +
      line({
        type: 'system',
        subtype: 'compact_boundary',
        uuid: 'b1',
        parentUuid: null,
        compactMetadata: { trigger: 'manual', preTokens: 447294 },
      }) +
      said('k2', 'This session is being continued…', {
        parentUuid: 'b1',
        isCompactSummary: true,
        isVisibleInTranscriptOnly: true,
      }) +
      said('k3', '<local-command-caveat>Caveat…</local-command-caveat>', { isMeta: true }) +
      said(
        'k4',
        '<command-name>/compact</command-name>\n<command-message>compact</command-message>\n<command-args></command-args>',
      ) +
      said(
        'k5',
        '<local-command-stdout>Compacted (ctrl+o to see full summary)</local-command-stdout>',
      ),
  );
  assert.deepEqual(read(), ['message.user /compact', 'native.compact manual 447294']);

  // CLI 2.1.321 records the /compact the user typed only after the summary; the question still comes first, with what
  // was asked of the summary. The summary and the command may be read apart.
  appendFileSync(
    path,
    line({
      type: 'system',
      subtype: 'compact_boundary',
      uuid: 'b2',
      parentUuid: null,
      compactMetadata: { trigger: 'manual', preTokens: 120000 },
    }) +
      said('m2', 'This session is being continued…', {
        parentUuid: 'b2',
        isCompactSummary: true,
        isVisibleInTranscriptOnly: true,
      }) +
      said('m3', '<local-command-caveat>Caveat…</local-command-caveat>', { isMeta: true }),
  );
  assert.deepEqual(read(), []);
  appendFileSync(
    path,
    said(
      'm4',
      '<command-name>/compact</command-name>\n<command-message>compact</command-message>\n<command-args> 保留要点 </command-args>',
    ) +
      said(
        'm5',
        '<local-command-stdout>Compacted (ctrl+o to see full summary)</local-command-stdout>',
      ),
  );
  assert.deepEqual(read(), ['message.user /compact 保留要点', 'native.compact manual 120000']);
  // One the CLI makes by itself while idle has no question.
  appendFileSync(
    path,
    line({
      type: 'system',
      subtype: 'compact_boundary',
      uuid: 'b3',
      parentUuid: null,
      compactMetadata: { trigger: 'auto', preTokens: 250000 },
    }) +
      said('i2', 'This session is being continued…', {
        parentUuid: 'b3',
        isCompactSummary: true,
        isVisibleInTranscriptOnly: true,
      }),
  );
  assert.deepEqual(read(), ['native.compact auto 250000']);
  // Within a turn it keeps the last messages, and the boundary names the summary, whose parent is another entry.
  appendFileSync(
    path,
    line({
      type: 'system',
      subtype: 'compact_boundary',
      uuid: 'b4',
      logicalParentUuid: 'i2',
      compactMetadata: {
        trigger: 'auto',
        preTokens: 990035,
        preservedSegment: { headUuid: 'h1', anchorUuid: 'i3', tailUuid: 't1' },
      },
    }) +
      said('i3', 'This session is being continued…', {
        parentUuid: 'other',
        isCompactSummary: true,
      }),
  );
  assert.deepEqual(read(), ['native.compact auto 990035']);

  // A command of the CLI's that asks the model is a question as any other.
  appendFileSync(
    path,
    said('v1', '<command-name>/review</command-name>\n<command-args>42</command-args>') +
      said('v2', '审查这个 PR…', { isMeta: true }),
  );
  assert.deepEqual(read(), ['message.user /review 42']);
  // Read whole again as the turn ends, nothing shows twice.
  transcript.accept(new RecordReader(path).read(), known);
  transcript.settle();
  assert.deepEqual(events, []);
  // Written anew, the record is read from its end, and what was read no longer holds.
  writeFileSync(path, said('n1', '新的'));
  assert.deepEqual(read(), []);
  assert.equal(reader.offset, statSync(path).size);
  assert.equal(reader.diverged, true);
});

// A prompt typed while the CLI works is handed to the model within the turn and kept in the record as an attachment.
// It shows where it was handed over, as the turn goes; read whole as the turn ends, by the SDK as the service does,
// the record shows it no more, nor at the end.
test('a prompt typed while a terminal turn runs shows where the CLI handed it over', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'cc-desk-tunnel-terminal-queued-'));
  const config = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = join(root, 'config');
  t.after(() => {
    if (config === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = config;
    rmSync(root, { recursive: true, force: true });
  });
  // The SDK looks for the session in every project when it is given none: the test need not name the project's
  // directory as the SDK spells it, which differs where the temporary directory has another real path (macOS) or
  // a short name (Windows).
  const directory = join(root, 'config', 'projects', 'project');
  mkdirSync(directory, { recursive: true });
  const path = join(directory, `${session}.jsonl`);
  writeFileSync(
    path,
    said('q1', '看看目录', { parentUuid: null, origin: { kind: 'human' } }) +
      replied(
        'a1',
        'msg_1',
        [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'ls' } }],
        undefined,
        { parentUuid: 'q1' },
      ),
  );
  const events: EventPayload[] = [];
  const transcript = new TerminalTranscript((event) => events.push(event));
  const known = new Set<string>();
  const reader = new RecordReader(path);
  const read = () => {
    const messages = reader.read();
    transcript.accept(messages, known);
    for (const message of messages) known.add(message.uuid);
    return events
      .splice(0)
      .map((event) =>
        event.type === 'message.user' || event.type === 'text.delta'
          ? `${event.type} ${event.text}`
          : event.type,
      );
  };
  assert.deepEqual(read(), ['message.user 看看目录', 'tool.requested']);
  // Typed while the command ran; handed over with its result, beside a task's report.
  appendFileSync(
    path,
    said('r1', [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'a.txt' }], {
      parentUuid: 'a1',
    }) +
      line({ type: 'queue-operation', operation: 'enqueue', content: '顺便看下 b' }) +
      line({ type: 'queue-operation', operation: 'remove' }) +
      line({
        type: 'attachment',
        uuid: 'h1',
        parentUuid: 'r1',
        attachment: {
          type: 'queued_command',
          prompt: '顺便看下 b',
          source_uuid: 'typed-1',
          commandMode: 'prompt',
          origin: { kind: 'human' },
          humanTurn: true,
        },
      }) +
      line({
        type: 'attachment',
        uuid: 'h2',
        parentUuid: 'h1',
        attachment: {
          type: 'queued_command',
          prompt: '<task-notification>完成</task-notification>',
          source_uuid: 'task-1',
          commandMode: 'task-notification',
          origin: { kind: 'task-notification' },
        },
      }),
  );
  assert.deepEqual(read(), ['tool.result', 'message.user 顺便看下 b']);
  appendFileSync(
    path,
    replied('a2', 'msg_2', [{ type: 'text', text: '好的，b 也看了' }], undefined, {
      parentUuid: 'h2',
    }),
  );
  assert.deepEqual(read(), ['text.delta 好的，b 也看了']);
  const { getSessionMessages } = await import('@anthropic-ai/claude-agent-sdk');
  const whole = await getSessionMessages(session, { includeSystemMessages: true });
  assert.ok(whole.some((message) => message.uuid === 'typed-1'));
  transcript.accept(whole, known);
  transcript.settle();
  assert.deepEqual(events, []);
});

test('the context comes from what the CLI shows in its status line', () => {
  const context = statusLineContext({
    model: { id: 'claude-opus-5-5', display_name: 'Opus 5.5' },
    context_window: {
      context_window_size: 1_000_000,
      current_usage: {
        input_tokens: 2,
        output_tokens: 8,
        cache_creation_input_tokens: 1286,
        cache_read_input_tokens: 140066,
      },
    },
  });
  assert.equal(context?.model, 'claude-opus-5-5');
  assert.equal(context?.usedTokens, 141354);
  assert.equal(context?.windowTokens, 1_000_000);
  // In whole percents, as the SDK gives them.
  assert.equal(context?.percentage, 14);
  assert.deepEqual(context?.categories, []);
  // The status line names the model's window even where the CLI settings compact by a smaller one, which /context and
  // the SDK count by; a larger one leaves the model's.
  const status = {
    model: { id: 'claude-opus-5-5' },
    context_window: {
      context_window_size: 1_000_000,
      current_usage: {
        input_tokens: 2,
        cache_creation_input_tokens: 232,
        cache_read_input_tokens: 167041,
      },
    },
  };
  assert.deepEqual(
    (({ windowTokens, percentage }) => ({ windowTokens, percentage }))(
      statusLineContext(status, 500_000)!,
    ),
    { windowTokens: 500_000, percentage: 33 },
  );
  assert.equal(statusLineContext(status, 2_000_000)?.windowTokens, 1_000_000);
  assert.equal(statusLineContext(status, null)?.windowTokens, 1_000_000);
  assert.equal(statusLineContext({ context_window: { current_usage: null } }), null);
  assert.equal(statusLineContext(null), null);
});

test('the terminal settings add the hooks to the provider settings, readable only by the service', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'cc-desk-tunnel-terminal-settings-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const provider = join(directory, 'provider.json');
  writeFileSync(
    provider,
    JSON.stringify({
      env: { ANTHROPIC_BASE_URL: 'https://example.test' },
      hooks: { SessionStart: [{ hooks: [] }] },
    }),
  );
  const settings = join(directory, 'terminal.json');
  const hooks = join(directory, "it's.hooks");
  terminalSettings(settings, hooks, provider);
  const written = JSON.parse(readFileSync(settings, 'utf8'));
  assert.equal(written.env.ANTHROPIC_BASE_URL, 'https://example.test');
  assert.equal(written.hooks.SessionStart.length, 2);
  const command = `{ cat; echo; } >> '${hooks.replaceAll("'", "'\\''")}'`;
  assert.equal(written.hooks.SessionStart[1].hooks[0].command, command);
  for (const name of ['UserPromptSubmit', 'PermissionRequest', 'PostToolUse', 'Stop'])
    assert.equal(written.hooks[name][0].hooks[0].command, command);
  if (process.platform !== 'win32') assert.equal(statSync(settings).mode & 0o777, 0o600);
  assert.equal(written.statusLine, undefined);
  assert.equal(written.idleCompaction, undefined);
  // The CLI compacts an idle conversation by the service's setting, beside the provider's environment.
  terminalSettings(settings, hooks, provider, undefined, undefined, {
    enabled: false,
    afterMinutes: 50,
    minTokens: 150_000,
  });
  const idle = JSON.parse(readFileSync(settings, 'utf8'));
  assert.equal(idle.idleCompaction, false);
  assert.deepEqual(idle.env, {
    ANTHROPIC_BASE_URL: 'https://example.test',
    CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS: '150000',
  });
});

test('the terminal settings let the CLI read the help, beside the provider’s own permission rules', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'cc-desk-tunnel-terminal-help-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const provider = join(directory, 'provider.json');
  writeFileSync(provider, JSON.stringify({ permissions: { allow: ['Bash(git status)'] } }));
  const settings = join(directory, 'terminal.json');
  const hooks = join(directory, 'terminal.hooks');
  const write = (help?: string) => {
    terminalSettings(
      settings,
      hooks,
      provider,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      help,
    );
    return JSON.parse(readFileSync(settings, 'utf8'));
  };
  assert.deepEqual(write('/app/apps/server/help').permissions, {
    allow: ['Bash(git status)', 'Read(//app/apps/server/help/**)'],
  });
  assert.deepEqual(write().permissions, { allow: ['Bash(git status)'] });
  writeFileSync(provider, '{}');
  assert.equal(write().permissions, undefined);
});

test("the terminal status line keeps what the CLI hands it, and still shows the user's own", (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'cc-desk-tunnel-terminal-status-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const settings = join(directory, 'terminal.json');
  const status = join(directory, "it's.status");
  const user = join(directory, 'user.json');
  const input = JSON.stringify({
    rate_limits: { five_hour: { used_percentage: 12, resets_at: 1 } },
  });
  const run = (command: string) =>
    execFileSync('sh', ['-c', command], { input, encoding: 'utf8', cwd: directory });
  // Nothing of the user's: the line shows nothing, and the input is kept.
  terminalSettings(settings, join(directory, 'terminal.hooks'), undefined, status, user);
  const plain = JSON.parse(readFileSync(settings, 'utf8')).statusLine;
  assert.equal(plain.type, 'command');
  if (process.platform !== 'win32') {
    assert.equal(run(plain.command), '');
    assert.equal(readFileSync(status, 'utf8'), `${input}\n`);
  }
  // The user's own status line, with its padding, gets the same input and prints what it did.
  writeFileSync(
    user,
    JSON.stringify({ statusLine: { type: 'command', command: 'wc -c # count', padding: 2 } }),
  );
  terminalSettings(settings, join(directory, 'terminal.hooks'), undefined, status, user);
  const own = JSON.parse(readFileSync(settings, 'utf8')).statusLine;
  assert.equal(own.padding, 2);
  if (process.platform !== 'win32') {
    rmSync(status);
    assert.equal(run(own.command).trim(), String(input.length));
    assert.equal(readFileSync(status, 'utf8'), `${input}\n`);
  }
});

test('the hooks file is read as it grows, and says what the CLI is doing', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'cc-desk-tunnel-terminal-hooks-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const hooks = join(directory, 'terminal.hooks');
  assert.deepEqual(terminalHooks(hooks), { hooks: [], offset: 0 });
  const line = (hook: object) => `${JSON.stringify({ session_id: session, ...hook })}\n`;
  writeFileSync(
    hooks,
    line({ hook_event_name: 'SessionStart', source: 'resume' }) +
      '\nnot json\n' +
      line({ hook_event_name: 'UserPromptSubmit', prompt: '你好' }) +
      '{"hook_event_name":"Sto',
  );
  const first = terminalHooks(hooks);
  assert.deepEqual(
    first.hooks.map((hook) => [hook.hook_event_name, terminalActivity(hook)]),
    [
      ['SessionStart', 'idle'],
      ['UserPromptSubmit', 'working'],
    ],
  );
  // The line being written is read once it is whole.
  appendFileSync(
    hooks,
    `p"}\n${line({ hook_event_name: 'Notification', notification_type: 'permission_prompt' })}`,
  );
  const second = terminalHooks(hooks, first.offset);
  assert.deepEqual(
    second.hooks.map((hook) => terminalActivity(hook)),
    ['idle', 'waiting'],
  );
  assert.deepEqual(terminalHooks(hooks, second.offset).hooks, []);
  assert.equal(
    terminalActivity({ hook_event_name: 'Notification', notification_type: 'idle_prompt' }),
    'idle',
  );
  assert.equal(terminalActivity({ hook_event_name: 'PostToolUse' }), 'working');
  // The CLI runs this one as well when it compacts the context in the middle of a turn, and goes on.
  assert.equal(terminalActivity({ hook_event_name: 'SessionStart', source: 'compact' }), undefined);
  const task = { id: 'b1', type: 'shell', status: 'running', description: 'build' };
  assert.equal(leavesTasks({ hook_event_name: 'Stop', background_tasks: [task] }), true);
  assert.equal(leavesTasks({ hook_event_name: 'Stop', background_tasks: [] }), false);
  assert.equal(leavesTasks({ hook_event_name: 'Stop' }), false);
  assert.equal(terminalActivity({ hook_event_name: 'PermissionRequest' }), 'waiting');
  assert.equal(
    terminalPermissionMode({ permission_mode: 'bypassPermissions' }),
    'bypassPermissions',
  );
  assert.equal(terminalPermissionMode({ permission_mode: 'manual' }), 'default');
  assert.equal(terminalPermissionMode({ permission_mode: 'auto' }), 'auto');
  assert.equal(terminalPermissionMode({ permission_mode: 'plan' }), 'plan');
  assert.equal(terminalPermissionMode({ permission_mode: 'unknown' }), undefined);
  assert.equal(terminalPermissionMode({}), undefined);
});

// A removal on one of the user's computers that the CLI's own check would ask about there: the terminal's CLI runs the
// service's hook before each Bash or Monitor command, which has it ask about such a removal and leaves the rest.
test("a terminal's settings have the CLI ask about a removal on one of the user's computers", () => {
  const directory = mkdtempSync(join(tmpdir(), 'terminal-removal-'));
  try {
    const provider = join(directory, 'provider.json');
    writeFileSync(
      provider,
      JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Edit', hooks: [] }] } }),
    );
    const settings = join(directory, 'terminal.json');
    terminalSettings(
      settings,
      join(directory, 'terminal.hooks'),
      provider,
      undefined,
      undefined,
      undefined,
      undefined,
      "/home/alex/it's",
    );
    const written = JSON.parse(readFileSync(settings, 'utf8'));
    // The user's settings, which Claude can write too, cannot turn it off.
    assert.equal(written.disableAllHooks, false);
    const hooks = written.hooks.PreToolUse;
    assert.equal(hooks.length, 2);
    assert.equal(hooks[0].matcher, 'Edit');
    assert.equal(hooks[1].matcher, 'Bash|Monitor');
    const command: string = hooks[1].hooks[0].command;
    if (process.platform === 'win32') return;
    const answer = (script: string) =>
      execFileSync('sh', ['-c', command], {
        input: JSON.stringify({ hook_event_name: 'PreToolUse', tool_input: { command: script } }),
      }).toString();
    assert.deepEqual(JSON.parse(answer(`ssh device-bash <<'SH'\nrm -rf "/home/alex/it's"\nSH`)), {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'ask',
        permissionDecisionReason: `Dangerous rm operation on critical path: /home/alex/it's (on device-bash)`,
      },
    });
    assert.equal(answer(`ssh device-bash <<'SH'\nrm -rf "/home/alex/it's/dist"\nSH`), '');
    assert.equal(answer('rm -rf ~'), '');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('the last focus report a window sent says whether it is in front of the user', () => {
  assert.equal(focusIn('abc'), undefined);
  assert.equal(focusIn('\x1b[I'), true);
  assert.equal(focusIn('\x1b[O'), false);
  assert.equal(focusIn('\x1b[Ix\x1b[O'), false);
  assert.equal(focusIn('\x1b[O\x1b[A\x1b[I'), true);
});

test('hooks read at once keep each end of a turn, and a turn read whole still shows it went on', () => {
  // A turn read whole; one ended as the next, waiting, starts; a wait already answered; a wait still on.
  assert.deepEqual(activitySteps('idle', ['working', 'working', 'idle']), ['working', 'idle']);
  assert.deepEqual(activitySteps('working', ['idle', 'working']), ['idle', 'working']);
  assert.deepEqual(activitySteps('working', ['waiting', 'working']), []);
  assert.deepEqual(activitySteps('working', ['working', 'waiting']), ['waiting']);
  // Opened at rest, a turn stopped while it waited, nothing new.
  assert.deepEqual(activitySteps(undefined, ['idle']), ['idle']);
  assert.deepEqual(activitySteps('waiting', ['idle']), ['idle']);
  assert.deepEqual(activitySteps('idle', ['idle']), []);
  assert.deepEqual(activitySteps('idle', []), []);
});

test('an answer that asks for no tool, or the note of an interrupted turn, ends a turn in the record', () => {
  const entry = (type: string, message: unknown) =>
    ({ type, uuid: 'u', message }) as unknown as SessionMessage;
  assert.equal(endsTurn(entry('assistant', { stop_reason: 'end_turn', content: [] })), true);
  assert.equal(endsTurn(entry('assistant', { stop_reason: 'tool_use', content: [] })), false);
  assert.equal(endsTurn(entry('assistant', { stop_reason: null, content: [] })), false);
  assert.equal(
    endsTurn(entry('user', { content: [{ type: 'text', text: '[Request interrupted by user]' }] })),
    true,
  );
  assert.equal(endsTurn(entry('user', { content: '你好' })), false);
});

// Lines of a record that say where they join the conversation, as the CLI writes them.
const asked = (uuid: string, parent: string | null, content: unknown, fields = {}) =>
  said(uuid, content, { parentUuid: parent, ...fields });
const answered = (uuid: string, parent: string, text = '好的') =>
  line({
    type: 'assistant',
    uuid,
    parentUuid: parent,
    message: {
      id: `msg_${uuid}`,
      role: 'assistant',
      model: 'claude-opus-5-5',
      stop_reason: 'end_turn',
      content: [{ type: 'text', text }],
    },
  });
const calls = (uuid: string, parent: string, id: string) =>
  line({
    type: 'assistant',
    uuid,
    parentUuid: parent,
    message: {
      id: 'msg_tools',
      role: 'assistant',
      model: 'claude-opus-5-5',
      stop_reason: 'tool_use',
      content: [{ type: 'tool_use', id, name: 'Bash', input: { command: 'ls' } }],
    },
  });
const result = (uuid: string, parent: string, id: string) =>
  asked(uuid, parent, [{ type: 'tool_result', tool_use_id: id, content: 'a.txt' }]);
const kinds = (events: EventPayload[]) =>
  events
    .splice(0)
    .map((event) =>
      event.type === 'message.user' || event.type === 'text.delta'
        ? `${event.type} ${event.text}`
        : event.type === 'native.notice'
          ? `${event.type} ${zhOf(event.text)}`
          : event.type === 'native.compact'
            ? `${event.type} ${event.trigger} ${event.previousTokens}`
            : event.type,
    );

test('a terminal follows its record turn by turn without reading it whole, and reads it whole once after a rewind or a branch', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'cc-desk-tunnel-terminal-follow-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, `${session}.jsonl`);
  writeFileSync(path, asked('q0', null, '你好') + answered('a0', 'q0'));
  const events: EventPayload[] = [];
  // What `getSessionMessages` gives along the conversation as it is, and how often it was asked.
  let whole: SessionMessage[] = [];
  let reads = 0;
  const follow = new TerminalFollow(
    session,
    (event) => events.push(event),
    async () => {
      reads++;
      return whole;
    },
  );
  const q0 = entry('q0', 'user', { role: 'user', content: '你好' });
  const a0 = answer('a0', 'msg_a0', [{ type: 'text', text: '好的' }]);
  follow.start([q0, a0]);
  follow.follow(path);

  // A turn shows as the CLI writes it, and its end is known from the record.
  appendFileSync(path, asked('q1', 'a0', '看看目录'));
  follow.take();
  assert.equal(follow.answering, true);
  appendFileSync(path, answered('a1', 'q1', '有一个文件'));
  follow.take();
  assert.equal(follow.answering, false);
  await follow.settle(true);
  assert.deepEqual(kinds(events), ['message.user 看看目录', 'text.delta 有一个文件']);
  assert.equal(reads, 0);
  assert.equal(follow.last, 'a1');

  // Results of tools called together hang under their own calls, which is no branch.
  appendFileSync(
    path,
    asked('q2', 'a1', '两个一起') +
      calls('t1', 'q2', 'toolu_1') +
      calls('t2', 't1', 'toolu_2') +
      result('r1', 't1', 'toolu_1') +
      result('r2', 't2', 'toolu_2') +
      answered('a2', 'r2'),
  );
  await follow.settle(true);
  assert.equal(reads, 0);
  assert.equal(kinds(events).length, 6);

  // A prompt taken up from an earlier entry starts a branch: the record is read whole along it once, which says the
  // conversation was rewound, and what was not shown yet shows.
  const q3 = entry('q3', 'user', { role: 'user', content: '换个说法' });
  const a3 = answer('a3', 'msg_a3', [{ type: 'text', text: '重新来' }]);
  whole = [q0, a0, q3, a3];
  appendFileSync(path, asked('q3', 'a0', '换个说法') + answered('a3', 'q3', '重新来'));
  follow.take();
  await follow.settle(true);
  assert.equal(reads, 1);
  assert.deepEqual(kinds(events), [
    'message.user 换个说法',
    'text.delta 重新来',
    `native.notice ${zhOf(phrase('service:notice.terminalRewound'))}`,
  ]);
  // The branch grows as any conversation does.
  appendFileSync(path, asked('q4', 'a3', '继续') + answered('a4', 'q4'));
  await follow.settle(true);
  assert.equal(reads, 1);
  assert.equal(follow.last, 'a4');

  // A rewind that writes the record anew: read whole once, then followed from its new end.
  const q5 = entry('q5', 'user', { role: 'user', content: '从头' });
  const a5 = answer('a5', 'msg_a5', [{ type: 'text', text: '好' }]);
  whole = [q0, a0, q5, a5];
  writeFileSync(
    path,
    asked('q0', null, '你好') +
      answered('a0', 'q0') +
      asked('q5', 'a0', '从头') +
      answered('a5', 'q5', '好'),
  );
  kinds(events);
  await follow.settle(true);
  assert.equal(reads, 2);
  assert.deepEqual(kinds(events), [
    `native.notice ${zhOf(phrase('service:notice.terminalRewound'))}`,
    'message.user 从头',
    'text.delta 好',
  ]);
  appendFileSync(path, asked('q6', 'a5', '然后') + answered('a6', 'q6'));
  await follow.settle(true);
  assert.equal(reads, 2);
  assert.equal(follow.empty, false);
});

test("a turn's end is read from the record: a local command's output, an interrupted turn, and a compaction read in parts", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'cc-desk-tunnel-terminal-ends-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, `${session}.jsonl`);
  writeFileSync(path, '');
  const events: EventPayload[] = [];
  const follow = new TerminalFollow(
    session,
    (event) => events.push(event),
    async () => [],
  );
  follow.follow(path);
  // The CLI took a prompt up and has not written it yet: the turn goes on until the record holds its end.
  follow.submitted();
  assert.equal(follow.answering, true);
  appendFileSync(path, asked('c1', null, '<command-name>/model</command-name>'));
  follow.take();
  assert.equal(follow.answering, true);
  appendFileSync(
    path,
    asked('c2', 'c1', '<local-command-stdout>Set model to Opus</local-command-stdout>'),
  );
  follow.take();
  assert.equal(follow.answering, false);
  appendFileSync(path, asked('q1', 'c2', '写个脚本') + calls('t1', 'q1', 'toolu_1'));
  follow.take();
  assert.equal(follow.answering, true);
  appendFileSync(
    path,
    asked('i1', 't1', [{ type: 'text', text: '[Request interrupted by user for tool use]' }]),
  );
  follow.take();
  assert.equal(follow.answering, false);
  await follow.settle(false);
  // The boundary of a compaction and its summary, read apart: the mark still says what the boundary said.
  appendFileSync(
    path,
    line({
      type: 'system',
      subtype: 'compact_boundary',
      uuid: 'b1',
      parentUuid: null,
      logicalParentUuid: 'i1',
      compactMetadata: { trigger: 'auto', preTokens: 180000 },
    }),
  );
  follow.take();
  appendFileSync(
    path,
    asked('s1', 'b1', 'This session is being continued from a previous conversation.', {
      isCompactSummary: true,
    }),
  );
  follow.take();
  assert.deepEqual(
    kinds(events).filter((kind) => kind.startsWith('native.')),
    [
      `native.notice ${zhOf(phrase('service:notice.terminalCommandOutput', { command: '/model', output: 'Set model to Opus' }))}`,
      'native.session',
      'native.compact auto 180000',
    ],
  );
});

test('a terminal that opens takes the record up at its end; where the last entry is too long to look at, its next prompt reads the record whole', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'cc-desk-tunnel-terminal-tail-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, `${session}.jsonl`);
  writeFileSync(path, asked('q0', null, '你好') + answered('a0', 'q0'));
  const reader = RecordReader.atEnd(path);
  appendFileSync(path, asked('q1', 'a0', '再问'));
  reader.read();
  assert.equal(reader.diverged, false);
  // A tool's result larger than the part looked at.
  writeFileSync(
    path,
    asked('q0', null, '读文件') +
      calls('t0', 'q0', 'toolu_0') +
      asked('r0', 't0', [
        { type: 'tool_result', tool_use_id: 'toolu_0', content: 'x'.repeat(300_000) },
      ]),
  );
  const long = RecordReader.atEnd(path);
  appendFileSync(path, asked('q1', 'r0', '再问'));
  long.read();
  assert.equal(long.diverged, true);
});

test('a change to a watched file is noticed, also in a folder not there yet and when the file is put in place by a rename, until watching stops', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'cc-desk-tunnel-terminal-watch-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  // As the record of a new project's first session: its folder comes with the first write. Looking at the file this
  // seldom would not see it in time.
  const path = join(directory, 'project', 'status');
  let changes = 0;
  const stop = watchPath(path, 60_000, () => changes++);
  t.after(stop);
  writeFileSync(path, '1');
  // Written again until one write is noticed: on macOS the system starts telling of changes a moment after it is
  // asked to, and what is written before that goes untold.
  await until(() => {
    appendFileSync(path, '2');
    return changes > 0;
  }, 'the change of the file');
  // What is still to be told of those writes comes first, so that what is counted next is the rename's.
  await new Promise((resolve) => setTimeout(resolve, 200));
  const seen = changes;
  writeFileSync(`${path}.new`, '3');
  renameSync(`${path}.new`, path);
  await until(() => changes > seen, 'the file put in place by a rename');
  stop();
  const stopped = changes;
  appendFileSync(path, '4');
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(changes, stopped);
});
