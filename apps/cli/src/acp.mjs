import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { lstatSync, mkdirSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, isAbsolute, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { MESSAGE_LIMIT, TaskList, terminalStatuses, toolPictures } from '@cc-desk-tunnel/protocol';
import { availableCommands, commandNames } from './acp-commands.mjs';
import { AcpMcps } from './acp-mcp.mjs';
import { Compactions, Speech, noticeOf } from './acp-updates.mjs';
import { Follow, catchUp, findSession, questionsOf, sameDirectory } from './agent.mjs';
import { clock, t } from './i18n.mjs';

// `ccdt acp`: Claude Code on the service as an agent of the Agent Client Protocol (agentclientprotocol.com), over
// standard input and output, for the editors and agents that speak it (Zed, JetBrains, acpx…). It is a translation of
// the service's own conversation, as the desktop client shows it: an ACP session is a session of the service, whose
// approvals and history every window shows too; whichever answers an approval first decides it.

export const ACP_VERSION = 1;

// The permission modes of a session, as an ACP client offers them to choose from.
const MODES = ['auto', 'default', 'acceptEdits', 'plan', 'bypassPermissions'];
const modeList = () =>
  MODES.map((id) => ({
    id,
    name: t(`cli:acp.mode.${id}.name`),
    description: t(`cli:acp.mode.${id}.detail`),
  }));
const modes = (current) => ({ currentModeId: current ?? 'auto', availableModes: modeList() });
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const DEFAULT = 'default';

// What a client offers to choose for a session (ACP's session config options), most used first: the model, how hard
// it reasons, and the permission mode. `models` is the account's list as Claude Code last gave it, or empty while
// none has been read; the model chosen is then the only one offered. The choices are the desktop client's.
export function sessionOptions({ mode, model, effort }, models = []) {
  const current =
    models.find((row) => row.value === (model ?? DEFAULT)) ??
    (model ? models.find((row) => row.resolvedModel === model) : undefined);
  const rows = current
    ? models
    : [
        { value: model ?? DEFAULT, displayName: model ?? t('cli:acp.default'), description: '' },
        ...models,
      ];
  const levels = current?.supportedEffortLevels ?? [];
  return [
    {
      id: 'model',
      name: t('cli:acp.model'),
      category: 'model',
      type: 'select',
      currentValue: current?.value ?? model ?? DEFAULT,
      options: rows.map((row) => ({
        value: row.value,
        name: row.displayName,
        ...(row.description ? { description: row.description } : {}),
      })),
    },
    ...(levels.length
      ? [
          {
            id: 'effort',
            name: t('cli:acp.effort'),
            category: 'thought_level',
            type: 'select',
            currentValue: effort && levels.includes(effort) ? effort : DEFAULT,
            options: [
              { value: DEFAULT, name: t('cli:acp.default') },
              ...levels.map((level) => ({
                value: level,
                name: EFFORTS.includes(level) ? t(`cli:acp.level.${level}`) : level,
              })),
            ],
          },
        ]
      : []),
    {
      id: 'mode',
      name: t('cli:acp.mode.title'),
      category: 'mode',
      type: 'select',
      currentValue: mode ?? 'auto',
      options: modeList().map(({ id, name, description }) => ({ value: id, name, description })),
    },
  ];
}

const KINDS = {
  Bash: 'execute',
  PowerShell: 'execute',
  BashOutput: 'execute',
  Read: 'read',
  NotebookRead: 'read',
  Edit: 'edit',
  MultiEdit: 'edit',
  Write: 'edit',
  NotebookEdit: 'edit',
  Grep: 'search',
  Glob: 'search',
  LS: 'search',
  ToolSearch: 'search',
  WebFetch: 'fetch',
  WebSearch: 'fetch',
  Task: 'think',
  Agent: 'think',
  EnterPlanMode: 'switch_mode',
  ExitPlanMode: 'switch_mode',
};
const isText = (type) => type === 'text.delta' || type === 'thinking.delta';
const parse = (text) => {
  try {
    const value = JSON.parse(text);
    return value && typeof value === 'object' ? value : undefined;
  } catch {
    return undefined;
  }
};
const line = (text, length = 120) => {
  const words = String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  return words.length > length ? `${words.slice(0, length)}…` : words;
};
// How a tool call is named to the client: what it does, as far as its input tells.
function toolCall(name, input) {
  const value = parse(input);
  const what =
    value?.description ??
    value?.command ??
    value?.file_path ??
    value?.path ??
    value?.pattern ??
    value?.url ??
    value?.query ??
    value?.prompt;
  return {
    ...(name ? { name } : {}),
    title: what ? `${name}: ${line(what)}` : name,
    kind: KINDS[name] ?? 'other',
    rawInput: value ?? (input ? { input } : {}),
  };
}
const text = (words) => ({ type: 'text', text: words });

// Pictures have no file on this computer yet, nor does what makes a prompt longer than a message may be: like the
// desktop client's clipboard paste, they are written into ccdt's own `pasted` folder and quoted in the message so Claude
// reads them through the execution channel (and the desktop client shows pictures as thumbnails, other files as paths
// to open); a week later they are removed on the next save. The image types are those Claude Code's Read takes as
// pictures; the desktop client saves its pastes the same way (image:save in apps/desktop/electron/main.cjs).
const IMAGE_TYPES = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
};
// The largest file written, a picture or text.
export const PASTED_LIMIT = 20 << 20;
const IMAGE_MAX_BASE64 = Math.ceil(PASTED_LIMIT / 3) * 4;
const PASTED_TTL_MS = 7 * 24 * 3600 * 1000;

const mimeOf = (value) =>
  String(value ?? '')
    .split(';')[0]
    .trim()
    .toLowerCase();

function decodeImage(data, mimeType) {
  const type = mimeOf(mimeType);
  const extension = IMAGE_TYPES[type];
  if (!extension)
    throw Object.assign(new Error(t('cli:acp.badImageType', { type: type || '?' })), {
      code: -32602,
    });
  const encoded = typeof data === 'string' ? data.replace(/\s+/g, '') : '';
  if (!encoded) throw Object.assign(new Error(t('cli:acp.emptyImage')), { code: -32602 });
  if (encoded.length > IMAGE_MAX_BASE64)
    throw Object.assign(new Error(t('cli:acp.imageTooLarge')), { code: -32602 });
  // Node decodes whatever it can of any text; what decodes and encodes back the same is base64.
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.toString('base64').replace(/=+$/, '') !== encoded.replace(/=+$/, ''))
    throw Object.assign(new Error(t('cli:acp.badImage')), { code: -32602 });
  if (bytes.length > PASTED_LIMIT)
    throw Object.assign(new Error(t('cli:acp.imageTooLarge')), { code: -32602 });
  return { bytes, extension };
}

