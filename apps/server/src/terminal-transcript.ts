import { randomUUID } from 'node:crypto';
import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  statSync,
  unwatchFile,
  watch,
  watchFile,
  writeFileSync,
} from 'node:fs';
import { basename, dirname } from 'node:path';
import type { SessionMessage } from '@anthropic-ai/claude-agent-sdk';
import { permissionModeSchema } from '@cc-desk-tunnel/protocol';
import type {
  EventPayload,
  IdleCompaction,
  NativeMetrics,
  PermissionMode,
  TerminalActivity,
} from '@cc-desk-tunnel/protocol';
import { phrase } from '@cc-desk-tunnel/i18n';
import { ClaudeStream, printed } from './claude-stream.ts';
import { cacheTtl } from './idle-compaction.ts';
import { settingsPath as userSettingsPath } from './native-settings.ts';
import { withAutoMode } from './auto-mode.ts';
import type { AutoModeRules } from './auto-mode.ts';
import { removalHookCommand } from './removal-hook.ts';
import { withHelpRead } from './session-prompt.ts';
import { withMemory } from './shared-memory.ts';
import { withSettings } from './credentials.ts';

// Fields the CLI's record keeps beside the message, which `getSessionMessages` passes through. `compact` is what the
// boundary before a compaction's summary says of it, which only the record itself has (see `RecordReader`).
type Entry = SessionMessage & {
  isCompactSummary?: boolean;
  is_meta?: boolean;
  timestamp?: string;
  origin?: { kind?: string };
  compact?: { trigger?: unknown; preTokens?: unknown };
  // A note the CLI wrote in the terminal (see `localNote`).
  subtype?: unknown;
  content?: unknown;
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
// thinking left unwritten, so those do not come back. What is read of it comes in parts, as the CLI writes it, and
// whole where the record did not only grow (see `TerminalFollow`); `known` is what was read before, which a compaction keeps some of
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
      // What the CLI said in the terminal of a command it does not know, as it says it there.
      if (entry.type === 'system' && entry.subtype === 'informational')
        this.emit({ type: 'native.notice', text: plain(String(entry.content)) });
      // The CLI's own notes to the model, and messages it wrote on the user's behalf, such as a task's report.
      if (entry.type === 'system' || entry.is_meta) continue;
      if (entry.origin?.kind && entry.origin.kind !== 'human') continue;
      if (output !== undefined) {
        // What a local command printed. The window has its own controls for what these do, and some are of the
        // terminal alone: one line says what was done.
        const command = this.command;
        this.command = undefined;
        if (this.skipPrinted) this.skipPrinted = false;
        else if (command && !LEAVING.has(command.split(' ')[0])) {
          // A line of what it printed; a table or a chart, such as /context draws, stays in the terminal.
          const said = plain(output);
          this.emit({
            type: 'native.notice',
            text:
              said && !said.includes('\n') && said.length <= 300
                ? phrase('service:notice.terminalCommandOutput', { command, output: said })
                : phrase('service:notice.terminalCommand', { command }),
          });
        }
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
    this.emit({
      type: 'message.user',
      messageId: randomUUID(),
      text: unpasted(text),
      scenario: 'chat',
      ...(text === CONTINUE ? { continued: true } : {}),
    });
  }
}

// What the "continue" button sends in the user's place. The turn before it was stopped or cut off, and a
// command that was under way then may or may not have taken effect. A terminal is told the same once the plan quota reset (see usage-limit.ts).
export const CONTINUE =
  'Continue from where the last turn stopped. A command that was running when it stopped may or may not have taken effect: check its result before repeating it.';

// What was pasted into a prompt the CLI tells the model between marks of its own, which the terminal does not show:
// nor does the session. The same ID closes what it opens, so that a mark inside what was pasted ends nothing. The CLI
// puts a blank line before what was pasted, also where nothing was typed before it (CLI 2.1.321): a message begins
// and ends with what was in it.
export function unpasted(text: string) {
  const shown = text.replace(
    /<pasted_content id="([^"]*)">\n?([\s\S]*?)\n?<\/pasted_content id="\1">|<pasted_content>\n?([\s\S]*?)\n?<\/pasted_content>/g,
    (_mark, _id, marked: string | undefined, plain: string | undefined) => marked ?? plain ?? '',
  );
  return shown === text ? text : shown.replace(/^(?:[ \t]*\n)+/, '').trimEnd();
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

