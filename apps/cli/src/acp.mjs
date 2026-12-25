import { randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import { lstatSync, mkdirSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, isAbsolute, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { MESSAGE_LIMIT, TaskList, terminalStatuses, toolPictures } from '@cc-desk-tunnel/protocol';
import { availableCommands, commandNames } from './acp-commands.mjs';
import { AcpMcps } from './acp-mcp.mjs';
import { Compactions, noticeOf } from './acp-updates.mjs';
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

export async function serveAcp(context, { input = process.stdin, output = process.stdout } = {}) {
  let service;
  let connecting;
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
  const notify = (sessionId, update) => {
    if (!quiet) write({ method: 'session/update', params: { sessionId, update } });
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

  // One connection to the service for every session, with this computer's execution channel for runs on it; made
  // again after it is lost.
  async function connected(session) {
    if (service && !service.ended) return service;
    connecting ??= (async () => {
      const made = await context.connect();
      made.on('message', route);
      made.once('end', () => {
        if (service === made) service = undefined;
      });
      service = made;
      await mcps.sync(made);
      return made;
    })().finally(() => (connecting = undefined));
    const made = await connecting;
    return session ? await kept(made, session) : made;
  }
  async function kept(made, session) {
    return adopted(made, await context.keep(made, session));
  }
  // This computer's execution channel open, for Claude to reach it from a session on another computer.
  async function reached(made) {
    return adopted(made, await context.reach(made));
  }
  async function adopted(made, after) {
    if (after !== made) {
      after.on('message', route);
      service = after;
      await mcps.sync(after);
    }
    return after;
  }

  // What the service says of a session, passed on as ACP updates.
  function route(message) {
    const id = message.sessionId ?? message.event?.sessionId ?? message.session?.id;
    if (
      message.type === 'session.deleted' ||
      (message.type === 'session.updated' && message.session.device?.id === service?.serverDeviceId)
    ) {
      if (message.type === 'session.deleted') sessions.delete(id);
      void mcps.close(id).catch(() => {});
    }
    const served = id && sessions.get(id);
    if (!served) return;
    if (message.type === 'session.fragment') {
      const payload = message.payload;
      if (payload.type === 'text.delta' || payload.type === 'thinking.delta') served.spoke = true;
      if (payload.type === 'text.delta') {
        served.streamed.add(payload.messageId);
        notify(id, {
          sessionUpdate: 'agent_message_chunk',
          content: text(payload.text),
          messageId: payload.messageId,
        });
      } else if (payload.type === 'thinking.delta') {
        served.streamed.add(payload.messageId);
        notify(id, {
          sessionUpdate: 'agent_thought_chunk',
          content: text(payload.text),
          messageId: payload.messageId,
        });
      }
    } else if (message.type === 'session.event') {
      if (served.follow.apply(message.event)) translate(served, message.event, true);
      served.wake?.();
    } else if (message.type === 'session.updated') {
      // A choice made in a window, or by Claude entering plan mode, shows in the client too, as does a new title.
      chosen(served, message.session);
      titled(served, message.session);
      served.wake?.();
    }
  }
  // The session's model, effort and mode as the service holds them; a change is told to the client.
  function chosen(served, session) {
    const before = JSON.stringify([served.mode, served.model, served.effort]);
    if (session.permissionMode && session.permissionMode !== served.mode) {
      served.mode = session.permissionMode;
      notify(served.id, { sessionUpdate: 'current_mode_update', currentModeId: served.mode });
    }
    if ('model' in session) served.model = session.model ?? null;
    if ('effort' in session) served.effort = session.effort ?? null;
    if (JSON.stringify([served.mode, served.model, served.effort]) !== before) offered(served);
  }
  const options = (served) => sessionOptions(served, models());
  function offered(served) {
    if (served.open)
      notify(served.id, { sessionUpdate: 'config_option_update', configOptions: options(served) });
  }
  // The session's title as the service holds it, Claude Code's or the user's own, told when it changes: the time that
  // comes with it changes all through a turn.
  function titled(served, session) {
    if (!served.open || !session?.title || session.title === served.title) return;
    served.title = session.title;
    notify(served.id, {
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
    notify(served.id, { sessionUpdate: 'available_commands_update', availableCommands: commands });
  }
  // The client has the answer that names the session: it is told of it from here on.
  function opened(served) {
    served.open = true;
    titled(served, service?.sessions.get(served.id));
    offerCommands(served);
  }
  // Claude Code's task list is ACP's plan, given whole each time.
  function planned(served) {
    notify(served.id, {
      sessionUpdate: 'plan',
      entries: served.tasks.list.map((task) => ({
        content: task.content,
        priority: 'medium',
        status: task.status,
      })),
    });
  }

  // A recorded event as ACP says it. Text is passed on as it streams; a stretch recorded whole is said here only where
  // none of it streamed, as when it is replayed or arrived while the connection was being made again.
  function translate(served, event, live) {
    const { payload } = event;
    const id = served.id;
    if (live && ['text.delta', 'thinking.delta', 'tool.requested'].includes(payload.type))
      served.spoke = true;
    if (served.tasks.apply(payload)) planned(served);
    const compaction = served.compactions.apply(event);
    if (compaction && canCompaction) notify(id, compaction);
    switch (payload.type) {
      case 'message.user':
        if (!live)
          notify(id, {
            sessionUpdate: 'user_message_chunk',
            content: text(payload.text),
            messageId: payload.messageId,
          });
        break;
      case 'text.delta':
      case 'thinking.delta':
        if (!served.streamed.has(payload.messageId))
          notify(id, {
            sessionUpdate:
              payload.type === 'text.delta' ? 'agent_message_chunk' : 'agent_thought_chunk',
            content: text(payload.text),
            messageId: payload.messageId,
          });
        break;
      case 'tool.requested':
        notify(id, {
          sessionUpdate: 'tool_call',
          toolCallId: payload.toolId,
          ...toolCall(payload.name, payload.input),
          status: 'pending',
        });
        break;
      case 'tool.input': {
        const tool = served.follow.tools.get(payload.toolId);
        notify(id, {
          sessionUpdate: 'tool_call_update',
          toolCallId: payload.toolId,
          ...toolCall(tool?.name ?? '', payload.input),
        });
        break;
      }
      case 'tool.result': {
        const content = toolResultContent(payload.output);
        notify(id, {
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
        if (notice) notify(id, notice);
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
        notify(id, {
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
        notify(served.id, {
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
      await (
        await connected()
      )
        .request({
          type: 'approval.reply',
          sessionId: served.id,
          runId: approval.runId,
          approvalId,
          allowed: !!answers,
          ...(answers ? { answers } : {}),
        })
        .catch((error) => context.err(t('cli:acp.replyFailed', { reason: error.message })));
      return;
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
    // Answered meanwhile in a window, or the turn cancelled: nothing is sent.
    if (outcome?.outcome !== 'selected' || !served.follow.approvals.has(approvalId)) return;
    // An answer that is none of those offered is no answer.
    const answer = options.find((option) => option.optionId === outcome.optionId);
    if (!answer) return;
    const allowed = answer.kind === 'allow_once';
    await (
      await connected()
    )
      .request({
        type: 'approval.reply',
        sessionId: served.id,
        runId: approval.runId,
        approvalId,
        allowed,
        ...(plan && allowed ? { plan: { mode: outcome.optionId } } : {}),
      })
      .catch((error) => context.err(t('cli:acp.replyFailed', { reason: error.message })));
  }

  function served(sessionId) {
    const found = sessions.get(sessionId);
    if (!found)
      throw Object.assign(new Error(t('cli:acp.noSession', { id: sessionId })), { code: -32602 });
    return found;
  }
  function serve(session) {
    const entry = {
      id: session.id,
      follow: new Follow(session.id),
      streamed: new Set(),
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
    sessions.set(session.id, entry);
    return entry;
  }

  // A choice made in the client, kept by the service for the session's next turns as a window's is. `answered`: the
  // client gets the options back in the answer to its request, not in an update besides.
  async function configure(entry, change, answered = false) {
    const next = { mode: entry.mode, model: entry.model, effort: entry.effort, ...change };
    await (
      await connected()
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
      notify(entry.id, { sessionUpdate: 'current_mode_update', currentModeId: entry.mode });
    if (!answered) offered(entry);
  }

  // A session of the service served here. With `replay` the newest page of its history is told; what is earlier stays in
  // the windows. Without it that page is read for how the session stands, which is told once the client has it.
  async function reopen({ sessionId, mcpServers = [], cwd }, after, replay) {
    let made = await connected();
    const session = findSession([...made.sessions.values()], sessionId);
    if (mcpServers?.length && mcps.supports(made, session)) made = await reached(made);
    const entry = serve(session);
    const history = replay ? (learn) => learn() : quietly;
    const snapshot = await catchUp(made, entry.follow, (event, live) =>
      live ? translate(entry, event, true) : history(() => translate(entry, event, false)),
    );
    if (snapshot?.session) history(() => chosen(entry, snapshot.session));
    if (sessions.get(session.id) === entry)
      await mcps.replace(made, session, mcpServers, cwd ?? context.here);
    after(() => {
      opened(entry);
      if (!replay) {
        if (entry.tasks.list.some((task) => task.status !== 'completed')) planned(entry);
        if (entry.context) measured(entry);
      }
      if (made.adapter === 'claude-code') void costed(entry);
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
      let made = await connected();
      const response = await made.request({
        type: 'session.create',
        title: (basename(cwd) || cwd).slice(0, 120),
        // The folder's name stands in until Claude Code gives the session a title.
        autoTitle: true,
        projectPath: cwd,
      });
      const session = made.sessions.get(response.sessionId) ?? { id: response.sessionId };
      made = await kept(made, session);
      if (mcpServers !== undefined && (!Array.isArray(mcpServers) || mcpServers.length))
        await mcps.replace(made, session, mcpServers, cwd);
      const entry = serve(session);
      // The folder's name is no title worth telling; the one that takes its place is.
      entry.title = session.title;
      // The models and the commands are what Claude Code says it offers. A new session holds them as Claude Code last
      // gave them in any session; where that gives no models they are read once, for the first session, as the desktop
      // client reads them. A run gives them again; a service that cannot read them now leaves the model chosen alone.
      await catchUp(made, entry.follow, (event, live) => translate(entry, event, live)).catch(
        () => {},
      );
      if (!models().length)
        await Promise.race([
          made.request({ type: 'session.status', sessionId: session.id }).catch(() => {}),
          new Promise((resolve) => setTimeout(resolve, 15000).unref?.()),
        ]);
      after(() => opened(entry));
      return {
        sessionId: session.id,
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
        ({ device, projectPath }) =>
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
      sessions.delete(sessionId);
      await mcps.close(sessionId);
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
      let made = await connected();
      // A terminal of ccdt the session is open in gets the prompt as if typed there; its turn is followed from what the
      // terminal does next, as its CLI records the turn only as it ends.
      const run = made.sessions.get(sessionId)?.activeRun;
      const terminal = run?.surface === 'terminal' ? run : undefined;
      if (!terminal) made = await kept(made, made.sessions.get(sessionId) ?? { id: sessionId });
      // Pictures, and what a message has no room for, become files on this computer. A session on another computer, or
      // the server's, says which computer they are on, and Claude reaches this one by its name, as any of the user's
      // computers that is online.
      const device = made.sessions.get(sessionId)?.device;
      const away = Boolean(device && device.id !== made.deviceId);
      let where = '';
      const reachHere = async () => {
        if (!away || where) return;
        made = await reached(made);
        const name = made.devices.find((item) => item.id === made.deviceId)?.name ?? hostname();
        where = t('cli:acp.fileOn', { name });
      };
      if (pictured(prompt) || promptLength(prompt) > MESSAGE_LIMIT) await reachHere();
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
      entry.follow = Object.assign(new Follow(sessionId, terminal ? undefined : messageId), {
        tools: entry.follow.tools,
        approvals: entry.follow.approvals,
        seen: entry.follow.seen,
      });
      await made.request(
        terminal
          ? {
              type: 'terminal.send',
              sessionId,
              terminalId: terminal.id,
              text: words,
              requestId: messageId,
            }
          : { type: 'message.send', sessionId, text: words, requestId: messageId },
      );
      const stopReason = await turn(entry);
      const usage = stopReason === 'end_turn' ? await counted(entry) : undefined;
      entry.counting = undefined;
      return usage ? { stopReason, usage } : { stopReason };
    },
  };

  // The tokens of a turn that ended, as ACP's prompt response carries them: input apart from the cache read and the
  // cache written, as the API counts them; the total is all four. The service counts a turn once the CLI has reported
  // its model requests, a moment after it ends, so the answer waits for that a while. A terminal's turn, one ended on a
  // question Claude still waits on, one with no model request, or a simulated service, has no figures to wait for. What
  // the CLI says the session has cost grows with every request it prices: a turn after which it is the same, as after
  // `/cost`, made none.
  async function counted(entry) {
    if (!entry.counting || entry.question || !entry.spoke || service?.adapter !== 'claude-code')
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
      const stats = await service.request({ type: 'session.stats', sessionId: entry.id });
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
    notify(entry.id, update);
  }

  // Until the turn ends, Claude waits on a question, or the connection is lost and made again.
  async function turn(entry) {
    for (;;) {
      const made = service;
      const status = entry.follow.status;
      if (entry.question) return 'end_turn';
      if (entry.follow.started && status) {
        if (status.status === 'cancelled') return 'cancelled';
        if (status.status === 'failed') {
          const error =
            entry.follow.errors.join(t('cli:next.errorSeparator')) || t('cli:next.failed');
          // This connection stays, so the service takes the session up again, and what comes then is shown here.
          const limit = made?.sessions.get(entry.id)?.usageLimit;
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
      await new Promise((resolve) => {
        const done = () => {
          made?.off('end', done);
          resolve();
        };
        entry.wake = done;
        if (!made || made.ended) done();
        else made.once('end', done);
      });
      entry.wake = undefined;
      if (!service || service.ended) {
        // Made again, the run is caught up with from the newest page of its history.
        for (let wait = 1000; ; wait = Math.min(wait * 2, 15000)) {
          try {
            const again = await connected({ id: entry.id });
            await catchUp(again, entry.follow, (event) => translate(entry, event, true));
            break;
          } catch (error) {
            if (error.code === 'unauthorized' || error.code === 'version_mismatch') throw error;
            await new Promise((resolve) => setTimeout(resolve, wait));
          }
        }
      }
    }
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
      const { activeRun: run, usageLimit } = (entry && service?.sessions.get(entry.id)) ?? {};
      if (!run && usageLimit?.continues)
        await service.request({ type: 'run.continue.cancel', sessionId: entry.id }).catch(() => {});
      if (run) {
        entry.cancelledRunId = run.id;
        await service
          .request({ type: 'run.cancel', sessionId: entry.id, runId: run.id })
          .catch(() => {});
      }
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
  await Promise.all([mcps.end(), service?.close().catch(() => {})]);
  return 0;
}
