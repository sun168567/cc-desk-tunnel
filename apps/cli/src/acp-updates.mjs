import { terminalStatuses } from '@cc-desk-tunnel/protocol';
import { wordsOf } from './i18n.mjs';

// Events of a session as the updates ACP gives only to a client that says it takes them.

// Claude Code's own status, which the service records as notices by these words; none is said to the user.
const statuses = new Set(['compacting', 'null', 'status', 'requesting', 'idle']);

// What the service or Claude Code says to the user beside the conversation: the first line, then the rest.
export function noticeOf(payload) {
  if (payload.type !== 'native.notice' || statuses.has(payload.text)) return undefined;
  const words = wordsOf(payload.text).trim();
  if (!words) return undefined;
  const [title] = words.split('\n', 1);
  const description = words.slice(title.length).trim();
  return {
    sessionUpdate: 'notice',
    severity: 'info',
    title: title.trim(),
    ...(description ? { description } : {}),
  };
}

// The compactions of a session, from its events in order. Claude Code tells of one with a status, often several times
// over, and of its end with a boundary, or of the end alone; one whose turn ends without the boundary did not finish.
// The first event of each names it, so that it has the same ID when the history is replayed.
export class Compactions {
  #running;

  // The update an event makes, if any.
  apply({ sequence, runId, payload }) {
    const running = this.#running?.runId === runId ? this.#running : undefined;
    if (payload.type === 'native.notice' && payload.text === 'compacting') {
      if (running) return undefined;
      this.#running = { runId, id: `compact-${sequence}` };
      return this.#update('in_progress');
    }
    if (payload.type === 'native.compact') {
      this.#running = running ?? { runId, id: `compact-${sequence}` };
      return this.#end('completed');
    }
    if (!running) return undefined;
    if (payload.type === 'turn.stopped') return this.#end('cancelled');
    if (
      payload.type === 'run.status' &&
      (terminalStatuses.has(payload.status) || payload.waiting === 'background')
    )
      return this.#end(payload.status === 'cancelled' ? 'cancelled' : 'failed');
    return undefined;
  }

  #update(status) {
    return { sessionUpdate: 'compaction_update', compactionId: this.#running.id, status };
  }
  #end(status) {
    const update = this.#update(status);
    this.#running = undefined;
    return update;
  }
}

// Claude's words as the client was told them. They stream in fragments, and each stretch of a message is recorded whole
// once it ends: what of it the client was told already is kept until then, so that nothing is said twice, nor left out
// where the connection was lost in the middle of it.
export class Speech {
  // By message, the stretch not recorded yet: how much of it was told, and whether some was missed since.
  #stretches = new Map();
  #joined;

  // The history was read: the connection follows the session from here. The stretch under way, if any, is said again
  // `whole` so far, as the first fragment; not where a run goes on and the history came in parts, which leaves out what
  // came of it before.
  joined(whole) {
    this.#joined = { whole };
  }
  // What of a fragment to tell. After a part that is missing the rest waits for the record.
  fragment(payload) {
    const key = keyOf(payload);
    const stretch = this.#stretches.get(key) ?? { told: 0, missed: false };
    this.#stretches.set(key, stretch);
    const joined = this.#joined;
    this.#joined = undefined;
    if (joined) stretch.missed = !joined.whole;
    if (stretch.missed) return '';
    const words = joined ? payload.text.slice(stretch.told) : payload.text;
    stretch.told += words.length;
    return words;
  }
  // What of a stretch recorded whole is still to tell.
  recorded(payload) {
    const key = keyOf(payload);
    const told = this.#stretches.get(key)?.told ?? 0;
    this.#stretches.delete(key);
    return payload.text.slice(told);
  }
}
const keyOf = ({ type, messageId }) => `${type} ${messageId}`;