// What a terminal that continues a session adds to it, recorded as the events of a chat run (`TerminalTranscript`).
// The CLI's record is read as it grows, from where it was when a hook first named it (`RecordReader`), and a turn
// shows part by part. As a turn ends, what was read is settled. Where the record did not only grow, by a rewind or a
// branch taken from an earlier entry, it is read whole once more along the line the conversation follows now
// (`readWhole`), which also tells a rewind: a compaction leaves out what was there too, and is none.
export class TerminalFollow {
  readonly transcript: TerminalTranscript;
  reader: RecordReader | undefined;
  // The native session's messages already recorded, the last of them, and whether it held none when last looked at.
  known = new Set<string>();
  last: string | undefined;
  empty: boolean | undefined;
  // The model that answered last, for a session that does not say yet which native session it continues.
  private model: string | undefined;
  private readonly sessionId: string;
  private readonly record: (event: EventPayload, at?: string) => void;
  private readonly readWhole: () => Promise<SessionMessage[]>;
  constructor(
    sessionId: string,
    record: (event: EventPayload, at?: string) => void,
    readWhole: () => Promise<SessionMessage[]>,
  ) {
    this.sessionId = sessionId;
    this.record = record;
    this.readWhole = readWhole;
    this.transcript = new TerminalTranscript(record);
  }
  // What the native session held as the terminal opened.
  start(messages: SessionMessage[]) {
    this.known = new Set(messages.map((message) => message.uuid));
    this.last = messages.at(-1)?.uuid;
    this.model = answeredBy(messages);
  }
  follow(path: string) {
    this.reader = RecordReader.atEnd(path);
  }
  // Whether a prompt read, or one the CLI said it took up (`submitted`), has no answer in the record yet.
  get answering() {
    return !!this.reader && (this.reader.open || this.reader.awaiting);
  }
  // The CLI took a prompt up, as its hook says. It may write the turn to its record only once the turn is over, all
  // at once, after saying so: the turn goes on until the record holds its end.
  submitted() {
    if (this.reader) this.reader.awaiting = true;
  }
  // What the CLI wrote since the record was last read.
  take() {
    if (this.reader) this.accept(this.reader.read());
  }
  // As a turn ends, or the terminal. `context`: the session says already which native session it continues.
  async settle(context: boolean) {
    const reader = this.reader;
    // Reading tells also whether the record was written anew.
    const messages = reader?.read();
    if (!reader || !messages || reader.diverged) return this.whole(context);
    this.model = reader.model ?? this.model;
    this.empty = !this.known.size && !messages.length;
    if (!this.empty && !context) this.continues(this.model);
    this.accept(messages);
    this.transcript.settle();
    this.transcript.compactedSince();
    this.last = reader.ended ?? this.last;
  }
  private async whole(context: boolean) {
    const { known } = this;
    const messages = await this.readWhole();
    this.empty = !messages.length;
    this.model = answeredBy(messages) ?? this.model;
    if (messages.length && !context) this.continues(this.model);
    // A compaction, read here or as the CLI wrote it, leaves out what was there: that is no rewind.
    const compacted =
      this.transcript.compactedSince() ||
      messages.some((message) => !known.has(message.uuid) && (message as Entry).isCompactSummary);
    if (this.last && !compacted && !messages.some((message) => message.uuid === this.last))
      this.record({ type: 'native.notice', text: phrase('service:notice.terminalRewound') });
    this.accept(messages);
    this.transcript.settle();
    this.transcript.compactedSince();
    this.last = messages.at(-1)?.uuid ?? this.last;
    this.reader?.rejoin();
  }
  private continues(model: string | undefined) {
    this.record({
      type: 'native.session',
      nativeSessionId: this.sessionId,
      model: model ?? '',
      version: '',
    });
  }
  private accept(messages: SessionMessage[]) {
    this.transcript.accept(messages, this.known);
    for (const message of messages) this.known.add(message.uuid);
  }
}
function answeredBy(messages: SessionMessage[]) {
  const answer = messages.findLast((message) => message.type === 'assistant')?.message as
    { model?: unknown } | undefined;
  return typeof answer?.model === 'string' ? answer.model : undefined;
}

