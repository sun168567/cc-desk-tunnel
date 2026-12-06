import { randomUUID } from 'node:crypto';
import { closeSync, openSync, readFileSync, readSync, statSync, writeFileSync } from 'node:fs';
import type { SessionMessage } from '@anthropic-ai/claude-agent-sdk';
import type {
  EventPayload,
  IdleCompaction,
  NativeMetrics,
  TerminalActivity,
} from '@cc-desk-tunnel/protocol';
import { phrase } from '@cc-desk-tunnel/i18n';
import { ClaudeStream, printed } from './claude-stream.ts';
import { cacheTtl } from './idle-compaction.ts';
import { settingsPath as userSettingsPath } from './native-settings.ts';
import { withAutoMode } from './auto-mode.ts';
import type { AutoModeRules } from './auto-mode.ts';
import { removalHookCommand } from './removal-hook.ts';

// Fields the CLI's record keeps beside the message, which `getSessionMessages` passes through. `compact` is what the
// boundary before a compaction's summary says of it, which only the record itself has (see `terminalRecord`).
type Entry = SessionMessage & {
  isCompactSummary?: boolean;
  is_meta?: boolean;
  timestamp?: string;
  origin?: { kind?: string };
  compact?: { trigger?: unknown; preTokens?: unknown };
};
type Block = { type?: unknown; text?: unknown };

const tag = (text: string, name: string) =>
  text.match(new RegExp(`<${name}>([\\s\\S]*?)</${name}>`))?.[1];
