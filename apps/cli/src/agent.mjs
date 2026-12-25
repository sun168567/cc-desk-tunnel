import { randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import { terminalStatuses } from '@cc-desk-tunnel/protocol';
import { t, wordsOf } from './i18n.mjs';

// What ccdt does for programs and other agents rather than for a person at a terminal: a message sent to a session
// and its run followed until it stops for someone. Everything goes through the service's own conversation, as the
// desktop client's does: the session, its approvals and its history are the same ones every window shows.

// The exit codes of these commands, which an agent can act on without reading the text.
export const EXIT = {
  done: 0,
  error: 1,
  // Claude waits on an approval or on an answer to its question.
  needsYou: 2,
  failed: 3,
  cancelled: 4,
  connection: 5,
  // Still at work when the wait ended (`--timeout`).
  running: 6,
};

export const said = (message, code = EXIT.error) =>
  Object.assign(new Error(message), { exit: code });

// A session named by its ID or the start of it.
export function findSession(sessions, ref) {
  const key = String(ref ?? '')
    .trim()
    .toLowerCase();
  if (!key) throw said(t('cli:session.idNeeded'));
  const found = sessions.filter((session) => session.id.startsWith(key));
  if (found.length === 1) return found[0];
  throw said(
    found.length
      ? t('cli:session.ambiguous', { count: found.length, ref })
      : t('cli:session.none', { ref }),
  );
}

// The session's project directory as the desktop client records it, compared without the case on Windows.
export const sameDirectory = (a, b) => {
  const normal = (path) => resolve(path).replace(/[\\/]+$/, '');
  return process.platform === 'win32'
    ? normal(a).toLowerCase() === normal(b).toLowerCase()
    : normal(a) === normal(b);
};

// The latest page of the session's history, which also subscribes this connection to what follows. A page too long
// for one frame comes in parts, each asked for in turn.
export function subscribe(service, sessionId) {
  const requestId = randomUUID();
  return new Promise((resolve, reject) => {
    let parts = '';
    const finish = (error, snapshot) => {
      service.off('message', listen);
      service.off('end', ended);
      if (error) reject(error);
      else resolve(snapshot);
    };
    const ended = () => finish(said(t('cli:connection.closed'), EXIT.connection));
    const listen = (message) => {
      if (message.requestId !== requestId) return;
      if (message.type === 'session.snapshot') finish(undefined, message);
      else if (message.type === 'session.history.part') {
        parts += message.data;
        service.send({ type: 'session.history.next', requestId });
        if (message.last)
          finish(
            undefined,
            JSON.parse(parts).find((part) => part.type === 'session.snapshot'),
          );
      } else if (message.type === 'response' && !message.ok)
        finish(
          said(
            wordsOf(
              message.phrase ?? message.message ?? t('cli:session.readFailed'),
              message.message,
            ),
          ),
        );
    };
    service.on('message', listen);
    service.once('end', ended);
    service.send({ type: 'session.subscribe', requestId, sessionId });
  });
}

// The newest page of the session's history, read for `follow`. Events that come meanwhile, which may be newer than
// some on the page or among them, wait for it and are applied after it, in order. `each(event, live)` is told of
// every event new to `follow`: `live` for one that came while the page was read.
export async function catchUp(service, follow, each = () => {}) {
  follow.held = [];
  let snapshot, held;
  try {
    snapshot = await subscribe(service, follow.sessionId);
  } finally {
    held = follow.held;
    follow.held = undefined;
  }
  for (const event of snapshot?.events ?? []) if (follow.apply(event)) each(event, false);
  for (const event of held) if (follow.apply(event)) each(event, true);
  return snapshot;
}

const QUESTION = 'AskUserQuestion';
const PLAN = 'ExitPlanMode';
const parse = (text) => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};
// The questions of an AskUserQuestion call as Claude wrote them: each with its short header, whether several choices
// may be made, and the options with what each means.
export function questionsOf(input) {
  const questions = parse(input)?.questions;
  return (Array.isArray(questions) ? questions : []).map((item) => ({
    question: typeof item?.question === 'string' ? item.question : '',
    header: typeof item?.header === 'string' ? item.header : '',
    multiSelect: !!item?.multiSelect,
    options: (Array.isArray(item?.options) ? item.options : [])
      .filter((option) => typeof option?.label === 'string')
      .map((option) => ({
        label: option.label,
        description: typeof option.description === 'string' ? option.description : '',
      })),
  }));
}