// Calls `changed` as a file changes, by the system's notice of a change in its folder, which also sees a file put in
// place by a rename; where the system gives none, by looking at the file every `interval` milliseconds. Returns what
// stops it. A folder not there yet is made, as the CLI would on its first write: the CLI makes the folder of a new
// project's records only then, which would leave no folder to be told of and the record looked at slowly all along.
export function watchPath(path: string, interval: number, changed: () => void) {
  const name = basename(path);
  let stop = () => {};
  const poll = () => {
    watchFile(path, { interval }, changed);
    stop = () => unwatchFile(path, changed);
  };
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const watcher = watch(dirname(path), (_event, file) => {
      if (!file || basename(String(file)) === name) changed();
    });
    watcher.on('error', () => {
      watcher.close();
      poll();
    });
    stop = () => watcher.close();
  } catch {
    poll();
  }
  return () => stop();
}

// The CLI's record of a session, read as it grows from `offset`, up to the last whole line: the prompts and answers of
// the main conversation in what it gained, as `getSessionMessages` gives them. A turn shows as it goes, part by part,
// and the record is never read whole for it.
// While the conversation goes on, the record only grows, each prompt after its last entry, and what was read is what
// the conversation holds. A rewind writes the record anew, and a prompt taken up from an earlier entry starts another
// branch: then what was read no longer is, which `diverged` says (see `TerminalFollow`). The reader also tells whether
// a prompt read has no answer yet (`open`), the last entry that ended a turn, and the model that answered last.
export class RecordReader {
  offset: number;
  open = false;
  // A prompt the CLI took up is not in the record yet (see `TerminalFollow.submitted`).
  awaiting = false;
  diverged = false;
  // The record gained a title since this was last asked (`named`): one the CLI wrote, or one the user gave it there.
  private title = false;
  ended: string | undefined;
  model: string | undefined;
  // When the plan quota resets, if that is what ended the last turn.
  limitedUntil: number | undefined;
  // The last entry of the conversation read, unknown until one is.
  private tip: string | undefined;
  // What the boundary before a compaction's summary says of it, by the boundary's ID, which is the summary's parent, and
  // by that of the summary where the boundary names it, as CLI 2.1.354 does when it compacts within a turn: the parent
  // is another then. The summary may come in a later read than its boundary.
  private boundaries = new Map<string, Entry['compact']>();
  readonly path: string;
  constructor(path: string, offset = 0) {
    this.path = path;
    this.offset = offset;
  }
  // From the end of the record as it is now.
  static atEnd(path: string) {
    const reader = new RecordReader(path, sizeOf(path));
    reader.rejoin();
    return reader;
  }
  // Takes up the record as it is after it was read whole: the last entry of the conversation, where it is not known,
  // is looked for in the last part of the record. Where that holds no whole entry, the next prompt is taken for a
  // branch, and the record is read whole once more.
  rejoin() {
    this.diverged = false;
    this.tip ??= lastEntry(this.path, this.offset);
  }
  // Whether a title was read since this was last asked: the session's title is then read anew, without waiting
  // for the turn to end, so that a /rename in the terminal shows everywhere at once.
  named() {
    const named = this.title;
    this.title = false;
    return named;
  }
  read() {
    const { lines, next, rewritten } = appended(this.path, this.offset);
    this.offset = next;
    if (rewritten) {
      this.diverged = true;
      this.tip = undefined;
    }
    const messages: SessionMessage[] = [];
    const handed = new Set<string>();
    for (const line of lines) {
      let raw: Record<string, unknown>;
      try {
        raw = JSON.parse(line);
      } catch {
        continue;
      }
      if (!raw || typeof raw !== 'object') continue;
      if (raw.type === 'system' && raw.subtype === 'compact_boundary') {
        const said = raw.compactMetadata as
          | (NonNullable<Entry['compact']> & { preservedSegment?: { anchorUuid?: unknown } })
          | undefined;
        this.boundaries.set(String(raw.uuid), said);
        const summary = said?.preservedSegment?.anchorUuid;
        if (typeof summary === 'string') this.boundaries.set(summary, said);
      }
      if (raw.type === 'custom-title' || raw.type === 'ai-title') this.title = true;
      this.join(raw);
      const queued = queuedPrompt(raw);
      if (queued && !handed.has(queued.uuid)) {
        handed.add(queued.uuid);
        messages.push(queued);
      }
      const noted = localNote(raw);
      if (noted) messages.push(noted);
      if ((raw.type !== 'user' && raw.type !== 'assistant') || raw.isSidechain) continue;
      if (typeof raw.uuid !== 'string') continue;
      const entry = {
        type: raw.type,
        uuid: raw.uuid,
        session_id: String(raw.sessionId ?? ''),
        message: raw.message,
        parent_tool_use_id: null,
        timestamp: raw.timestamp,
        ...(raw.isMeta ? { is_meta: true } : {}),
        ...(raw.isCompactSummary
          ? {
              isCompactSummary: true,
              compact: this.boundaries.get(raw.uuid) ?? this.boundaries.get(String(raw.parentUuid)),
            }
          : {}),
        ...(raw.origin ? { origin: raw.origin } : {}),
      } as unknown as SessionMessage;
      messages.push(entry);
      if (endsTurn(entry) || printedLocally(raw)) {
        this.open = false;
        this.awaiting = false;
        this.ended = raw.uuid;
      } else if (prompt(raw)) this.open = true;
      if (raw.type === 'assistant') this.limitedUntil = refusedUntil(raw);
      else if (prompt(raw)) this.limitedUntil = undefined;
      const model = (raw.message as { model?: unknown } | undefined)?.model;
      if (raw.type === 'assistant' && typeof model === 'string' && model !== '<synthetic>')
        this.model = model;
    }
    return messages;
  }
  // An entry of the conversation joins it after its last one; a prompt that does not starts another branch.
  private join(raw: Record<string, unknown>) {
    if (typeof raw.uuid !== 'string' || !('parentUuid' in raw) || raw.isSidechain) return;
    if (prompt(raw) && raw.parentUuid !== null && raw.parentUuid !== this.tip) this.diverged = true;
    this.tip = raw.uuid;
  }
}

