import { platformOf, terminalStatuses } from '@cc-desk-tunnel/protocol';
import type {
  AccountQuota,
  Device,
  SessionNotice,
  TerminalActivity,
  NativeMetrics,
  PluginEvent,
  Session,
  SessionEvent,
} from '@cc-desk-tunnel/protocol';
import { textOf } from './errors.ts';

// The contract with plugins, described in docs/plugins.md. It is apart from the protocol between client and service:
// events and fields may be added to it freely, and none is removed or given another meaning, as plugins made for it
// go on being used. A later version would go only to the plugins that ask for it.
export const EVENTS_VERSION = 1;
export type ServiceEventName = PluginEvent;
export type ServiceEvent = {
  version: typeof EVENTS_VERSION;
  hook_event_name: ServiceEventName;
  timestamp: string;
  [field: string]: unknown;
};
// The field a hook's matcher is held against; the other events take no matcher.
export const matcherFields: Partial<Record<ServiceEventName, string>> = {
  ApprovalRequested: 'tool_name',
  WaitResolved: 'waiting',
  RunError: 'code',
  RunEnded: 'status',
};

type Wait = { waiting: 'approval' | 'question' | 'terminal'; tool_name?: string };
type Followed = {
  startedAt: number;
  // What a terminal's CLI was last doing.
  activity?: TerminalActivity;
  tools: Map<string, string>;
  // Each wait, and whether plugins were told of it: they hear of its end then, and only then.
  waits: Map<string, { wait: Wait; told: boolean }>;
  error?: { code: string; message: string };
};
// What the service knows of a session as an event is made: its last figures, and the account's quota.
type Facts = { session: Session; metrics: NativeMetrics | null; quota: AccountQuota };

// As plugins are told of it, whatever becomes of the protocol's.
const told = (device: Device) => ({
  id: device.id,
  name: device.name,
  platform: platformOf(device),
});