// What Claude asks to be allowed, as a program can read it.
function described(approval, tools) {
  const tool = tools.get(approval.toolId) ?? { name: '', input: '' };
  if (tool.name === QUESTION)
    return {
      kind: 'question',
      questions: questionsOf(tool.input).map(({ question, options, multiSelect }) => ({
        question,
        options: options.map((option) => option.label),
        multiSelect,
      })),
    };
  if (tool.name === PLAN) return { kind: 'plan', plan: parse(tool.input)?.plan ?? tool.input };
  return {
    kind: 'tool',
    tool: tool.name,
    input: parse(tool.input) ?? tool.input,
    ...(approval.reason ? { reason: approval.reason } : {}),
    ...(approval.safetyCheck ? { safetyCheck: true } : {}),
  };
}

// Until the terminal of ccdt a session is open in took up what was typed into it at rest, so that a wait begun then
// follows that turn and not the one before; or a while has passed. Its CLI records the turn only as it ends.
export function takenUp(service, sessionId, ms = 10000) {
  return new Promise((resolve) => {
    const busy = () => service.sessions.get(sessionId)?.activeRun?.activity !== 'idle';
    const done = () => {
      clearTimeout(timer);
      service.off('message', check);
      service.off('end', done);
      resolve();
    };
    const check = () => busy() && done();
    const timer = setTimeout(done, ms);
    service.on('message', check);
    service.once('end', done);
    check();
  });
}

// The state of one session's run as its events tell it, from the user message `since` on (or the latest one).
export class Follow {
  constructor(sessionId, since) {
    this.sessionId = sessionId;
    this.since = since;
    this.started = !since;
    this.seen = 0;
    this.texts = new Map();
    this.tools = new Map();
    this.approvals = new Map();
    // Requests answered from here, which their events may still show as waiting.
    this.answered = new Set();
    this.status = undefined;
    this.runId = undefined;
    this.errors = [];
  }
  apply(event) {
    if (event.sessionId !== this.sessionId) return false;
    if (this.held) return (this.held.push(event), false);
    if (event.sequence <= this.seen) return false;
    this.seen = event.sequence;
    const payload = event.payload;
    switch (payload.type) {
      case 'message.user':
        // Without a message of its own, what is followed begins at the latest one.
        if (!this.since || (!this.started && payload.messageId === this.since)) {
          this.started = true;
          this.texts.clear();
          this.errors = [];
        }
        break;
      case 'text.delta':
        if (this.started)
          this.texts.set(
            payload.messageId,
            (this.texts.get(payload.messageId) ?? '') + payload.text,
          );
        break;
      case 'tool.requested':
        this.tools.set(payload.toolId, { name: payload.name, input: payload.input });
        break;
      case 'tool.input': {
        const tool = this.tools.get(payload.toolId);
        if (tool) tool.input = payload.input;
        break;
      }
      case 'approval.requested':
        if (!this.answered.has(payload.approvalId))
          this.approvals.set(payload.approvalId, { ...payload, runId: event.runId });
        break;
      // Someone stopped its countdown: it waits for an answer as long as it takes.
      case 'approval.held': {
        const approval = this.approvals.get(payload.approvalId);
        if (approval) delete approval.deadline;
        break;
      }
      case 'approval.resolved':
        this.approvals.delete(payload.approvalId);
        break;
      case 'run.status':
        this.status = payload;
        this.runId = event.runId;
        if (terminalStatuses.has(payload.status)) this.approvals.clear();
        break;
      case 'run.error':
        if (this.started) this.errors.push(payload.message);
        break;
    }
    return true;
  }
  // The approval Claude waits on, with what a program needs to answer it.
  pending() {
    const approval = [...this.approvals.values()].at(-1);
    return approval && { ...approval, ...described(approval, this.tools) };
  }
  // Claude's last words since the message followed.
  reply() {
    return (
      [...this.texts.values()]
        .filter((text) => text.trim())
        .at(-1)
        ?.trim() ?? ''
    );
  }
  // Where the run stopped for someone or ended, or undefined while it goes on. `activeRun` is the session's as the
  // service last said it, which tells a run that ended from one whose end is not in the page read.
  stopped(activeRun) {
    if (!this.started) return undefined;
    const status = this.status;
    if (activeRun === null && (!status || !terminalStatuses.has(status.status)))
      return { state: 'completed' };
    if (!status) return undefined;
    if (terminalStatuses.has(status.status)) return { state: status.status };
    // A terminal of ccdt: Claude has said what it had to, or the terminal waits for a choice made there.
    if (status.surface === 'terminal')
      return status.activity === 'idle'
        ? { state: 'completed' }
        : status.activity === 'waiting'
          ? { state: 'awaiting_terminal' }
          : undefined;
    if (status.status === 'awaiting_approval') {
      const approval = this.pending();
      if (approval)
        return {
          state: approval.kind === 'question' ? 'awaiting_answer' : 'awaiting_approval',
          approval,
        };
    }
    if (status.status === 'running' && status.waiting === 'background')
      return { state: 'background' };
    return undefined;
  }
  result(stop) {
    const approval =
      stop.approval &&
      (({ approvalId: _a, toolId: _t, runId: _r, type: _y, ...rest }) => rest)(stop.approval);
    return {
      session_id: this.sessionId,
      state: stop.state,
      // A terminal waiting for a choice has not recorded its turn yet: what was said is of the turn before.
      result: stop.state === 'awaiting_terminal' ? '' : this.reply(),
      is_error: stop.state === 'failed',
      ...(approval ? { approval } : {}),
      ...(this.errors.length ? { errors: this.errors } : {}),
    };
  }
}