// A prompt of the user's, a command of the CLI's own among them: what a turn starts with. Not the results of tools,
// what the CLI writes for the model or on the user's behalf, nor what a local command printed.
function prompt(raw: Record<string, unknown>) {
  if (raw.type !== 'user' || raw.isMeta || raw.isCompactSummary || raw.isSidechain) return false;
  const kind = (raw.origin as { kind?: unknown } | null | undefined)?.kind;
  if (kind !== undefined && kind !== 'human') return false;
  const content = (raw.message as { content?: unknown } | undefined)?.content;
  if (typeof content === 'string') return !printedLocally(raw);
  return Array.isArray(content) && !content.some((block) => block?.type === 'tool_result');
}
// What a local command printed, which ends its turn: the model was not asked.
function printedLocally(raw: Record<string, unknown>) {
  const content = (raw.message as { content?: unknown } | undefined)?.content;
  return (
    raw.type === 'user' &&
    typeof content === 'string' &&
    tag(content, 'local-command-stdout') !== undefined
  );
}

// When the plan quota resets that an answer of the CLI's own says it refused the request by.
function refusedUntil(raw: Record<string, unknown>) {
  const at = (raw.quotaLimits as { resetsAt?: unknown } | null | undefined)?.resetsAt;
  return raw.error === 'rate_limit' && typeof at === 'number' ? at * 1000 : undefined;
}

const TAIL_BYTES = 256 * 1024;
// The last entry of the conversation in the last part of a record before `end`, if that holds it whole.
function lastEntry(path: string, end: number) {
  const start = Math.max(0, end - TAIL_BYTES);
  if (end <= start) return undefined;
  const buffer = Buffer.alloc(end - start);
  let file: number;
  try {
    file = openSync(path, 'r');
  } catch {
    return undefined;
  }
  try {
    readSync(file, buffer, 0, buffer.length, start);
  } finally {
    closeSync(file);
  }
  const lines = buffer.toString('utf8').split('\n');
  // A part that starts inside a line holds no whole first line.
  if (start > 0) lines.shift();
  for (const line of lines.reverse()) {
    try {
      const raw = JSON.parse(line);
      if (typeof raw?.uuid === 'string' && 'parentUuid' in raw && !raw.isSidechain) return raw.uuid;
    } catch {
      /* Not a whole entry. */
    }
  }
  return undefined;
}

function sizeOf(path: string) {
  try {
    return statSync(path).size;
  } catch {
    return 0;
  }
}