function localImageUri(uri) {
  if (typeof uri !== 'string' || !/^file:/i.test(uri)) return null;
  try {
    const file = fileURLToPath(uri);
    if (!file || /["\r\n\0]/.test(file)) return null;
    return file;
  } catch {
    return null;
  }
}

// `name` ends the file's name, the extension with it: a picture's type, or the name of the file a text came from.
function writePasted(directory, data, name) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  const target = join(directory, `${stamp}-${randomUUID().slice(0, 6)}${name}`);
  writeFileSync(target, data, { mode: 0o600, flag: 'wx' });
  return target;
}

// The name of the file an embedded text came from, kept in the name of its copy so that what it is shows, its
// extension too; `.txt` where the address names none.
function resourceName(uri) {
  let last = '';
  try {
    last = decodeURIComponent(new URL(uri).pathname.split('/').filter(Boolean).at(-1) ?? '');
  } catch {}
  const name = last.replace(/[^\p{L}\p{N}._-]+/gu, '_').slice(-60);
  return /\.[A-Za-z0-9]{1,10}$/.test(name) ? `-${name}` : `-${name || 'prompt'}.txt`;
}
const later = (ms) => new Promise((resolve) => setTimeout(resolve, ms).unref?.());
// Tried again, from a second apart to fifteen, until it works or is no longer `wanted`; a service that will not have
// this ccdt is not asked twice.
async function retried(attempt, wanted) {
  for (let wait = 1000; wanted(); wait = Math.min(wait * 2, 15000))
    try {
      return await attempt();
    } catch (error) {
      if (error.code === 'unauthorized' || error.code === 'version_mismatch') throw error;
      await later(wait);
    }
}

const invalid = (message) => Object.assign(new Error(message), { code: -32602 });
const tooLarge = () => invalid(t('cli:acp.promptTooLarge'));
const checkDirectory = (cwd) => {
  if (typeof cwd !== 'string' || !isAbsolute(cwd)) throw invalid(t('cli:acp.badCwd'));
};

export function clearPastedImages(directory, now = Date.now()) {
  const cutoff = now - PASTED_TTL_MS;
  let names;
  try {
    names = readdirSync(directory);
  } catch {
    return;
  }
  for (const name of names) {
    const file = join(directory, name);
    try {
      const info = lstatSync(file);
      if (info.isFile() && info.mtimeMs < cutoff) unlinkSync(file);
    } catch {
      // Another ccdt process may have removed it meanwhile.
    }
  }
}

// The words of a result that is text blocks alone, as a subagent's and an MCP tool's are, which the service passes on
// as their JSON.
function blockText(output) {
  const blocks = output.startsWith('[') ? parse(output) : undefined;
  return blocks?.length &&
    blocks.every((block) => block?.type === 'text' && typeof block.text === 'string')
    ? blocks.map((block) => block.text).join('\n')
    : undefined;
}
// Tool output that holds pictures (Read on an image, a screenshot from MCP) becomes ACP image blocks instead of
// raw JSON text.
function toolResultContent(output) {
  if (!output) return undefined;
  const pictures = toolPictures(output);
  if (!pictures)
    return [{ type: 'content', content: text((blockText(output) ?? output).slice(0, 20000)) }];
  return [
    ...(pictures.text ? [{ type: 'content', content: text(pictures.text.slice(0, 20000)) }] : []),
    ...pictures.pictures.map((picture) => ({
      type: 'content',
      content: { type: 'image', mimeType: picture.type, data: picture.data },
    })),
  ];
}

// Whether a prompt holds a picture, which becomes a file on this computer.
const pictured = (blocks) =>
  Array.isArray(blocks) &&
  blocks.some(
    (block) =>
      block?.type === 'image' ||
      (block?.type === 'resource' &&
        typeof block.resource?.blob === 'string' &&
        mimeOf(block.resource.mimeType).startsWith('image/')),
  );

// What a prompt's content blocks say, as one message: text as it is, a file referred to by its address, an embedded
// one with its text, and a picture as its quoted path on this computer (written when given as base64 data), with
// `where` after it: on which computer, for a session on another. Every image block is validated before any file is
// written so a rejected prompt leaves nothing on disk.
// A message holds MESSAGE_LIMIT characters at most. Beyond it, with `saveText`, the files an editor embeds are written
// on this computer and quoted the same way, as their own files: what the user wrote stays in the message. Where that
// alone is still too long, the whole of it is, and the message says where; not one of the session's `commands`, which
// Claude Code takes only from the start of the message itself.
export function promptText(blocks = [], { saveImage, saveText, where = '', commands } = {}) {
  const list = Array.isArray(blocks) ? blocks : [];
  const parts = [];
  for (const block of list) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'text') {
      if (typeof block.text === 'string' && block.text)
        parts.push({ kind: 'text', value: block.text });
    } else if (block.type === 'resource_link') {
      if (typeof block.uri === 'string' && block.uri)
        parts.push({ kind: 'text', value: `@${block.uri}` });
    } else if (block.type === 'resource' && typeof block.resource?.text === 'string') {
      parts.push({
        kind: 'resource',
        uri: String(block.resource.uri ?? ''),
        text: block.resource.text,
      });
    } else if (block.type === 'image') {
      if (typeof block.data === 'string' && block.data.trim())
        parts.push({ kind: 'image', ...decodeImage(block.data, block.mimeType) });
      else {
        const local = localImageUri(block.uri);
        if (local) parts.push({ kind: 'text', value: `"${local}"${where}` });
        else decodeImage(block.data, block.mimeType);
      }
    } else if (
      block.type === 'resource' &&
      typeof block.resource?.blob === 'string' &&
      mimeOf(block.resource.mimeType).startsWith('image/')
    ) {
      if (block.resource.blob.trim())
        parts.push({ kind: 'image', ...decodeImage(block.resource.blob, block.resource.mimeType) });
      else {
        const local = localImageUri(block.resource.uri);
        if (local) parts.push({ kind: 'text', value: `"${local}"${where}` });
        else decodeImage(block.resource.blob, block.resource.mimeType);
      }
    }
  }
  const saved = (data, name) => {
    if (Buffer.byteLength(data) > PASTED_LIMIT) throw tooLarge();
    return `"${saveText(data, name)}"${where}`;
  };
  const words = (spill) =>
    parts
      .map((part) => {
        if (part.kind === 'text') return part.value;
        if (part.kind === 'resource')
          return spill
            ? t('cli:acp.resourceFile', {
                uri: part.uri,
                file: saved(part.text, resourceName(part.uri)),
              })
            : `@${part.uri}\n\`\`\`\n${part.text}\n\`\`\``;
        if (typeof saveImage !== 'function')
          throw Object.assign(new Error(t('cli:acp.badImage')), { code: -32603 });
        // Written once: what is written stands for the picture from then on.
        Object.assign(part, {
          kind: 'text',
          value: `"${saveImage(part.bytes, part.extension)}"${where}`,
        });
        return part.value;
      })
      .filter(Boolean)
      .join('\n')
      .trim();
  const whole = words(false);
  if (whole.length <= MESSAGE_LIMIT || typeof saveText !== 'function') return whole;
  const kept = words(true);
  if (kept.length <= MESSAGE_LIMIT) return kept;
  if (commands?.has(/^\/(\S+)/.exec(kept)?.[1]))
    throw invalid(t('cli:acp.commandTooLarge', { limit: MESSAGE_LIMIT }));
  return t('cli:acp.promptFile', { file: saved(kept, '.txt') });
}