export const exitOf = (state) =>
  ({
    completed: EXIT.done,
    background: EXIT.done,
    awaiting_approval: EXIT.needsYou,
    awaiting_answer: EXIT.needsYou,
    awaiting_terminal: EXIT.needsYou,
    failed: EXIT.failed,
    cancelled: EXIT.cancelled,
    queue_paused: EXIT.cancelled,
    withdrawn: EXIT.cancelled,
    running: EXIT.running,
  })[state] ?? EXIT.error;

// Follows a session's run until it stops for someone or ends, or `timeoutMs` passes. `follow` carries what was learnt
// over a lost connection: the caller signs in again and calls this once more with it. `past` is a stop already known,
// such as background tasks running when the wait began, which is waited past to the next one. `onEvent` sees every
// event and fragment as it arrives, for output that streams. `queued`: the message followed was put in the session's
// queue, and may wait there behind a pause or be taken out of it before it goes.
export async function follow(service, follow, { deadline, past, onEvent, queued } = {}) {
  const stop = () => {
    const session = service.sessions.get(follow.sessionId);
    const found = follow.stopped(session?.activeRun ?? null);
    if (found && found.state !== past) return found;
    if (queued && !follow.started && session?.queued?.paused) return { state: 'queue_paused' };
  };
  // Nothing waits in the queue and nothing runs, yet the message never went.
  const gone = () => {
    const session = service.sessions.get(follow.sessionId);
    return queued && !follow.started && !session?.queued && !session?.activeRun;
  };
  let wake;
  // The session as the service said it anew, which may come in the same read as the page and is newer than the page's.
  let updated = false;
  const read = async (each) => {
    updated = false;
    const snapshot = await catchUp(service, follow, each);
    if (snapshot?.session && !updated) service.sessions.set(snapshot.session.id, snapshot.session);
  };
  const listen = (message) => {
    if (message.type === 'session.event' && message.event.sessionId === follow.sessionId) {
      if (follow.apply(message.event)) onEvent?.(message.event.payload, false);
      wake?.();
    } else if (message.type === 'session.fragment' && message.sessionId === follow.sessionId)
      onEvent?.(message.payload, true);
    else if (message.type === 'session.updated' && message.session.id === follow.sessionId) {
      updated = true;
      wake?.();
    }
  };
  service.on('message', listen);
  try {
    await read((event, live) => {
      if (live) onEvent?.(event.payload, false);
    });
    // Whether what looks gone was read again from the start, where the message may be under way after all.
    let checked = false;
    for (;;) {
      const found = stop();
      if (found) return found;
      if (gone()) {
        if (checked) return { state: 'withdrawn' };
        checked = true;
        await read((event) => onEvent?.(event.payload, false));
        continue;
      }
      checked = false;
      if (deadline !== undefined && Date.now() >= deadline) return { state: 'running' };
      await new Promise((resolve, reject) => {
        const timer =
          deadline === undefined
            ? undefined
            : setTimeout(resolve, Math.max(0, deadline - Date.now()));
        const ended = () => reject(said(t('cli:connection.closed'), EXIT.connection));
        wake = () => {
          clearTimeout(timer);
          service.off('end', ended);
          resolve();
        };
        service.once('end', ended);
        if (service.ended) ended();
      });
      wake = undefined;
    }
  } finally {
    service.off('message', listen);
  }
}