// The whole lines a file gained since `offset`, and where the next read starts. Only what was added is read: a file
// a terminal keeps adding to grows as long as it is open, and is read each time it does. A file shorter than
// `offset` was written anew (`rewritten`); the next read starts from its end.
function appended(path: string, offset: number) {
  let size: number;
  try {
    size = statSync(path).size;
  } catch {
    return { lines: [], next: offset, rewritten: false };
  }
  if (size <= offset) return { lines: [], next: size, rewritten: size < offset };
  const buffer = Buffer.alloc(size - offset);
  const file = openSync(path, 'r');
  try {
    readSync(file, buffer, 0, buffer.length, offset);
  } finally {
    closeSync(file);
  }
  const end = buffer.lastIndexOf(10) + 1;
  return {
    lines: buffer.subarray(0, end).toString('utf8').split('\n'),
    next: offset + end,
    rewritten: false,
  };
}

// What CLI 2.1.321 records of a command run in the terminal as notes of its own rather than as prompts: a local
// command such as /context and what it printed, read as the prompts that /compact and /model still are, and what it
// says of a command it does not know, which never reaches the model (`informational`). Neither is a turn.
function localNote(raw: Record<string, unknown>) {
  const { subtype, content, uuid } = raw;
  if (raw.type !== 'system' || raw.isSidechain || typeof content !== 'string') return;
  if (typeof uuid !== 'string' || (subtype !== 'local_command' && subtype !== 'informational'))
    return;
  return {
    type: subtype === 'local_command' ? 'user' : 'system',
    ...(subtype === 'informational' ? { subtype, content } : {}),
    uuid,
    session_id: String(raw.sessionId ?? ''),
    message: { role: 'user', content },
    parent_tool_use_id: null,
    timestamp: raw.timestamp,
  } as unknown as SessionMessage;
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
  'SubagentStart',
  'SubagentStop',
  'UserPromptSubmit',
  'PermissionRequest',
  'PostToolUse',
  'PostToolUseFailure',
  'Notification',
  'Stop',
  'StopFailure',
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
  // Where the help is, which the CLI may read without asking (see `withHelpRead`).
  help?: string,
  // The memory the session shares with other projects, if it does (see shared-memory.ts).
  memory?: string,
  // The settings of the credential in use (see `credentialLaunch`).
  credential?: Record<string, unknown>,
) {
  const read = settingsPath ? JSON.parse(readFileSync(settingsPath, 'utf8')) : {};
  const settings = withSettings(
    withMemory(withHelpRead(rules ? withAutoMode(read, rules) : read, help), memory),
    credential,
  );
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
  agent_id?: unknown;
  agent_type?: unknown;
  tool_use_id?: unknown;
  tool_name?: unknown;
  tool_input?: { description?: unknown; subagent_type?: unknown };
  tool_response?: { agentId?: unknown; status?: unknown };
  hook_event_name?: unknown;
  session_id?: unknown;
  transcript_path?: unknown;
  notification_type?: unknown;
  permission_mode?: unknown;
  source?: unknown;
  background_tasks?: unknown;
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

// A background child finishing a Read must not mark a parent at its prompt as working,
// or dismiss its permission request. A child's own prompt is still answered in this terminal.
export function childActivity(
  hook: TerminalHook,
  waiting: Set<string>,
): TerminalActivity | undefined {
  if (typeof hook.agent_id !== 'string') return;
  const id = hook.agent_id;
  const activity = terminalActivity(hook);
  if (activity === 'waiting') {
    waiting.add(id);
    return 'waiting';
  }
  if ((activity === 'working' || hook.hook_event_name === 'SubagentStop') && waiting.delete(id)) {
    return waiting.size ? 'waiting' : 'working';
  }
}

// Whether a turn that ended left background tasks, each of which gives Claude another turn when it is done.
export const leavesTasks = (hook: TerminalHook) =>
  hook.hook_event_name === 'Stop' &&
  Array.isArray(hook.background_tasks) &&
  hook.background_tasks.length > 0;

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
    // Also run once the CLI has compacted the context, where it goes on with what it was doing.
    case 'SessionStart':
      return hook.source === 'compact' ? undefined : 'idle';
    case 'Stop':
    // The turn ended on an API error, as when the plan quota is used up; the CLI may go on by itself after the reset.
    case 'StopFailure':
      return 'idle';
  }
}

// The session permission mode a parent terminal hook reports, normalizing the CLI's `manual` alias to `default`.
export function terminalPermissionMode(hook: TerminalHook): PermissionMode | undefined {
  if (typeof hook.permission_mode !== 'string') return undefined;
  const raw = hook.permission_mode === 'manual' ? 'default' : hook.permission_mode;
  const parsed = permissionModeSchema.safeParse(raw);
  return parsed.success ? parsed.data : undefined;
}
