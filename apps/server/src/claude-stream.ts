import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { phrase } from '@cc-desk-tunnel/i18n';
import { permissionModeSchema } from '@cc-desk-tunnel/protocol';
import type { Effort, EventPayload, PermissionMode } from '@cc-desk-tunnel/protocol';

const jsonObject = z.record(z.string(), z.unknown());
// What a local command printed, for the page's Markdown. /context prints Markdown of its own; /usage and the like
// print lines laid out in columns, whose dollar amounts would be taken for formulas and whose line breaks would be
// lost: those are kept as they are, in a block of plain text.
export function printed(output: string) {
  const text = output.replace(/\u001b\[[\d;]*m/g, '').trimEnd();
  if (/^\s*(#|\|)/m.test(text)) return text;
  const fence = '`'.repeat(
    Math.max(3, ...[...text.matchAll(/`+/g)].map(([run]) => run.length + 1)),
  );
  return `${fence}text\n${text}\n${fence}`;
}
// Behind a gateway, a CLI in auto mode tells of how its classifier is billed on every turn. In a terminal the user
// acknowledges it and it rests a day; a CLI the service runs has no one to acknowledge it, so it is shown once a day.
const DAILY = /^We're changing auto mode to no longer charge for classifier requests/;
const DAY_MS = 86_400_000;
let dailyShownAt = -Infinity;
export function shownToday(text: string, now = Date.now()) {
  if (!DAILY.test(text)) return false;
  if (now - dailyShownAt < DAY_MS) return true;
  dailyShownAt = now;
  return false;
}
export type NativeTool = {
  id: string;
  name: string;
  input: Record<string, unknown>;
  finished: boolean;
  denied?: boolean;
};
export class ClaudeStream {
  emit: (event: EventPayload) => void;
  tools = new Map<string, NativeTool>();
  messageId = randomUUID();
  streamed = false;
  thinkingStreamed = false;
  // A model request began in this turn. A turn without one is a local command's: its answer is what it printed.
  requested = false;
  // Model requests seen since the counter was last cleared; the service waits for as many call-log records.
  requests = 0;
  result: { failed: boolean; text: string } | null = null;
  // The user stopped the turn under way: the CLI ends it as an error, which is no failure of the run.
  stopping = false;
  blocks = new Map<number, string>();
  requestedPermissionMode?: PermissionMode;
  requestedEffort?: Effort | null;
  // The mode the CLI last said it works in. It says so again in a status message whenever it changes during the run:
  // Claude entered plan mode, or a plan was approved in a mode chosen for it.
  mode?: string;
  constructor(
    emit: (event: EventPayload) => void,
    permissionMode?: PermissionMode,
    effort?: Effort | null,
  ) {
    this.emit = emit;
    this.requestedPermissionMode = permissionMode;
    this.requestedEffort = effort;
  }
  tool(name: string, input: Record<string, unknown>, id: string = randomUUID()): NativeTool {
    const sameId = this.tools.get(id);
    if (sameId) {
      sameId.input = input;
      this.emit({ type: 'tool.input', toolId: id, input: JSON.stringify(input, null, 2) });
      return sameId;
    }
    const tool = { id, name, input, finished: false };
    this.tools.set(id, tool);
    this.emit({
      type: 'tool.requested',
      toolId: id,
      name,
      input: JSON.stringify(input, null, 2),
      target: 'Linux',
    });
    return tool;
  }
  accept(value: unknown) {
    const message = jsonObject.parse(value);
    // Child output belongs to the CLI's subagent transcript. Preserve the parent-side
    // approval lifecycle: canUseTool creates the call here even for a child's permission prompt.
    const child = !!(message.parent_tool_use_id || message.agent_id);
    if (child && ['assistant', 'stream_event', 'tool_progress'].includes(String(message.type)))
      return;
    if (message.type === 'system') {
      if (
        (message.subtype === 'init' || message.subtype === 'status') &&
        typeof message.permissionMode === 'string' &&
        message.permissionMode !== this.mode
      ) {
        const known = permissionModeSchema.safeParse(message.permissionMode);
        // The first word of it is what the run was started in, which the session has already.
        if (this.mode !== undefined && known.success)
          this.emit({ type: 'native.mode', permissionMode: known.data });
        this.mode = message.permissionMode;
      }
      if (message.subtype === 'init') {
        this.emit({
          type: 'native.session',
          nativeSessionId: z.uuid().parse(message.session_id),
          model: String(message.model ?? ''),
          version: String(message.claude_code_version ?? ''),
          requestedPermissionMode: this.requestedPermissionMode,
          permissionMode:
            typeof message.permissionMode === 'string' ? message.permissionMode : undefined,
          requestedEffort: this.requestedEffort,
          effort:
            typeof message.effort === 'string'
              ? (message.effort as Effort)
              : message.effort === null
                ? null
                : undefined,
        });
        if (
          this.requestedPermissionMode &&
          message.permissionMode !== this.requestedPermissionMode
        ) {
          this.emit({
            type: 'native.notice',
            text: phrase('service:notice.modeMismatch', {
              requested: this.requestedPermissionMode,
              reported:
                message.permissionMode == null
                  ? phrase('service:notice.modeUnknown')
                  : String(message.permissionMode),
            }),
          });
        }
      } else if (message.subtype === 'compact_boundary') {
        const metadata = jsonObject.parse(message.compact_metadata ?? {});
        this.emit({
          type: 'native.compact',
          trigger: String(metadata.trigger ?? 'unknown'),
          previousTokens: typeof metadata.pre_tokens === 'number' ? metadata.pre_tokens : null,
        });
      } else if (message.subtype === 'local_command_output') {
        // What a local command printed, where the CLI reports it this way; Claude Code 2.1.293 answers /context and
        // /usage with a whole assistant message instead (see `result`). Either is a reply of its own.
        this.emit({
          type: 'text.delta',
          messageId: randomUUID(),
          text: printed(String(message.content ?? '')),
        });
      } else if (message.subtype === 'task_started') {
        // A call of the turn's that waits on a task of its own: a command or a subagent run in the foreground.
        const toolId = message.tool_use_id;
        if (
          message.is_backgrounded === false &&
          typeof toolId === 'string' &&
          typeof message.task_id === 'string' &&
          this.tools.has(toolId)
        )
          this.emit({ type: 'tool.task', toolId, taskId: message.task_id });
      } else if (message.subtype === 'session_writes_lost') {
        // The CLI could not save all it wrote as it exited: the server's disk was full, or its quota used up.
        const lost = Array.isArray(message.lost) ? message.lost : [];
        this.emit({
          type: 'native.notice',
          text: phrase('service:notice.writesLost', {
            disk: phrase(
              message.error_code === 'EDQUOT'
                ? 'service:notice.diskQuota'
                : 'service:notice.diskFull',
            ),
            lost: [
              ...(lost.includes('transcript') ? [phrase('service:notice.lostTranscript')] : []),
              ...(lost.includes('global_config') ? [phrase('service:notice.lostConfig')] : []),
            ],
          }),
        });
      } else if (message.subtype === 'status' && message.status === null) {
        // The status the CLI was in is over; what it was over for (a compaction) says so itself.
      } else if (['status', 'informational'].includes(String(message.subtype))) {
        const text =
          typeof message.content === 'string'
            ? message.content
            : typeof message.message === 'string'
              ? message.message
              : String(message.status ?? message.subtype);
        if (!shownToday(text)) this.emit({ type: 'native.notice', text });
      }
    }
    if (message.type === 'tool_progress') {
      this.emit({
        type: 'tool.progress',
        toolId: z.string().parse(message.tool_use_id),
        elapsedSeconds: z.number().nonnegative().parse(message.elapsed_time_seconds),
      });
    }
    if (message.type === 'stream_event') {
      const event = jsonObject.parse(message.event);
      if (event.type === 'message_start') {
        this.requests++;
        this.requested = true;
        this.messageId = randomUUID();
        this.streamed = false;
        this.thinkingStreamed = false;
        this.blocks.clear();
      }
      if (event.type === 'content_block_start') {
        const block = jsonObject.parse(event.content_block);
        if (block.type === 'tool_use') {
          const tool = this.tool(
            z.string().parse(block.name),
            jsonObject.parse(block.input),
            z.string().parse(block.id),
          );
          this.blocks.set(z.number().parse(event.index), tool.id);
        }
      }
      if (event.type === 'content_block_delta') {
        const delta = jsonObject.parse(event.delta);
        if (delta.type === 'text_delta') {
          this.streamed = true;
          this.emit({
            type: 'text.delta',
            messageId: this.messageId,
            text: z.string().parse(delta.text),
          });
        }
        // A model that keeps its reasoning to itself still sends the block, with nothing in it.
        if (delta.type === 'thinking_delta' && delta.thinking) {
          this.thinkingStreamed = true;
          this.emit({
            type: 'thinking.delta',
            messageId: this.messageId,
            text: z.string().parse(delta.thinking),
          });
        }
        if (delta.type === 'input_json_delta') {
          const toolId = this.blocks.get(z.number().parse(event.index));
          if (toolId)
            this.emit({
              type: 'tool.input.delta',
              toolId,
              text: z.string().parse(delta.partial_json),
            });
        }
      }
    }
    if (message.type === 'assistant') {
      const assistant = jsonObject.parse(message.message);
      for (const value of z.array(jsonObject).parse(assistant.content)) {
        if (value.type === 'text' && !this.streamed) {
          const text = z.string().parse(value.text);
          this.emit({
            type: 'text.delta',
            messageId: this.messageId,
            text: this.requested ? text : printed(text),
          });
        }
        if (
          value.type === 'thinking' &&
          !this.thinkingStreamed &&
          typeof value.thinking === 'string' &&
          value.thinking
        )
          this.emit({ type: 'thinking.delta', messageId: this.messageId, text: value.thinking });
        if (value.type === 'tool_use')
          this.tool(
            z.string().parse(value.name),
            jsonObject.parse(value.input),
            z.string().parse(value.id),
          );
      }
    }
    if (message.type === 'user') {
      const user = jsonObject.parse(message.message);
      if (!Array.isArray(user.content)) return;
      for (const value of z.array(jsonObject).parse(user.content)) {
        if (value.type !== 'tool_result') continue;
        const toolId = z.string().parse(value.tool_use_id);
        const tool = this.tools.get(toolId);
        if (child && !tool) continue;
        if (tool) tool.finished = true;
        const output = child
          ? ''
          : typeof value.content === 'string'
            ? value.content
            : JSON.stringify(value.content);
        const exitCode: number | null = null;
        const status: 'completed' | 'failed' | 'denied' | 'cancelled' = tool?.denied
          ? 'denied'
          : value.is_error
            ? 'failed'
            : 'completed';
        this.emit({ type: 'tool.result', toolId, status, output: output ?? '', exitCode });
      }
    }
    if (message.type === 'result') {
      // The turn is over. What comes next may be a whole message with no request streamed before it: the
      // answer of a local command such as /context or /usage.
      this.streamed = false;
      this.thinkingStreamed = false;
      this.requested = false;
      this.messageId = randomUUID();
      const stopped = this.stopping;
      this.stopping = false;
      this.result = {
        failed: !stopped && (message.is_error === true || message.subtype !== 'success'),
        text: String(
          message.result ?? (Array.isArray(message.errors) ? message.errors.join('\n') : ''),
        ),
      };
      if (this.result.failed)
        this.emit({
          type: 'run.error',
          code: String(message.subtype ?? 'cli_failure'),
          message: this.result.text || 'Claude Code run failed.',
        });
    }
  }
}
