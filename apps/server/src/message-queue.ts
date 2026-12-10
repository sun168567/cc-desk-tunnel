import { QUEUE_ITEM_LIMIT, QUEUE_TEXT_LIMIT } from '@cc-desk-tunnel/protocol';
import type { Command, MessageQueue, QueueItem } from '@cc-desk-tunnel/protocol';
import { phrase } from '@cc-desk-tunnel/i18n';
import { DomainError } from './errors.ts';
import type { SessionStore } from './store.ts';

type QueueCommand = Extract<Command, { type: `queue.${string}` }>;
type Submit = (item: QueueItem) => void;

function add(queue: MessageQueue, item: QueueItem) {
  const items = [...queue.items, item];
  if (
    items.length > QUEUE_ITEM_LIMIT ||
    items.reduce((sum, entry) => sum + (entry.text?.length ?? 0), 0) > QUEUE_TEXT_LIMIT
  )
    throw new DomainError('queue_full', phrase('service:queue.full'));
  return { ...queue, items };
}
function gone() {
  return new DomainError('queue_item_gone', phrase('service:queue.gone'));
}
function remove(queue: MessageQueue, id: string) {
  const items = queue.items.filter((item) => item.id !== id);
  if (items.length === queue.items.length) throw gone();
  return { paused: queue.paused && items.length > 0, items };
}
function move(queue: MessageQueue, id: string, index: number) {
  const item = queue.items.find((entry) => entry.id === id);
  if (!item) throw gone();
  const items = queue.items.filter((entry) => entry.id !== id);
  items.splice(index, 0, item);
  return { ...queue, items };
}

export class MessageQueues {
  private store: SessionStore;
  private publish: (sessionId: string, queue: MessageQueue) => void;
  constructor(store: SessionStore, publish: (sessionId: string, queue: MessageQueue) => void) {
    this.store = store;
    this.publish = publish;
  }
  private save(sessionId: string, queue: MessageQueue) {
    this.store.saveQueue(sessionId, queue);
    this.publish(sessionId, queue);
  }
  // What the queue cannot send pauses it, first in line; what the user sends now and cannot go stays as it was.
  private deliver(
    sessionId: string,
    queue: MessageQueue,
    item: QueueItem,
    submit: Submit,
    now = false,
  ) {
    const remaining = queue.items.length ? remove(queue, item.id) : queue;
    if (remaining !== queue) this.save(sessionId, remaining);
    try {
      submit(item);
    } catch (error) {
      this.save(sessionId, now ? queue : { paused: true, items: [item, ...remaining.items] });
      if (!(error instanceof DomainError)) throw error;
      return error;
    }
  }
  next(sessionId: string, submit: Submit) {
    const queue = this.store.queue(sessionId);
    const item = queue.items[0];
    if (queue.paused || !item) return;
    return this.deliver(sessionId, queue, item, submit);
  }
  pause(sessionId: string) {
    const queue = this.store.queue(sessionId);
    if (queue.items.length && !queue.paused) this.save(sessionId, { ...queue, paused: true });
  }
  command(command: QueueCommand, available: 'idle' | 'busy' | 'terminal', submit: Submit) {
    const { sessionId } = command;
    const queue = this.store.queue(sessionId);
    switch (command.type) {
      case 'queue.add': {
        const { itemId: id, scenario, text, compact } = command;
        if (queue.items.some((item) => item.id === id) || this.store.userMessage(sessionId, id))
          return;
        const item = { id, scenario, text, compact };
        if (available === 'idle' && !queue.paused && !queue.items.length) {
          // Even if delivery fails, the paused queue now owns the draft and acknowledges the add.
          this.deliver(sessionId, queue, item, submit);
          return;
        }
        this.save(sessionId, add(queue, item));
        break;
      }
      case 'queue.remove':
        this.save(sessionId, remove(queue, command.itemId));
        return;
      case 'queue.move':
        this.save(sessionId, move(queue, command.itemId, command.index));
        return;
      case 'queue.send': {
        const item = queue.items.find((entry) => entry.id === command.itemId);
        if (!item) throw gone();
        if (item.compact) throw new DomainError('queue_compact', phrase('service:queue.compact'));
        if (available === 'terminal')
          throw new DomainError('native_busy', phrase('service:session.inCcdt'));
        const error = this.deliver(sessionId, queue, item, submit, true);
        if (error) throw error;
        return;
      }
      case 'queue.resume':
        if (queue.paused) this.save(sessionId, { ...queue, paused: false });
        break;
    }
    if (available === 'idle') {
      const error = this.next(sessionId, submit);
      if (error && command.type === 'queue.resume') throw error;
    }
  }
}