// What a command printed, as one line of plain text: without colours and Markdown's code marks.
const plain = (text: string) =>
  text
    .replace(/\u001b\[[\d;]*m/g, '')
    .replaceAll('`', '')
    .trim();
// Commands that end the terminal, which says so itself.
const LEAVING = new Set(['/exit', '/quit']);

// What a terminal that continues a session added to the CLI's record of it, as the events a chat run would have
// recorded: prompts, answers, tool calls and their results, compactions. The record keeps no streaming, approvals or
// thinking left unwritten, so those do not come back. What is read of it comes in parts, as the CLI writes it and once
// more whole as a turn ends (see `terminalRecord`); `known` is what was read before, which a compaction keeps some of
// after the summary, and that is not shown twice. An answer the record holds as several parts stays one message.
export class TerminalTranscript {
  private stream: ClaudeStream;
  private answer: unknown;
  private at: string | undefined;
  private emit: (event: EventPayload) => void;
  // A command of the CLI's own, until what comes next says whether it printed something (a local command) or asked
  // the model (a prompt of its own, a question as any other).
  private command: string | undefined;
  // A compaction's summary was just read: the /compact the CLI records again after it, and what it printed, are left
  // out, the question and the mark already said so.
  private compacted = false;
  private skipPrinted = false;
  // The question just shown was a /compact. CLI 2.1.321 records the /compact the user typed only after the summary,
  // where 2.1.293 also did before it: then the mark waits there (`held`), to show after the question as it did.
  private askedCompact = false;
  private held: Extract<EventPayload, { type: 'native.compact' }> | undefined;
  // How long the prompt cache the turn's requests wrote lasts (see `cacheTtl`), until it is taken as the turn ends.
  private written: '5m' | '1h' | undefined;
  // Compactions read, and how many of them were asked about (see `compactedSince`).
  private compactions = 0;
  private told = 0;
  constructor(record: (event: EventPayload, at?: string) => void) {
    this.emit = (event) => record(event, this.at);
    this.stream = new ClaudeStream(this.emit);
  }
  accept(messages: SessionMessage[], known: ReadonlySet<string>) {
    for (const entry of messages as Entry[]) {
      if (known.has(entry.uuid) || entry.parent_tool_use_id) continue;
      this.at = entry.timestamp;
      const message = entry.message as { id?: unknown; content?: unknown; usage?: unknown };
      const content = entry.type === 'user' ? message.content : undefined;
      const output = typeof content === 'string' ? tag(content, 'local-command-stdout') : undefined;
      if (this.command !== undefined && output === undefined) this.question(this.command);
      if (entry.isCompactSummary) {
        this.compacted = true;
        this.compactions++;
        const mark = {
          type: 'native.compact' as const,
          trigger: typeof entry.compact?.trigger === 'string' ? entry.compact.trigger : 'unknown',
          previousTokens:
            typeof entry.compact?.preTokens === 'number' ? entry.compact.preTokens : null,
        };
        if (mark.trigger === 'manual' && !this.askedCompact) this.held = mark;
        else this.emit(mark);
        this.askedCompact = false;
        continue;
      }
      // The CLI's own notes to the model, and messages it wrote on the user's behalf, such as a task's report.
      if (entry.type === 'system' || entry.is_meta) continue;
      if (entry.origin?.kind && entry.origin.kind !== 'human') continue;
      if (output !== undefined) {
        // What a local command printed. The window has its own controls for what these do, and some are of the
        // terminal alone: one line says what was done.
        const command = this.command;
        this.command = undefined;
        if (this.skipPrinted) this.skipPrinted = false;
        else if (command && !LEAVING.has(command.split(' ')[0]))
          this.emit({
            type: 'native.notice',
            text: plain(output)
              ? phrase('service:notice.terminalCommandOutput', { command, output: plain(output) })
              : phrase('service:notice.terminalCommand', { command }),
          });
        continue;
      }
      const wasCompacted = this.compacted;
      this.compacted = false;
      if (entry.type === 'assistant') {
        // What the CLI writes in place of an answer to a turn the user interrupted.
        const blocks = message.content as Block[] | undefined;
        if (
          (message as { model?: unknown }).model === '<synthetic>' &&
          blocks?.length === 1 &&
          blocks[0]?.text === 'No response requested.'
        )
          continue;
        const ttl = cacheTtl(message.usage);
        if (ttl && this.written !== '1h') this.written = ttl;
        // One answer is recorded as a message per content block, all with the answer's ID.
        if (message.id !== this.answer) {
          this.answer = message.id;
          this.stream.messageId = randomUUID();
        }
        this.stream.requested = true;
        this.stream.accept({ type: 'assistant', message });
        continue;
      }
      if (typeof content === 'string') {
        const command = tag(content, 'command-name');
        if (!command) {
          this.question(content);
          continue;
        }
        const text = [command, tag(content, 'command-args')?.trim()].filter(Boolean).join(' ');
        if (wasCompacted && command === '/compact') {
          this.skipPrinted = true;
          if (this.held) this.question(text);
          this.release();
          this.askedCompact = false;
        } else this.command = text;
        continue;
      }
      if (!Array.isArray(content)) continue;
      const text = (content as Block[])
        .filter((block) => block?.type === 'text' && typeof block.text === 'string')
        .map((block) => block.text as string)
        .filter((part) => !part.startsWith('<system-reminder>'))
        .join('\n');
      if (text) this.question(text);
      if ((content as Block[]).some((block) => block?.type === 'tool_result'))
        this.stream.accept({ type: 'user', message });
    }
  }
  // A command that printed nothing was a question to the model after all; so is one the record holds nothing after.
  settle() {
    if (this.command !== undefined) this.question(this.command);
    this.release();
  }
  private release() {
    const held = this.held;
    this.held = undefined;
    if (held) this.emit(held);
  }
  // Whether a compaction was read since this was last asked.
  compactedSince() {
    const since = this.compactions > this.told;
    this.told = this.compactions;
    return since;
  }
  // How long the cache the turn wrote lasts; the next turn starts counting anew.
  cacheTtl() {
    const written = this.written;
    this.written = undefined;
    return written;
  }
  private question(text: string) {
    this.command = undefined;
    this.askedCompact = text.split(' ')[0] === '/compact';
    this.emit({ type: 'message.user', messageId: randomUUID(), text, scenario: 'chat' });
  }
}

// The messages read in one go, as a chat run's events (see `TerminalTranscript`).
export function terminalEvents(
  messages: SessionMessage[],
  known: ReadonlySet<string>,
  record: (event: EventPayload, at?: string) => void,
) {
  const transcript = new TerminalTranscript(record);
  transcript.accept(messages, known);
  transcript.settle();
}

// Whether what the CLI recorded ends a turn: an answer that asks for no tool, or the note it writes for a turn the user
// interrupted.
export function endsTurn(entry: SessionMessage) {
  const message = entry.message as { stop_reason?: unknown; content?: unknown } | undefined;
  if (entry.type === 'assistant')
    return typeof message?.stop_reason === 'string' && message.stop_reason !== 'tool_use';
  return (
    entry.type === 'user' &&
    JSON.stringify(message?.content ?? '').includes('[Request interrupted by user')
  );
}

// What the CLI appended to its record of the session since `offset`, up to the last whole line, and where the next
// read starts: the prompts and answers of the main conversation, as `getSessionMessages` gives them. A turn shows as
// it goes, part by part, without reading the whole record anew each time; what the record holds is read whole again
// as the turn ends, which also tells a rewind (see `importTerminal`).
export function terminalRecord(path: string, offset: number) {
  // The record was written anew, as by a rewind: what it holds now is read as the turn ends.
  const { lines, next } = appended(path, offset);
  const boundaries = new Map<string, Entry['compact']>();
  const messages: SessionMessage[] = [];
  const handed = new Set<string>();
  for (const line of lines) {
    let raw: Record<string, unknown>;
    try {
      raw = JSON.parse(line);
    } catch {
      continue;
    }
    if (raw?.type === 'system' && raw.subtype === 'compact_boundary')
      boundaries.set(String(raw.uuid), raw.compactMetadata as Entry['compact']);
    const queued = queuedPrompt(raw);
    if (queued && !handed.has(queued.uuid)) {
      handed.add(queued.uuid);
      messages.push(queued);
    }
    if ((raw?.type !== 'user' && raw?.type !== 'assistant') || raw.isSidechain) continue;
    if (typeof raw.uuid !== 'string') continue;
    messages.push({
      type: raw.type,
      uuid: raw.uuid,
      session_id: String(raw.sessionId ?? ''),
      message: raw.message,
      parent_tool_use_id: null,
      timestamp: raw.timestamp,
      ...(raw.isMeta ? { is_meta: true } : {}),
      ...(raw.isCompactSummary
        ? { isCompactSummary: true, compact: boundaries.get(String(raw.parentUuid)) }
        : {}),
      ...(raw.origin ? { origin: raw.origin } : {}),
    } as unknown as SessionMessage);
  }
  return { messages, offset: next };
}

// The whole lines a file gained since `offset`, and where the next read starts. Only what was added is read: a file
// a terminal keeps adding to grows as long as it is open, and is read each time it does. A file shorter than
// `offset` was written anew; the next read starts from its end.
function appended(path: string, offset: number) {
  let size: number;
  try {
    size = statSync(path).size;
  } catch {
    return { lines: [], next: offset };
  }
  if (size <= offset) return { lines: [], next: size };
  const buffer = Buffer.alloc(size - offset);
  const file = openSync(path, 'r');
  try {
    readSync(file, buffer, 0, buffer.length, offset);
  } finally {
    closeSync(file);
  }
  const end = buffer.lastIndexOf(10) + 1;
  return { lines: buffer.subarray(0, end).toString('utf8').split('\n'), next: offset + end };
}

// A prompt typed while the CLI is working, which it hands to the model within the turn, between a tool's result and
// the next request. The record keeps it as an attachment rather than as a prompt; `getSessionMessages` gives it as one,
// under the ID of what was typed (SDK 0.3.321), and so is it read here: where it was handed over, as the turn goes,
// and not again when the record is read whole as the turn ends. Others than the user's own, such as a task's report,
// say where they came from, and are not shown (see `TerminalTranscript`).
function queuedPrompt(raw: Record<string, unknown> | null) {
  const attachment = raw?.attachment as Record<string, unknown> | null | undefined;
  if (raw?.type !== 'attachment' || raw.isSidechain || attachment?.type !== 'queued_command')
    return;
  const { prompt, source_uuid: source, origin, commandMode } = attachment;
  // One forwarded on from elsewhere stays an attachment.
  if ((typeof prompt !== 'string' && !Array.isArray(prompt)) || attachment.forwardedIntent) return;
  const uuid = typeof source === 'string' && source ? source : raw.uuid;
  if (typeof uuid !== 'string') return;
  const kind = (origin as { kind?: unknown } | null | undefined)?.kind;
  return {
    type: 'user',
    uuid,
    session_id: String(raw.sessionId ?? ''),
    message: { role: 'user', content: prompt },
    parent_tool_use_id: null,
    timestamp: raw.timestamp,
    ...(attachment.isMeta ? { is_meta: true } : {}),
    ...(typeof kind === 'string'
      ? { origin }
      : commandMode === 'task-notification'
        ? { origin: { kind: 'task-notification' } }
        : {}),
  } as unknown as SessionMessage;
}

// How full the context window is, as the CLI last showed it in its status line (CLI 2.1.293): the tokens the last
// request read, of the model's window. The status line says nothing of what they are made of. Its window is the
// model's even where the CLI settings set a smaller one to compact by (`autoCompactWindow`), which the CLI's /context
// and the SDK count by instead; so is it counted here, in whole percents as theirs.
export function statusLineContext(
  status: unknown,
  compactWindow?: number | null,
): NativeMetrics['context'] {
  const { model, context_window: window } = (status ?? {}) as {
    model?: { id?: unknown };
    context_window?: {
      context_window_size?: unknown;
      current_usage?: Record<string, unknown> | null;
    };
  };
  const full = window?.context_window_size;
  const usage = window?.current_usage;
  if (typeof full !== 'number' || full <= 0 || !usage) return null;
  const size = compactWindow && compactWindow > 0 ? Math.min(full, compactWindow) : full;
  const used = ['input_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens']
    .map((name) => usage[name])
    .reduce<number>((sum, value) => sum + (typeof value === 'number' ? value : 0), 0);
  return {
    model: typeof model?.id === 'string' ? model.id : '',
    usedTokens: used,
    windowTokens: size,
    percentage: Math.round((used / size) * 100),
    measuredAt: new Date().toISOString(),
    categories: [],
  };
}

// A terminal that continues a session learns from the CLI's hooks what it is doing and which native session it is
// in: `/clear` and `/resume` move it to another. Each hook appends what it was given, a line of JSON, to a file of the
// terminal's own, which the service reads as it grows.
const HOOKED = [
  'SessionStart',
  'UserPromptSubmit',
  'PermissionRequest',
  'PostToolUse',
  'PostToolUseFailure',
  'Notification',
  'Stop',
];
// Its status line command also keeps the last of what the CLI hands it at `statusPath`, which carries the quota its
// replies were answered with (see `statusLineQuota`). A status line of the user's own, from these settings or the user
// settings these take the place of, is still run on the same input and shows as before.
// The CLI compacts a conversation left idle by itself while its terminal is open (CLI 2.1.299 and later): at nine
// tenths of the hour its prompt cache lasts, when the context holds CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS or more, never
// under 100,000. `idle`, the service's own setting, decides whether it does and from what size; what it leaves, the
// service compacts in the terminal later in the hour (see `compactTerminal`), once a compaction would not repeat it.
export function terminalSettings(
  path: string,
  hooksPath: string,
  settingsPath?: string,
  statusPath?: string,
  ownSettingsPath = userSettingsPath(),
  idle?: IdleCompaction,
  rules?: AutoModeRules,
  // The session's project on one of the user's computers, which a removal there may not take either.
  devicePath?: string,
) {
  const read = settingsPath ? JSON.parse(readFileSync(settingsPath, 'utf8')) : {};
  const settings = rules ? withAutoMode(read, rules) : read;
  const hooks = settings.hooks && typeof settings.hooks === 'object' ? settings.hooks : {};
  const quote = (text: string) => `'${text.replaceAll("'", "'\\''")}'`;
  for (const name of HOOKED)
    hooks[name] = [
      ...(Array.isArray(hooks[name]) ? hooks[name] : []),
      { hooks: [{ type: 'command', command: `{ cat; echo; } >> ${quote(hooksPath)}` }] },
    ];
  // The CLI asks about a removal on one of the user's computers as it does about one here (removal-hook.ts).
  hooks.PreToolUse = [
    ...(Array.isArray(hooks.PreToolUse) ? hooks.PreToolUse : []),
    {
      matcher: 'Bash|Monitor',
      hooks: [{ type: 'command', command: removalHookCommand(devicePath) }],
    },
  ];
  let statusLine = settings.statusLine;
  if (statusPath) {
    const own = [settings.statusLine, userStatusLine(ownSettingsPath)].find(
      (line) => line?.type === 'command' && typeof line.command === 'string',
    );
    const keep = `s=$(cat); printf '%s\\n' "$s" > ${quote(`${statusPath}.new`)} && mv -f ${quote(`${statusPath}.new`)} ${quote(statusPath)}`;
    statusLine = own
      ? { ...own, command: `${keep}; printf '%s' "$s" | {\n${own.command}\n}` }
      : { type: 'command', command: keep };
  }
  const idleSettings = idle && {
    idleCompaction: idle.enabled,
    env: {
      ...(settings.env && typeof settings.env === 'object' ? settings.env : {}),
      CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS: String(idle.minTokens),
    },
  };
  // `disableAllHooks` in the user's settings, which Claude can write too, would turn off the hooks and the status line
  // the terminal relies on: what ccdt shows of the CLI, and the removal check. These settings outrank the user's, so a
  // terminal runs the user's own hooks as well, whatever theirs say.
  writeFileSync(
    path,
    JSON.stringify({
      ...settings,
      hooks,
      statusLine,
      ...idleSettings,
      disableAllHooks: false,
    }),
    { mode: 0o600 },
  );
}
function userStatusLine(path: string) {
  try {
    return JSON.parse(readFileSync(path, 'utf8')).statusLine;
  } catch {
    return undefined;
  }
}

export type TerminalHook = {
  hook_event_name?: unknown;
  session_id?: unknown;
  transcript_path?: unknown;
  notification_type?: unknown;
};
// The hooks written since `offset`, up to the last whole line, and where the next read starts. A tool's hook carries
// what the tool was given and what it returned, so the file grows with every command the terminal runs.
export function terminalHooks(hooksPath: string, offset = 0) {
  const { lines, next } = appended(hooksPath, offset);
  const hooks = lines.flatMap((line): TerminalHook[] => {
    try {
      const hook: unknown = JSON.parse(line);
      return hook && typeof hook === 'object' ? [hook] : [];
    } catch {
      return [];
    }
  });
  return { hooks, offset: next };
}

// What a terminal's CLI did, as the hooks read at once tell it in turn, from what it was doing before (`was`): each end
// of a turn, after the turn went on, and what it does now. A turn read whole still shows that it went on, and the end
// of one before another that was waiting starts is kept: these are what the user is told of. A wait that is over by
// now is left out, as nobody is to answer it.
export function activitySteps(was: TerminalActivity | undefined, said: TerminalActivity[]) {
  const steps: TerminalActivity[] = [];
  const go = (activity: TerminalActivity) => {
    if (activity !== (steps.at(-1) ?? was)) steps.push(activity);
  };
  let worked = false;
  said.forEach((activity, index) => {
    worked ||= activity === 'working';
    if (activity === 'idle') {
      if (worked) go('working');
      go('idle');
      worked = false;
    } else if (index === said.length - 1) go(activity);
  });
  return steps;
}

// Whether the window showing a terminal came to the front of the user (true) or left it (false), as the last focus
// report in what it sent says; undefined when there is none. The CLI asks the window for them (`CSI ? 1004 h`).
export function focusIn(data: string) {
  const at = Math.max(data.lastIndexOf('\x1b[I'), data.lastIndexOf('\x1b[O'));
  return at < 0 ? undefined : data[at + 2] === 'I';
}

// What a hook says the CLI is doing: working on a prompt, waiting for the user to allow a tool or answer it, or done
// with the turn and waiting for the next prompt. A tool that ran, or failed, was allowed, so the CLI is working again.
// The CLI 2.1.293 runs PermissionRequest as the dialog opens, and no Notification for it. A turn the user interrupts
// runs no hook and leaves nothing in the CLI's record; the CLI tells it has been waiting for a prompt a while later
// (`idle_prompt`), or the next prompt does.
export function terminalActivity(hook: TerminalHook): TerminalActivity | undefined {
  switch (hook.hook_event_name) {
    case 'UserPromptSubmit':
    case 'PostToolUse':
    case 'PostToolUseFailure':
      return 'working';
    case 'PermissionRequest':
      return 'waiting';
    case 'Notification':
      if (hook.notification_type === 'idle_prompt') return 'idle';
      return hook.notification_type === 'permission_prompt' ||
        hook.notification_type === 'elicitation_dialog'
        ? 'waiting'
        : undefined;
    case 'SessionStart':
    case 'Stop':
      return 'idle';
  }
}