// About how long a prompt's message is before any of it is written to a file, at most a little more: whether it may
// need to be.
export function promptLength(blocks = []) {
  let length = 0;
  for (const block of Array.isArray(blocks) ? blocks : []) {
    if (block?.type === 'text' && typeof block.text === 'string') length += block.text.length + 1;
    else if (block?.type === 'resource_link' && typeof block.uri === 'string')
      length += block.uri.length + 2;
    else if (block?.type === 'resource' && typeof block.resource?.text === 'string')
      length += String(block.resource.uri ?? '').length + block.resource.text.length + 10;
  }
  return length;
}

// What the service takes for a question and its answer (`approval.reply`).
const QUESTION_LIMIT = 2000;
const ANSWER_LIMIT = 4000;

// Claude's questions as an ACP form: a field each, one choice, several, or words of the user's own where Claude gave
// no options. None where the answers could not be told apart by question, as the service keys them.
function questionForm(questions) {
  const texts = questions.map((item) => item.question);
  if (
    !texts.length ||
    texts.some((question) => !question.trim() || question.length > QUESTION_LIMIT) ||
    new Set(texts).size < texts.length
  )
    return undefined;
  const one = questions.length === 1;
  const fields = questions.map((item, index) => {
    const choices = [...new Map(item.options.map((option) => [option.label, option])).values()].map(
      ({ label, description }) => ({
        const: label,
        title: label,
        ...(description ? { description } : {}),
      }),
    );
    const field = {
      title: item.header || t('cli:acp.question', { number: index + 1 }),
      ...(one ? {} : { description: item.question }),
    };
    return [
      `q${index}`,
      !choices.length
        ? { type: 'string', ...field, minLength: 1, maxLength: ANSWER_LIMIT }
        : item.multiSelect
          ? { type: 'array', ...field, minItems: 1, items: { anyOf: choices } }
          : { type: 'string', ...field, oneOf: choices },
    ];
  });
  return {
    message: one ? texts[0] : t('cli:acp.questions', { number: texts.length }),
    requestedSchema: {
      type: 'object',
      properties: Object.fromEntries(fields),
      required: fields.map(([key]) => key),
    },
  };
}

// The form as filled in, as the answers Claude reads, keyed by question; several choices are joined with commas, as
// `ccdt answer` takes them. None where any is missing or more than the service takes.
function answersOf(questions, content) {
  if (!content || typeof content !== 'object') return undefined;
  const answers = questions.map((item, index) => {
    const value = content[`q${index}`];
    return [item.question, Array.isArray(value) ? value.join(', ') : value];
  });
  return answers.every(
    ([, answer]) => typeof answer === 'string' && answer.trim() && answer.length <= ANSWER_LIMIT,
  )
    ? Object.fromEntries(answers)
    : undefined;
}

