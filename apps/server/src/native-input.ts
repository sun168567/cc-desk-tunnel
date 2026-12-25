import type { SDKUserMessage, SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import type { EventPayload } from '@cc-desk-tunnel/protocol';
import { phrase } from '@cc-desk-tunnel/i18n';
import { DomainError } from './errors.ts';

// This is only the SDK's input transport. Claude Code owns scheduling and merging turns: a message sent while Claude
// works waits in the CLI's queue until Claude's next request of the turn, and the CLI says when it takes it
// (`command_lifecycle`, `started`), which is when it takes effect.
export class NativeInput {
  private messages: { id: string; text: string }[] = [];
  private outstanding = new Map<
    string,
    { delivered: boolean; received: boolean; withdrawing?: (dropped: boolean) => void }
  >();
  private wake?: () => void;
  private ended = false;
  // The CLI tells when it takes each message: one it has not said it took, Claude never had.
  private told = false;
  // Asks the running CLI to drop a message it holds and has not taken; true when it did. Set while the CLI runs.
  recall?: (id: string) => Promise<boolean>;
  private accepting = true;
  private sessionId: string;
  private emit: (event: EventPayload) => void;
  constructor(sessionId: string, emit: (event: EventPayload) => void) {
    this.sessionId = sessionId;
    this.emit = emit;
  }

  assertWritable() {
    if (!this.accepting) throw new DomainError('run_finishing', phrase('service:run.finishing'));
    if (this.outstanding.size >= 32)
      throw new DomainError('input_busy', phrase('service:run.inputBusy'));
  }
  submit(id: string, text: string) {
    this.assertWritable();
    this.outstanding.set(id, { delivered: false, received: false });
    this.messages.push({ id, text });
    this.emit({ type: 'message.delivery', messageId: id, status: 'submitted' });
    this.wake?.();
  }
  async *stream(): AsyncGenerator<SDKUserMessage> {
    while (!this.ended) {
      const message = this.messages.shift();
      if (!message) {
        await new Promise<void>((resolve) => {
          this.wake = resolve;
        });
        continue;
      }
      this.outstanding.get(message.id)!.delivered = true;
      this.emit({ type: 'message.delivery', messageId: message.id, status: 'queued' });
      yield {
        type: 'user',
        uuid: message.id as SDKUserMessage['uuid'],
        message: { role: 'user', content: message.text },
        parent_tool_use_id: null,
        session_id: this.sessionId,
        origin: { kind: 'human' },
      };
    }
  }
  private receive(id: string, here = false) {
    const pending = this.outstanding.get(id);
    if (!pending || pending.received) return;
    pending.received = true;
    pending.withdrawing?.(false);
    this.emit({
      type: 'message.delivery',
      messageId: id,
      status: 'received',
      ...(here ? { here: true as const } : {}),
    });
  }
  observe(message: SDKMessage) {
    const lifecycle = message as { type: string; command_uuid?: string; state?: string };
    if (lifecycle.type === 'command_lifecycle') {
      this.told = true;
      const id = lifecycle.command_uuid;
      const pending = id ? this.outstanding.get(id) : undefined;
      if (!id || !pending) return;
      if (lifecycle.state === 'started') this.receive(id, true);
      if (lifecycle.state === 'cancelled' && !pending.received) {
        // The cancellation can precede, or outlive, the control reply.
        if (pending.withdrawing) return pending.withdrawing(true);
        this.outstanding.delete(id);
        this.emit({ type: 'message.delivery', messageId: id, status: 'not_sent' });
      }
      return;
    }
    if (
      !['stream_event', 'assistant', 'result'].includes(message.type) ||
      ('parent_tool_use_id' in message && message.parent_tool_use_id)
    )
      return;
    const echoed = message as { user_message_uuid?: string; user_message_uuids?: string[] };
    const ids =
      echoed.user_message_uuids ?? (echoed.user_message_uuid ? [echoed.user_message_uuid] : []);
    for (const id of ids) {
      this.receive(id);
      if (message.type === 'result') this.outstanding.delete(id);
    }
  }
  // Takes back a message Claude has not taken yet, as the CLI lets the user do with the ones it queued; false once
  // Claude has it, or the run no longer does.
  async withdraw(id: string) {
    const pending = this.outstanding.get(id);
    if (!pending || pending.received || pending.withdrawing || this.ended) return false;
    const waiting = this.messages.findIndex((message) => message.id === id);
    if (waiting >= 0) this.messages.splice(waiting, 1);
    else {
      if (!this.recall) return false;
      const recall = this.recall;
      try {
        const dropped = await new Promise<boolean>((resolve) => {
          pending.withdrawing = resolve;
          void recall(id).then(resolve, () => resolve(false));
        });
        if (!dropped || pending.received) return false;
      } finally {
        pending.withdrawing = undefined;
      }
    }
    if (this.outstanding.get(id) !== pending) return false;
    this.outstanding.delete(id);
    this.emit({ type: 'message.delivery', messageId: id, status: 'withdrawn' });
    return true;
  }
  // Messages sent while Claude worked that it has not taken: after a stop the CLI runs them, as a turn of their own.
  get untaken() {
    return [...this.outstanding].flatMap(([id, message]) => (message.received ? [] : [id]));
  }
  get pending() {
    return this.untaken.length > 0;
  }
  // `waiting` says background tasks are still alive in the CLI; the turn their completion starts is yet to come.
  endTurn(result: Extract<SDKMessage, { type: 'result' }>, waiting = false, stopped = false) {
    // A turn the user stopped with messages still to take goes on with them, as the CLI does.
    if (stopped && this.told && this.pending) return false;
    // Seal synchronously before post-turn metrics, so new inputs cannot be lost in cleanup.
    if (result.is_error || (!this.outstanding.size && !(result.queued_turn_count ?? 0))) {
      if (waiting && !result.is_error) return false;
      this.accepting = false;
      return true;
    }
    if (
      !result.user_message_uuid &&
      !result.user_message_uuids &&
      !(result.queued_turn_count ?? 0)
    ) {
      this.accepting = false; // An older producer cannot confirm individual sends; never invent a receipt.
      return true;
    }
    return false;
  }
  // Takes nothing more and hands the CLI nothing more. The CLI's input stays open, for it to be told to stop.
  seal() {
    this.accepting = false;
    this.messages = [];
  }
  close() {
    if (this.ended) return;
    this.seal();
    this.ended = true;
    this.recall = undefined;
    this.wake?.();
    // Of a CLI that tells what it takes, one it did not take was not sent; only another may have had it.
    for (const [messageId, pending] of this.outstanding) {
      pending.withdrawing?.(false);
      if (!pending.received)
        this.emit({
          type: 'message.delivery',
          messageId,
          status: pending.delivered && !this.told ? 'unconfirmed' : 'not_sent',
        });
    }
    this.outstanding.clear();
  }
}
