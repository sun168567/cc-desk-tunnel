import type { SDKUserMessage, SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import type { EventPayload } from '@cc-desk-tunnel/protocol';
import { phrase } from '@cc-desk-tunnel/i18n';
import { DomainError } from './errors.ts';

// This is only the SDK's input transport. Claude Code owns scheduling and merging turns: a message sent while Claude
// works waits in the CLI's queue and goes with Claude's next request of the turn, after the tool running now; it says
// so with a `command_lifecycle` frame that names the message.
export class NativeInput {
  private messages: { id: string; text: string }[] = [];
  // `held`: the CLI said it queued the message and has not taken it; `withdrawing`: asked to drop it.
  private outstanding = new Map<
    string,
    { text: string; delivered: boolean; received: boolean; held?: boolean; withdrawing?: boolean }
  >();
  private wake?: () => void;
  private ended = false;
  // The CLI tells when it takes each message (`command_lifecycle`): one it has not said it took, Claude does not have.
  private told = false;
  private accepting = true;
  private sessionId: string;
  private emit: (event: EventPayload) => void;
  // Asks the running CLI to drop a message it holds and has not taken; true when it did. Set while the CLI runs.
  recall?: (id: string) => Promise<boolean>;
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
    this.outstanding.set(id, { text, delivered: false, received: false });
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
  private receive(id: string) {
    const pending = this.outstanding.get(id);
    if (!pending || pending.received) return;
    pending.received = true;
    this.emit({ type: 'message.delivery', messageId: id, status: 'received' });
  }
  observe(message: SDKMessage) {
    // Taken into a request of Claude's (`started`), or dropped by the CLI without anyone withdrawing it.
    const lifecycle = message as { type: string; command_uuid?: string; state?: string };
    if (lifecycle.type === 'command_lifecycle') {
      const id = lifecycle.command_uuid;
      const pending = id ? this.outstanding.get(id) : undefined;
      this.told = true;
      if (!id || !pending) return;
      if (lifecycle.state === 'queued') pending.held = true;
      if (lifecycle.state === 'started') this.receive(id);
      // A withdrawal is answered once the CLI has dropped the message: that settles it, not the drop.
      if (lifecycle.state === 'cancelled' && !pending.received && !pending.withdrawing) {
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
    if (!pending || pending.received || this.ended) return false;
    const waiting = this.messages.findIndex((message) => message.id === id);
    if (waiting >= 0) this.messages.splice(waiting, 1);
    else {
      pending.withdrawing = true;
      const dropped = await this.recall?.(id).catch(() => false);
      pending.withdrawing = false;
      if (!dropped) return false;
    }
    if (this.outstanding.get(id) !== pending) return false;
    this.outstanding.delete(id);
    this.emit({ type: 'message.delivery', messageId: id, status: 'withdrawn' });
    return true;
  }
  // On a stop, the messages Claude has not taken yet, which the CLI would still run after it: they go with the next
  // run, and are no longer this one's to settle. Only those known not to have reached Claude: never written to the
  // CLI, or not taken by a CLI that tells what it takes. Of a CLI that tells nothing, one written may have reached
  // Claude, and stays unconfirmed.
  carry() {
    const kept = [...this.outstanding].flatMap(([id, pending]) =>
      pending.received || (pending.delivered && !pending.held && !this.told)
        ? []
        : [{ id, text: pending.text }],
    );
    for (const { id } of kept) this.outstanding.delete(id);
    this.messages = this.messages.filter((message) => this.outstanding.has(message.id));
    return kept;
  }
  // `waiting` says background tasks are still alive in the CLI; the turn their completion starts is yet to come.
  endTurn(result: Extract<SDKMessage, { type: 'result' }>, waiting = false) {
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
  close() {
    if (this.ended) return;
    this.accepting = false;
    this.ended = true;
    this.recall = undefined;
    this.wake?.();
    this.messages = [];
    for (const [messageId, pending] of this.outstanding) {
      if (!pending.received)
        this.emit({
          type: 'message.delivery',
          messageId,
          status: pending.delivered ? 'unconfirmed' : 'not_sent',
        });
    }
    this.outstanding.clear();
  }
}