// Makes the service's events out of what its sessions record. They say what happened and where, and nothing of what
// was said: no messages, no tool input or output. A session's events are not made while the user muted it, or while
// a window in front of them shows it (`attended`): the user is told there, or asked not to be. What only the service
// sees of a `ccdt` terminal, its turn ending or its waiting for a choice, is told to the clients as well (`notice`),
// by the same rules, whether or not a plugin is there.
export class ServiceEvents {
  private runs = new Map<string, Followed>();
  private facts: (sessionId: string) => Facts;
  private wanted: () => boolean;
  private attended: (sessionId: string) => boolean;
  private emit: (event: ServiceEvent) => void;
  private notice: (sessionId: string, kind: SessionNotice) => void;
  constructor(
    facts: (sessionId: string) => Facts,
    wanted: () => boolean,
    attended: (sessionId: string) => boolean,
    emit: (event: ServiceEvent) => void,
    notice: (sessionId: string, kind: SessionNotice) => void = () => {},
  ) {
    this.facts = facts;
    this.wanted = wanted;
    this.attended = attended;
    this.emit = emit;
    this.notice = notice;
  }
  device(name: 'DeviceOnline' | 'DeviceOffline', device: Device) {
    this.send(name, new Date().toISOString(), () => ({ device: told(device) }));
  }
  observe(event: SessionEvent) {
    const { payload, runId } = event;
    switch (payload.type) {
      case 'tool.requested':
        this.follow(event).tools.set(payload.toolId, payload.name);
        break;
      case 'tool.result':
        this.runs.get(runId)?.tools.delete(payload.toolId);
        break;
      case 'approval.requested': {
        const run = this.follow(event);
        const tool_name = run.tools.get(payload.toolId);
        const waiting = tool_name === 'AskUserQuestion' ? 'question' : 'approval';
        this.wait(event, payload.approvalId, { waiting, tool_name });
        break;
      }
      case 'approval.resolved':
        this.resolve(event, payload.approvalId, payload.allowed);
        break;
      case 'run.error': {
        // Words for a person, in English (see docs/plugins.md).
        const error = { code: payload.code, message: textOf(payload.phrase ?? payload.message) };
        this.follow(event).error = error;
        this.fire('RunError', event, error);
        break;
      }
      case 'run.status': {
        const run = this.follow(event);
        if (terminalStatuses.has(payload.status)) {
          for (const id of [...run.waits.keys()]) this.resolve(event, id);
          this.runs.delete(runId);
          if (payload.surface !== 'terminal')
            this.fire('RunEnded', event, {
              status: payload.status,
              reason: payload.reason && textOf(payload.reason),
              error: payload.status === 'failed' ? run.error : undefined,
              duration_ms: Date.parse(event.createdAt) - run.startedAt,
            });
        } else if (payload.surface === 'terminal') {
          const was = run.activity;
          run.activity = payload.activity;
          if (payload.activity === 'waiting') this.wait(event, runId, { waiting: 'terminal' });
          else this.resolve(event, runId);
          // Claude said what it had to; commands it left running in the background do not hold the turn, and when
          // one ends the CLI gives Claude another turn of its own.
          if (payload.activity === 'idle' && was === 'working') {
            this.fire('TerminalTurnEnded', event);
            this.tell(event, 'done');
          }
        } else if (payload.waiting === 'background') this.fire('BackgroundOnly', event);
      }
    }
  }
  private follow({ runId, createdAt }: SessionEvent) {
    let run = this.runs.get(runId);
    if (!run) {
      run = { startedAt: Date.parse(createdAt), tools: new Map(), waits: new Map() };
      this.runs.set(runId, run);
    }
    return run;
  }
  private wait(event: SessionEvent, id: string, wait: Wait) {
    if (wait.waiting === 'terminal') this.tell(event, 'waiting');
    const told =
      wait.waiting === 'terminal'
        ? this.fire('TerminalWaiting', event, { wait_id: id })
        : this.fire(wait.waiting === 'question' ? 'QuestionAsked' : 'ApprovalRequested', event, {
            wait_id: id,
            tool_name: wait.tool_name,
          });
    this.follow(event).waits.set(id, { wait, told });
  }
  // `allowed` is absent when nobody decided: the run ended, or the terminal does not say. A wait plugins were told of
  // is told to have ended even if the session has been muted since.
  private resolve(event: SessionEvent, id: string, allowed?: boolean) {
    const waits = this.runs.get(event.runId)?.waits;
    const known = waits?.get(id);
    if (!known) return;
    waits!.delete(id);
    if (known.told) this.fire('WaitResolved', event, { wait_id: id, ...known.wait, allowed }, true);
  }
  private tell({ sessionId }: SessionEvent, kind: SessionNotice) {
    try {
      if (this.facts(sessionId).session.muted || this.attended(sessionId)) return;
      this.notice(sessionId, kind);
    } catch (error) {
      console.error(`Notice ${kind}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  // Whether the event was handed on.
  private fire(
    name: ServiceEventName,
    event: SessionEvent,
    fields: Record<string, unknown> = {},
    always = false,
  ) {
    return this.send(name, event.createdAt, () => {
      const { session, metrics, quota } = this.facts(event.sessionId);
      if (!always && (session.muted || this.attended(session.id))) return undefined;
      const context = metrics?.context;
      return {
        session_id: session.id,
        session_title: session.title,
        project_path: session.projectPath,
        device: session.device && told(session.device),
        run_id: event.runId,
        model: context?.model ?? session.model ?? undefined,
        effort: session.effort ?? undefined,
        permission_mode: session.permissionMode,
        context: context
          ? { used_tokens: context.usedTokens, window_tokens: context.windowTokens }
          : undefined,
        quota: quota.rateLimits?.available
          ? quota.rateLimits.windows.map(({ name, utilization, resetsAt }) => ({
              name,
              utilization,
              resets_at: resetsAt,
            }))
          : undefined,
        ...fields,
      };
    });
  }
  // Nothing is looked up while no plugin is there, and nothing that goes wrong reaches the run that is told of.
  private send(
    name: ServiceEventName,
    timestamp: string,
    fields: () => Record<string, unknown> | undefined,
  ) {
    try {
      if (!this.wanted()) return false;
      const made = fields();
      if (!made) return false;
      this.emit({ version: EVENTS_VERSION, hook_event_name: name, timestamp, ...made });
      return true;
    } catch (error) {
      console.error(`Event ${name}: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  }
}