// Two kinds of connection to the service are held here. `service` is this computer's, one for all: its execution
// channel for the runs on it, the MCP servers the editor gives, and the list of sessions; it follows none of them.
// Each session served has its own besides, `entry.link`, for all that is said in it either way. The service has a
// connection follow one session at a time, the one last made or read over it, and sends it one page of history at a
// time: over one connection, a session made or loaded would take its events from another whose turn goes on.
export async function serveAcp(context, { input = process.stdin, output = process.stdout } = {}) {
  let service;
  // The ACP sessions served, by the service's session ID which is their ID too.
  const sessions = new Map();
  const mcps = new AcpMcps(context);
  const asked = new Map();
  // What Claude Code last said it offers in any session served, for those that have no reading of their own: the
  // account's models, and the commands.
  let capabilities;
  const models = () => capabilities?.models ?? [];
  let canElicitForm = false;
  let canNotice = false;
  let canCompaction = false;
  let nextId = 1;
  const { pastedDir } = context;
  let cleanedPasted = false;
  const write = (message) => output.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  let quiet = false;
  // Of a session the client is done with, or has loaded anew, nothing more is said.
  const notify = (served, update) => {
    if (!quiet && !served.closed)
      write({ method: 'session/update', params: { sessionId: served.id, update } });
  };
  // Takes in what `learn` learns of a session, with the client told nothing of it.
  function quietly(learn) {
    quiet = true;
    try {
      learn();
    } finally {
      quiet = false;
    }
  }
  // A request to the client, such as for permission; its answer resolves it.
  const ask = (method, params) =>
    new Promise((resolve, reject) => {
      const id = `ccdt-${nextId++}`;
      asked.set(id, { resolve, reject });
      write({ id, method, params });
    });

  // Every connection open, to let go of as the input ends; one that is made only then is let go of at once.
  const open = new Set();
  let over = false;
  const live = (made) => open.has(made);
  const connect = async (tunnel) => await hold(await context.connect(tunnel));
  async function hold(made) {
    if (over) {
      await shut(made);
      throw new Error(t('cli:acp.inputEnded'));
    }
    open.add(made);
    made.once('end', () => open.delete(made));
    return made;
  }
  function shut(made) {
    open.delete(made);
    return made.close().catch(() => {});
  }

  // This computer's connection.
  let connecting;
  let channelling;
  let returning;
  async function connected() {
    // One let go of for another with a channel: that one is this computer's from then on.
    if (!live(service)) await channelling?.catch(() => {});
    if (live(service)) return service;
    return await (connecting ??= connect()
      .then(adopt)
      .finally(() => (connecting = undefined)));
  }
  async function adopt(made) {
    made.on('message', heard);
    made.once('end', carryOn);
    service = made;
    await mcps.sync(made);
    return made;
  }
  // The execution channel open, for a run on this computer, or for Claude to reach it from a session on another. That
  // may take a connection of its own in place of this one: asked for by several sessions at once, it is done once.
  async function kept(session) {
    const made = await connected();
    if (session.device && session.device.id !== made.deviceId) return made;
    return await channel(() => context.keep(made, session), made);
  }
  async function reached() {
    const made = await connected();
    return await channel(() => context.reach(made), made);
  }
  function channel(ask, made) {
    return (channelling ??= ask()
      .then(async (after) => (after === made ? made : await adopt(await hold(after))))
      .finally(() => (channelling = undefined)));
  }
  // Lost while a turn goes on, it is made again, for Claude's commands to reach this computer; the turn itself is
  // followed over its own connection meanwhile, and ends without this one. At rest the next to need it makes it.
  function carryOn() {
    const working = () => [...sessions.values()].filter((entry) => entry.prompts);
    returning ??= retried(
      async () => {
        for (const entry of working()) await kept(stateOf(entry));
      },
      () => working().length,
    )
      .catch(() => {})
      .finally(() => (returning = undefined));
  }
  // What this computer's connection says of the sessions: one deleted, or moved to the server, where the MCP servers
  // of the editor have no part.
  function heard(message) {
    if (message.type === 'session.deleted') deleted(message.sessionId);
    else if (
      message.type === 'session.updated' &&
      message.session.device?.id === service?.serverDeviceId
    )
      void mcps.close(message.session.id).catch(() => {});
  }
  function deleted(id) {
    const entry = sessions.get(id);
    if (entry) void leave(entry);
    void mcps.close(id).catch(() => {});
  }

  // A session's own connection, made again where it was lost. The history is always read again then: it tells what came
  // meanwhile, and has the connection follow the session, which a prompt typed into a terminal does not.
  async function linked(entry) {
    if (entry.closed) throw noSession(entry.id);
    if (!entry.linking && live(entry.link)) return entry.link;
    return await (entry.linking ??= relink(entry).finally(() => (entry.linking = undefined)));
  }
  async function relink(entry) {
    const link = await connect(false);
    try {
      // Deleted while nothing told of it.
      if (!entry.closed && !link.sessions.has(entry.id)) deleted(entry.id);
      if (entry.closed) throw noSession(entry.id);
      attach(entry, link);
      const snapshot = await read(entry, (event) => translate(entry, event, true));
      if (snapshot?.session) {
        chosen(entry, snapshot.session);
        titled(entry, snapshot.session);
      }
      entry.wake?.();
      return link;
    } catch (error) {
      void shut(link);
      throw error;
    }
  }
  function attach(entry, link) {
    entry.link = link;
    link.on('message', (message) => {
      if (entry.link === link && !entry.closed) route(entry, message);
    });
  }
  // The newest page of the session's history, each event as `each` takes it, and then what has streamed since.
  async function read(entry, each) {
    entry.streaming = [];
    const snapshot = await catchUp(entry.link, entry.follow, each);
    for (const payload of entry.streaming.splice(0)) stream(entry, payload);
    return snapshot;
  }
  // The session as its own connection last said it: there the quota a turn ran out of is said before that turn fails.
  const stateOf = (entry) => entry.link.sessions.get(entry.id) ?? { id: entry.id };

  // What the service says of a session, passed on as ACP updates.
  function route(served, message) {
    const id = message.sessionId ?? message.event?.sessionId ?? message.session?.id;
    if (id !== served.id) return;
    if (message.type === 'session.deleted') deleted(id);
    else if (message.type === 'session.snapshot') served.speech.joined(true);
    else if (message.type === 'session.history.part')
      served.speech.joined(!stateOf(served).activeRun);
    else if (message.type === 'session.fragment') {
      if (served.follow.held) served.streaming.push(message.payload);
      else stream(served, message.payload);
    } else if (message.type === 'session.event') {
      // What streamed of it while the history is read is recorded whole here.
      const { type, messageId } = message.event.payload;
      if (served.follow.held && isText(type))
        served.streaming = served.streaming.filter(
          (payload) => payload.type !== type || payload.messageId !== messageId,
        );
      if (served.follow.apply(message.event)) translate(served, message.event, true);
      served.wake?.();
    } else if (message.type === 'session.updated') {
      // A choice made in a window, or by Claude entering plan mode, shows in the client too, as does a new title.
      chosen(served, message.session);
      titled(served, message.session);
      served.wake?.();
    }
  }
  function stream(served, payload) {
    if (!isText(payload.type)) return;
    served.spoke = true;
    spoken(served, payload, served.speech.fragment(payload));
  }
  function spoken(served, { type, messageId }, words) {
    if (words)
      notify(served, {
        sessionUpdate: type === 'text.delta' ? 'agent_message_chunk' : 'agent_thought_chunk',
        content: text(words),
        messageId,
      });
  }
  // The session's model, effort and mode as the service holds them; a change is told to the client.
  function chosen(served, session) {
    const before = JSON.stringify([served.mode, served.model, served.effort]);
    if (session.permissionMode && session.permissionMode !== served.mode) {
      served.mode = session.permissionMode;
      notify(served, { sessionUpdate: 'current_mode_update', currentModeId: served.mode });
    }
    if ('model' in session) served.model = session.model ?? null;
    if ('effort' in session) served.effort = session.effort ?? null;
    if (JSON.stringify([served.mode, served.model, served.effort]) !== before) offered(served);
  }
  const options = (served) => sessionOptions(served, models());
  function offered(served) {
    if (served.open)
      notify(served, { sessionUpdate: 'config_option_update', configOptions: options(served) });
  }
  // The session's title as the service holds it, Claude Code's or the user's own, told when it changes: the time that
  // comes with it changes all through a turn.
  function titled(served, session) {
    if (!served.open || !session?.title || session.title === served.title) return;
    served.title = session.title;
    notify(served, {
      sessionUpdate: 'session_info_update',
      title: session.title,
      updatedAt: session.updatedAt,
    });
  }
  // The commands the client offers after "/", told when they change: every run reads them again.
  function offerCommands(served) {
    const read = served.capabilities ?? capabilities;
    if (!served.open || !read) return;
    const commands = availableCommands(read);
    const told = JSON.stringify(commands);
    if (told === served.commands) return;
    served.commands = told;
    notify(served, { sessionUpdate: 'available_commands_update', availableCommands: commands });
  }
  // The client has the answer that names the session: it is told of it from here on.
  function opened(served) {
    served.open = true;
    titled(served, stateOf(served));
    offerCommands(served);
  }
  // Claude Code's task list is ACP's plan, given whole each time.
  function planned(served) {
    notify(served, {
      sessionUpdate: 'plan',
      entries: served.tasks.list.map((task) => ({
        content: task.content,
        priority: 'medium',
        status: task.status,
      })),
    });
  }

  // A recorded event as ACP says it. Text is passed on as it streams; of a stretch recorded whole only what the client
  // was not told is said here, as when it is replayed or came while the connection was being made again.
  function translate(served, event, live) {
    const { payload } = event;
    if (live && (isText(payload.type) || payload.type === 'tool.requested')) served.spoke = true;
    if (served.tasks.apply(payload)) planned(served);
    const compaction = served.compactions.apply(event);
    if (compaction && canCompaction) notify(served, compaction);
    switch (payload.type) {
      case 'message.user':
        if (!live)
          notify(served, {
            sessionUpdate: 'user_message_chunk',
            content: text(payload.text),
            messageId: payload.messageId,
          });
        break;
      case 'text.delta':
      case 'thinking.delta':
        spoken(served, payload, served.speech.recorded(payload));
        break;
      case 'tool.requested':
        notify(served, {
          sessionUpdate: 'tool_call',
          toolCallId: payload.toolId,
          ...toolCall(payload.name, payload.input),
          status: 'pending',
        });
        break;
      case 'tool.input': {
        const tool = served.follow.tools.get(payload.toolId);
        notify(served, {
          sessionUpdate: 'tool_call_update',
          toolCallId: payload.toolId,
          ...toolCall(tool?.name ?? '', payload.input),
        });
        break;
      }
      case 'tool.result': {
        const content = toolResultContent(payload.output);
        notify(served, {
          sessionUpdate: 'tool_call_update',
          toolCallId: payload.toolId,
          status: payload.status === 'completed' ? 'completed' : 'failed',
          ...(content ? { content } : {}),
        });
        break;
      }
      case 'approval.requested':
        if (live) void permission(served, payload.approvalId);
        break;
      case 'native.mode':
        chosen(served, { permissionMode: payload.permissionMode });
        break;
      // Said as it happens and no part of the history, as ACP has it.
      case 'native.notice': {
        const notice = live && canNotice && noticeOf(payload);
        if (notice) notify(served, notice);
        break;
      }
      case 'native.capabilities': {
        const before = JSON.stringify(models());
        served.capabilities = capabilities = payload;
        if (JSON.stringify(models()) !== before) offered(served);
        offerCommands(served);
        break;
      }
      // How full the context is, as measured after a turn: ACP's usage update, which the client shows. A loaded
      // session's replay gives the last measure too.
      case 'native.metrics':
        if (payload.usage?.costUsd != null) served.spent = payload.usage.costUsd;
        if (payload.context) {
          served.context = {
            used: Math.round(payload.context.usedTokens),
            size: Math.round(payload.context.windowTokens),
          };
          measured(served);
        }
        break;
      // What the prompt cost, which the service counts a moment after the turn ends; the last figures for it are the
      // current ones.
      case 'turn.stats':
        if (payload.messageId && payload.messageId === served.counting) {
          served.stats = payload;
          served.counted?.();
        }
        break;
      case 'run.error':
        notify(served, {
          sessionUpdate: 'agent_message_chunk',
          content: text(`\n\n[${payload.message}]`),
        });
        break;
    }
  }

  // Claude waits on a tool, a question, or its plan: the client is asked. A question is a form where the client fills
  // one in (ACP's elicitation); elsewhere, or where it cannot be one, it is said as text and the turn ends, and the next
  // prompt is the answer, as a message written in the chat is.
  async function permission(served, approvalId) {
    const approval = served.follow.pending();
    if (!approval || approval.approvalId !== approvalId) return;
    // Read from the history, it may be answered further on in the same page.
    await undefined;
    if (!served.follow.approvals.has(approvalId)) return;
    if (approval.kind === 'question') {
      const questions = questionsOf(served.follow.tools.get(approval.toolId)?.input);
      const form = canElicitForm ? questionForm(questions) : undefined;
      let filled;
      if (form)
        try {
          filled = await ask('elicitation/create', {
            sessionId: served.id,
            toolCallId: approval.toolId,
            mode: 'form',
            ...form,
            // Clients that know this extension also offer an answer of the user's own.
            _meta: { 'cognition.ai/allowOther': true },
          });
        } catch {}
      // Answered meanwhile in a window, or the turn cancelled: nothing is sent.
      if (
        form &&
        (!served.follow.approvals.has(approvalId) || served.cancelledRunId === approval.runId)
      )
        return;
      const answers =
        filled?.action === 'accept' ? answersOf(questions, filled.content) : undefined;
      if (!filled || (filled.action === 'accept' && !answers)) {
        served.question = true;
        notify(served, {
          sessionUpdate: 'agent_message_chunk',
          content: text(
            `\n\n${approval.questions
              .map(
                (item, index) =>
                  `${index + 1}. ${item.question}${item.options.length ? t('cli:acp.options', { options: item.options.join(' / ') }) : ''}`,
              )
              .join('\n')}\n\n${t('cli:acp.replyToAnswer')}`,
          ),
        });
        served.wake?.();
        return;
      }
      return await reply(served.id, approval, {
        allowed: !!answers,
        ...(answers ? { answers } : {}),
      });
    }
    const plan = approval.kind === 'plan';
    const options = plan
      ? [
          { optionId: 'auto', name: t('cli:acp.plan.auto'), kind: 'allow_once' },
          { optionId: 'acceptEdits', name: t('cli:acp.plan.acceptEdits'), kind: 'allow_once' },
          { optionId: 'default', name: t('cli:acp.plan.default'), kind: 'allow_once' },
          { optionId: 'reject', name: t('cli:acp.plan.reject'), kind: 'reject_once' },
        ]
      : [
          { optionId: 'allow', name: t('cli:acp.allow'), kind: 'allow_once' },
          { optionId: 'reject', name: t('cli:acp.reject'), kind: 'reject_once' },
        ];
    const tool = served.follow.tools.get(approval.toolId);
    let outcome;
    try {
      ({ outcome } = await ask('session/request_permission', {
        sessionId: served.id,
        toolCall: {
          toolCallId: approval.toolId,
          ...toolCall(tool?.name ?? '', tool?.input),
          status: 'pending',
          ...(plan ? { content: [{ type: 'content', content: text(approval.plan) }] } : {}),
        },
        options,
      }));
    } catch {
      return;
    }
    if (outcome?.outcome !== 'selected') return;
    // An answer that is none of those offered is no answer.
    const answer = options.find((option) => option.optionId === outcome.optionId);
    if (!answer) return;
    const allowed = answer.kind === 'allow_once';
    await reply(served.id, approval, {
      allowed,
      ...(plan && allowed ? { plan: { mode: outcome.optionId } } : {}),
    });
  }
  // The client's answer, sent over the session's connection as it is by now: it may have been loaded anew since the
  // client was asked. Answered meanwhile in a window, or the turn cancelled, nothing is sent.
  async function reply(sessionId, { runId, approvalId }, answer) {
    const entry = sessions.get(sessionId);
    if (!entry?.follow.approvals.has(approvalId)) return;
    try {
      const link = await linked(entry);
      await link.request({ type: 'approval.reply', sessionId, runId, approvalId, ...answer });
    } catch (error) {
      context.err(t('cli:acp.replyFailed', { reason: error.message }));
    }
  }

  const noSession = (id) => invalid(t('cli:acp.noSession', { id }));
  function served(sessionId) {
    const found = sessions.get(sessionId);
    if (!found) throw noSession(sessionId);
    return found;
  }
  // A session found or made by `take` over the two connections, served from then on over its own. Both are made at
  // once: reading the token alone takes half a second. Where it fails the session's own is let go of.
  async function taken(take) {
    const linking = connect(false);
    try {
      const [made, link] = await Promise.all([connected(), linking]);
      return serve(await take(made, link), link);
    } catch (error) {
      void linking.then(shut, () => {});
      throw error;
    }
  }
  function serve(session, link) {
    // Loaded again, it is served anew: only one of the two may tell the client of it.
    const before = sessions.get(session.id);
    if (before) void leave(before);
    const entry = {
      id: session.id,
      // Its connection, and the one being made in its place; whether the client is done with it, and who waits for that.
      link: undefined,
      linking: undefined,
      closed: false,
      left: undefined,
      leave: undefined,
      // The prompts not answered yet.
      prompts: 0,
      follow: new Follow(session.id),
      speech: new Speech(),
      // What streams while the history is read.
      streaming: [],
      tasks: new TaskList(),
      compactions: new Compactions(),
      question: false,
      wake: undefined,
      mode: session.permissionMode ?? 'auto',
      model: session.model ?? null,
      effort: session.effort ?? null,
      // Told to the client: before it has the session's ID, nothing is said of it.
      open: false,
      // What Claude Code last said it offers in this session, and the title and commands the client was told of.
      capabilities: undefined,
      title: undefined,
      commands: undefined,
      // The message whose figures are awaited, and those figures; what the session has cost, as a usage update says.
      counting: undefined,
      stats: undefined,
      spoke: false,
      // What the CLI last said the session has cost, and what it said before the prompt.
      spent: undefined,
      spentBefore: undefined,
      context: undefined,
      cost: undefined,
      measure: undefined,
    };
    entry.left = new Promise((resolve) => (entry.leave = resolve));
    sessions.set(session.id, entry);
    attach(entry, link);
    return entry;
  }
  // The client is done with the session, or it is deleted or loaded anew. Its connection goes, and a prompt still
  // waiting is answered; the run it started goes on, as the session stays on the service.
  async function leave(entry) {
    entry.closed = true;
    if (sessions.get(entry.id) === entry) sessions.delete(entry.id);
    entry.leave();
    await shut(entry.link);
  }

  // A choice made in the client, kept by the service for the session's next turns as a window's is. `answered`: the
  // client gets the options back in the answer to its request, not in an update besides.
  async function configure(entry, change, answered = false) {
    const next = { mode: entry.mode, model: entry.model, effort: entry.effort, ...change };
    await (
      await linked(entry)
    ).request({
      type: 'session.configure',
      sessionId: entry.id,
      permissionMode: next.mode,
      ...('model' in change ? { model: next.model } : {}),
      ...('effort' in change ? { effort: next.effort } : {}),
    });
    const modeChanged = next.mode !== entry.mode;
    Object.assign(entry, next);
    if (modeChanged)
      notify(entry, { sessionUpdate: 'current_mode_update', currentModeId: entry.mode });
    if (!answered) offered(entry);
  }

  // A session of the service served here. With `replay` the newest page of its history is told; what is earlier stays in
  // the windows. Without it that page is read for how the session stands, which is told once the client has it.
  async function reopen({ sessionId, mcpServers = [], cwd }, after, replay) {
    const entry = await taken(async (made) => {
      const session = findSession([...made.sessions.values()], sessionId);
      if (mcpServers?.length && mcps.supports(made, session)) await reached();
      return session;
    });
    try {
      const history = replay ? (learn) => learn() : quietly;
      const snapshot = await read(entry, (event, live) =>
        live ? translate(entry, event, true) : history(() => translate(entry, event, false)),
      );
      if (snapshot?.session) history(() => chosen(entry, snapshot.session));
      const made = await connected();
      if (entry.closed) throw noSession(entry.id);
      await mcps.replace(made, stateOf(entry), mcpServers, cwd ?? context.here);
    } catch (error) {
      void leave(entry);
      if (!sessions.has(entry.id)) await mcps.close(entry.id).catch(() => {});
      throw error;
    }
    after(() => {
      opened(entry);
      if (!replay) {
        if (entry.tasks.list.some((task) => task.status !== 'completed')) planned(entry);
        if (entry.context) measured(entry);
      }
      if (entry.link.adapter === 'claude-code') void costed(entry);
    });
    return { modes: modes(entry.mode), configOptions: options(entry) };
  }

  const methods = {
    initialize: (params) => {
      canElicitForm = Boolean(params?.clientCapabilities?.elicitation?.form);
      canNotice = Boolean(params?.clientCapabilities?.session?.notices);
      canCompaction = Boolean(params?.clientCapabilities?.session?.compaction);
      return {
        protocolVersion: ACP_VERSION,
        agentCapabilities: {
          loadSession: true,
          promptCapabilities: { image: true, audio: false, embeddedContext: true },
          mcpCapabilities: { http: true, sse: true },
          sessionCapabilities: { close: {}, list: {}, resume: {} },
        },
        authMethods: [],
        agentInfo: { name: 'ccdt', title: 'CC Desk Tunnel', version: context.version },
      };
    },
    async 'session/new'({ cwd, mcpServers }, after) {
      checkDirectory(cwd);
      let title;
      const entry = await taken(async (_, link) => {
        const { sessionId } = await link.request({
          type: 'session.create',
          title: (basename(cwd) || cwd).slice(0, 120),
          // The folder's name stands in until Claude Code gives the session a title.
          autoTitle: true,
          projectPath: cwd,
        });
        const session = link.sessions.get(sessionId) ?? { id: sessionId };
        title = session.title;
        const made = await kept(session);
        if (mcpServers !== undefined && (!Array.isArray(mcpServers) || mcpServers.length))
          await mcps.replace(made, session, mcpServers, cwd);
        return session;
      });
      // The folder's name is no title worth telling; the one that takes its place is.
      entry.title = title;
      // The models and the commands are what Claude Code says it offers. A new session holds them as Claude Code last
      // gave them in any session; where that gives no models they are read once, for the first session, as the desktop
      // client reads them. A run gives them again; a service that cannot read them now leaves the model chosen alone.
      await read(entry, (event, live) => translate(entry, event, live)).catch(() => {});
      if (!models().length)
        await Promise.race([
          entry.link.request({ type: 'session.status', sessionId: entry.id }).catch(() => {}),
          later(15000),
        ]);
      after(() => opened(entry));
      return {
        sessionId: entry.id,
        modes: modes(entry.mode),
        configOptions: options(entry),
      };
    },
    'session/load': (params, after) => reopen(params, after, true),
    'session/resume': (params, after) => reopen(params, after, false),
    // The sessions of this computer: their folders are the editor's own. All of them at once, as the connection holds
    // them all, so no cursor is ever given out.
    async 'session/list'({ cwd, cursor }) {
      if (cwd != null) checkDirectory(cwd);
      if (cursor != null) throw invalid(t('cli:acp.badCursor'));
      const made = await connected();
      const local = [...made.sessions.values()].filter(
        ({ device, projectPath, archivedAt }) =>
          !archivedAt &&
          (!device || device.id === made.deviceId) &&
          isAbsolute(projectPath) &&
          (cwd == null || sameDirectory(projectPath, cwd)),
      );
      return {
        sessions: local
          .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
          .map(({ id, projectPath, title, updatedAt }) => ({
            sessionId: id,
            cwd: projectPath,
            title,
            updatedAt,
          })),
      };
    },
    // The client is done with the session here; it stays on the service, as every session does.
    async 'session/close'({ sessionId }) {
      const entry = sessions.get(sessionId);
      await Promise.all([entry && leave(entry), mcps.close(sessionId)]);
      return {};
    },
    async 'session/set_mode'({ sessionId, modeId }) {
      if (!MODES.includes(modeId))
        throw invalid(t('cli:acp.noValue', { option: t('cli:acp.mode.title'), value: modeId }));
      await configure(served(sessionId), { mode: modeId });
      return {};
    },
    // A model chosen starts at its own default effort, as in the desktop client.
    async 'session/set_config_option'({ sessionId, configId, value }) {
      const entry = served(sessionId);
      const option = options(entry).find((item) => item.id === configId);
      if (!option)
        throw Object.assign(new Error(t('cli:acp.noOption', { id: configId })), { code: -32602 });
      if (!option.options.some((item) => item.value === value))
        throw Object.assign(new Error(t('cli:acp.noValue', { option: option.name, value })), {
          code: -32602,
        });
      await configure(
        entry,
        configId === 'model'
          ? { model: value === DEFAULT ? null : value, effort: null }
          : configId === 'effort'
            ? { effort: value === DEFAULT ? null : value }
            : { mode: value },
        true,
      );
      return { configOptions: options(entry) };
    },
    async 'session/prompt'({ sessionId, prompt }) {
      const entry = served(sessionId);
      entry.prompts++;
      try {
        return await Promise.race([
          prompted(entry, prompt),
          entry.left.then(() => ({ stopReason: 'cancelled' })),
        ]);
      } finally {
        entry.prompts--;
      }
    },
  };

  async function prompted(entry, prompt) {
    let link = await linked(entry);
    // A terminal of ccdt the session is open in gets the prompt as if typed there; its turn is followed from what the
    // terminal does next, as its CLI records the turn only as it ends.
    const session = stateOf(entry);
    const run = session.activeRun;
    const terminal = run?.surface === 'terminal' ? run : undefined;
    if (!terminal) await kept(session);
    // Pictures, and what a message has no room for, become files on this computer. A session on another computer, or
    // the server's, says which computer they are on, and Claude reaches this one by its name, as any of the user's
    // computers that is online.
    const away = Boolean(session.device && session.device.id !== link.deviceId);
    let where = '';
    if (away && (pictured(prompt) || promptLength(prompt) > MESSAGE_LIMIT)) {
      const made = await reached();
      const name = made.devices.find((item) => item.id === made.deviceId)?.name ?? hostname();
      where = t('cli:acp.fileOn', { name });
    }
    // The channel may have taken a while to open.
    link = await linked(entry);
    const written = [];
    const savePasted = (data, name) => {
      if (!cleanedPasted) {
        cleanedPasted = true;
        clearPastedImages(pastedDir);
      }
      const file = writePasted(pastedDir, data, name);
      written.push(file);
      return file;
    };
    let words;
    try {
      const read = entry.capabilities ?? capabilities;
      words = promptText(prompt, {
        where,
        commands: read && commandNames(read),
        saveImage: (bytes, extension) => savePasted(bytes, `.${extension}`),
        saveText: savePasted,
      });
      if (!words) throw Object.assign(new Error(t('cli:acp.noText')), { code: -32602 });
    } catch (error) {
      for (const file of written)
        try {
          unlinkSync(file);
        } catch {}
      throw error;
    }
    entry.question = false;
    entry.cancelledRunId = undefined;
    entry.stats = undefined;
    entry.spoke = false;
    entry.spentBefore = entry.spent;
    // The message's events may come before the answer to it: what is followed begins at it from the start. What was
    // learnt of the session's tools and approvals stays.
    const messageId = randomUUID();
    entry.counting = terminal ? undefined : messageId;
    entry.follow = Object.assign(new Follow(entry.id, terminal ? undefined : messageId), {
      tools: entry.follow.tools,
      approvals: entry.follow.approvals,
      seen: entry.follow.seen,
    });
    await link.request(
      terminal
        ? {
            type: 'terminal.send',
            sessionId: entry.id,
            terminalId: terminal.id,
            text: words,
            requestId: messageId,
          }
        : { type: 'message.send', sessionId: entry.id, text: words, requestId: messageId },
    );
    const stopReason = await turn(entry);
    const usage = stopReason === 'end_turn' ? await counted(entry) : undefined;
    entry.counting = undefined;
    return usage ? { stopReason, usage } : { stopReason };
  }

  // The tokens of a turn that ended, as ACP's prompt response carries them: input apart from the cache read and the
  // cache written, as the API counts them; the total is all four. The service counts a turn once the CLI has reported
  // its model requests, a moment after it ends, so the answer waits for that a while. A terminal's turn, one ended on a
  // question Claude still waits on, one with no model request, or a simulated service, has no figures to wait for. What
  // the CLI says the session has cost grows with every request it prices: a turn after which it is the same, as after
  // `/cost`, made none.
  async function counted(entry) {
    if (!entry.counting || entry.question || !entry.spoke || entry.link.adapter !== 'claude-code')
      return undefined;
    const madeNone = entry.spentBefore > 0 && entry.spent === entry.spentBefore;
    if (!entry.stats && !madeNone)
      await new Promise((resolve) => {
        const done = () => {
          clearTimeout(timer);
          entry.counted = undefined;
          resolve();
        };
        const timer = setTimeout(done, context.statsWaitMs ?? 5000);
        entry.counted = done;
      });
    const stats = entry.stats;
    if (!stats) return undefined;
    void costed(entry);
    const tokens = {
      inputTokens: Math.round(stats.inputTokens),
      outputTokens: Math.round(stats.outputTokens),
      cachedReadTokens: Math.round(stats.cacheReadTokens),
      cachedWriteTokens: Math.round(stats.cacheCreationTokens),
    };
    return {
      ...tokens,
      totalTokens: Object.values(tokens).reduce((sum, value) => sum + value, 0),
    };
  }
  // What the session has cost so far, the CLI's estimate at API prices as the service's call log sums it: given with
  // how full the context is, as ACP's usage update carries both.
  async function costed(entry) {
    try {
      const stats = await entry.link.request({ type: 'session.stats', sessionId: entry.id });
      entry.cost = Math.round(stats.costUsd * 1e6) / 1e6;
      if (entry.context) measured(entry);
    } catch {
      // The connection went: the next turn tells it.
    }
  }

  // How full the context is and what the session has cost, told when either changes: the service measures a turn more
  // than once.
  function measured(entry) {
    const update = {
      sessionUpdate: 'usage_update',
      ...entry.context,
      ...(entry.cost === undefined ? {} : { cost: { amount: entry.cost, currency: 'USD' } }),
    };
    const told = JSON.stringify(update);
    if (quiet || told === entry.measure) return;
    entry.measure = told;
    notify(entry, update);
  }

  // Until the turn ends or Claude waits on a question; the session's connection lost meanwhile is made again.
  async function turn(entry) {
    while (!entry.closed) {
      const status = entry.follow.status;
      if (entry.question) return 'end_turn';
      if (entry.follow.started && status) {
        if (status.status === 'cancelled') return 'cancelled';
        if (status.status === 'failed') {
          const error =
            entry.follow.errors.join(t('cli:next.errorSeparator')) || t('cli:next.failed');
          // This computer stays online, so the service takes the session up again, and what comes then is shown here.
          const limit = stateOf(entry).usageLimit;
          throw Object.assign(
            new Error(
              limit?.continues
                ? t('cli:acp.failedContinues', { error, at: clock(limit.resetsAt) })
                : error,
            ),
            { code: -32603 },
          );
        }
        if (terminalStatuses.has(status.status) || status.waiting === 'background')
          return 'end_turn';
        // A terminal's turn is over, or it waits for a choice made in that terminal.
        if (status.surface === 'terminal' && status.activity !== 'working') return 'end_turn';
      }
      if (!live(entry.link)) {
        await retried(
          () => linked(entry),
          () => !entry.closed,
        );
        continue;
      }
      const { link } = entry;
      await new Promise((resolve) => {
        const done = () => {
          link.off('end', done);
          resolve();
        };
        entry.wake = done;
        link.once('end', done);
      });
      entry.wake = undefined;
    }
    return 'cancelled';
  }

  async function handle(message) {
    if (message.method === undefined) {
      const waiting = asked.get(message.id);
      if (!waiting) return;
      asked.delete(message.id);
      if (message.error) waiting.reject(new Error(message.error.message));
      else waiting.resolve(message.result ?? {});
      return;
    }
    if (message.method === 'session/cancel') {
      const entry = sessions.get(message.params?.sessionId);
      const link = entry && (await linked(entry).catch(() => {}));
      if (!link) return;
      const { activeRun: run, usageLimit } = stateOf(entry);
      if (run) entry.cancelledRunId = run.id;
      if (run || usageLimit?.continues)
        await link
          .request(
            run
              ? { type: 'run.cancel', sessionId: entry.id, runId: run.id }
              : { type: 'run.continue.cancel', sessionId: entry.id },
          )
          .catch(() => {});
      return;
    }
    const method = methods[message.method];
    if (message.id === undefined) return;
    if (!method)
      return write({
        id: message.id,
        error: { code: -32601, message: t('cli:acp.unsupported', { method: message.method }) },
      });
    // What a method has to say once its answer is written: the client does not know a session before that.
    const steps = [];
    const after = (step) => steps.push(step);
    try {
      write({ id: message.id, result: (await method(message.params ?? {}, after)) ?? null });
    } catch (error) {
      write({
        id: message.id,
        error: {
          code: typeof error.code === 'number' ? error.code : -32603,
          message: error.message,
        },
      });
      return;
    }
    for (const step of steps) step();
  }

  // The client may be gone before the last of what is said to it.
  output.on('error', () => {});
  const lines = createInterface({ input });
  for await (const raw of lines) {
    if (!raw.trim()) continue;
    let message;
    try {
      message = JSON.parse(raw);
    } catch {
      write({ id: null, error: { code: -32700, message: t('cli:acp.notJson') } });
      continue;
    }
    void handle(message);
  }
  for (const waiting of asked.values()) waiting.reject(new Error(t('cli:acp.inputEnded')));
  over = true;
  await Promise.all([mcps.end(), ...[...sessions.values()].map(leave), ...[...open].map(shut)]);
  return 0;
}
