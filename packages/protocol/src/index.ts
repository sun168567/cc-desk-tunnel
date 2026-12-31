import { z } from 'zod';
import { webCommandSchemas, webSettingsStateSchema, webTotpSetupSchema } from './web.ts';
import { webCertificateStateSchema } from './web-certificate.ts';
import { pluginCommandSchemas, pluginMessageSchemas } from './plugins.ts';
import {
  MAX_BG_SERVICES,
  bgCommandSchemas,
  bgMessageSchemas,
  bgServiceSummarySchema,
} from './bg.ts';
import { phraseSchema, wordsSchema } from './phrase.ts';
export * from './phrase.ts';
export * from './web.ts';
export * from './web-certificate.ts';
export * from './plugins.ts';
export * from './bg.ts';
export * from './tasks.ts';
export * from './pictures.ts';
export * from './hosts.ts';
export * from './remote.ts';

export const PROTOCOL_VERSION = 39;
// The release each protocol version began with, from 0.2.4 on: a client newer than its service signs in with
// the service's number to have it upgrade (see the README). A new number adds its line here.
export const PROTOCOL_HISTORY: Readonly<Record<string, number>> = {
  '0.2.4': 10,
  '0.2.6': 11,
  '0.2.9': 12,
  '0.2.10': 13,
  '0.2.11': 14,
  '0.2.12': 15,
  '0.3.0': 16,
  '0.3.2': 17,
  '0.3.3': 18,
  '0.3.5': 19,
  '0.3.6': 20,
  '0.3.7': 21,
  '0.3.8': 22,
  '0.3.10': 23,
  '0.3.12': 24,
  '0.3.14': 25,
  '0.3.15': 26,
  '0.3.16': 27,
  '0.3.17': 28,
  '0.3.18': 29,
  '0.3.22': 30,
  '0.3.23': 31,
  '0.3.25': 32,
  '0.3.26': 33,
  '0.3.28': 34,
  '0.3.29': 35,
  '0.3.30': 36,
  '0.3.31': 37,
  '0.3.32': 38,
  '0.3.34': 39,
};
export const MAX_FRAME_BYTES = 256 * 1024;
// The longest chat or terminal message in characters; keeps every control frame within MAX_FRAME_BYTES.
export const MESSAGE_LIMIT = 16_000;
// The longest global instructions edited here, in characters; it keeps a frame of them within MAX_FRAME_BYTES.
export const INSTRUCTIONS_LIMIT = 64_000;
// The longest plan the user may hand back edited, or feedback on one, in characters; within MAX_FRAME_BYTES too.
export const PLAN_LIMIT = 60_000;
const id = z.uuid();
// A path tells its own system: a Windows one begins with a drive letter or two backslashes, anything else is
// a POSIX one. Sessions of both kinds can be in one list, each from the computer it is on.
export const isWindowsPath = (path: string) => /^[a-z]:[\\/]|^\\\\/i.test(path);
// Windows paths compare case-insensitively and may arrive with either separator; a POSIX path is taken as
// written, where a backslash is a character of a name like any other.
export const pathKey = (path: string) =>
  isWindowsPath(path)
    ? withoutTrailing(path.replaceAll('/', '\\'), '\\').toLowerCase()
    : withoutTrailing(path, '/') || '/';
// Counted off the end rather than matched: a pattern anchored at the end backtracks over every run of
// separators in a long path.
function withoutTrailing(path: string, separator: string) {
  let end = path.length;
  while (end && path[end - 1] === separator) end--;
  return path.slice(0, end);
}
const timestamp = z.iso.datetime();
// `bypassPermissions` asks about nothing at all; the client offers it only once the user allowed that.
export const permissionModeSchema = z.enum([
  'auto',
  'default',
  'plan',
  'acceptEdits',
  'bypassPermissions',
]);
export type PermissionMode = z.infer<typeof permissionModeSchema>;
// The modes a plan may be carried out in once approved, as Claude Code's own plan approval offers them; the mode
// that asks about nothing is not among them, as a run must start in it to have it.
export const planModeSchema = z.enum(['auto', 'acceptEdits', 'default']);
export type PlanMode = z.infer<typeof planModeSchema>;
export const effortSchema = z.enum(['low', 'medium', 'high', 'xhigh', 'max']);
export type Effort = z.infer<typeof effortSchema>;
export const modelInfoSchema = z.object({
  value: z.string(),
  displayName: z.string(),
  description: z.string(),
  resolvedModel: z.string().optional(),
  source: z.enum(['native', 'configured']),
  supportedEffortLevels: z.array(effortSchema),
});
export const nativeAccountSchema = z.object({
  email: z.string().optional(),
  organization: z.string().optional(),
  subscriptionType: z.string().optional(),
  apiProvider: z.string().optional(),
  apiKeySource: z.string().optional(),
  tokenSource: z.string().optional(),
});
// The credentials the service can start Claude Code with: the subscription sign-in (claude.ai or a setup token,
// which the CLI keeps), or an API key the service keeps, billed by usage.
export const credentialUseSchema = z.enum(['subscription', 'api-key']);
export type CredentialUse = z.infer<typeof credentialUseSchema>;
export const accountStateSchema = z.object({
  loggedIn: z.boolean(),
  authMethod: z.string().optional(),
  email: z.string().optional(),
  organization: z.string().optional(),
  subscriptionType: z.string().optional(),
  // When a stored claude.ai sign-in ends for good (ISO 8601), as `claude auth status` reads it: renewing the access
  // token does not move it, and the real end can be up to three days earlier. Absent for any other credential.
  loginExpiresAt: z.string().optional(),
  // Present while the official sign-in command waits for the code shown after browser authorization.
  login: z
    .object({ url: z.url(), method: z.enum(['browser', 'setup-token']).optional() })
    .nullable(),
  // Why the last sign-in failed, or what the official command last said.
  notice: wordsSchema.optional(),
  // The fields above are the subscription sign-in. Which credential the CLIs started from now on use; absent is the
  // subscription. A run or terminal already going keeps the one it started with.
  use: credentialUseSchema.optional(),
  // The API key the service keeps, by its last characters only.
  apiKey: z.object({ hint: z.string() }).optional(),
});
export type AccountState = z.infer<typeof accountStateSchema>;
// Whether the service has a credential to start Claude Code with.
export const accountReady = (account: Pick<AccountState, 'loggedIn' | 'use'>) =>
  account.loggedIn || account.use === 'api-key';
const setupTokenResultSchema = z.object({
  token: z.string(),
  saved: z.boolean(),
  error: wordsSchema.optional(),
});
export type SetupTokenResult = z.infer<typeof setupTokenResultSchema>;
// The part of the official CLI's user settings the GUI edits. null means unset: the CLI's own default applies.
const toggle = z.boolean().nullable();
export const nativeSettingsSchema = z.object({
  model: z.string().trim().min(1).max(200).nullable().default(null),
  effortLevel: effortSchema.nullable().default(null),
  autoCompactEnabled: toggle,
  autoCompactWindow: z.number().int().min(100_000).max(1_000_000).nullable(),
  alwaysThinkingEnabled: toggle,
  // Whether the model is asked for a summary of its reasoning, which is what the conversation shows. The CLI
  // ignores this key in the runs the service starts; the service reads it and asks or does not.
  showThinkingSummaries: toggle,
  fastMode: toggle,
  autoContinueAtUsageLimit: toggle,
  switchModelsOnFlag: toggle,
  autoMemoryEnabled: toggle,
  fileCheckpointingEnabled: toggle,
  promptCacheTtl: z.enum(['5m', '1h']).nullable(),
  language: z.string().trim().min(1).max(60).nullable(),
  precomputeCompactionEnabled: toggle,
  autoDreamEnabled: toggle,
  subagentPromptCacheTtl: z.enum(['5m', '1h']).nullable(),
  fallbackModel: z.array(z.string().trim().min(1).max(200)).min(1).max(5).nullable(),
  askUserQuestionTimeout: z.enum(['60s', '5m', '10m', 'never']).nullable(),
  bashOutputMaxChars: z.number().int().min(4000).max(128_000).nullable(),
  // The CLI also takes an object of custom texts here; the GUI only offers hiding the attribution, and shows
  // anything else as unset.
  attribution: z.literal(false).nullable(),
  includeGitInstructions: toggle,
  // The Artifact tool, which publishes pages to claude.ai. The CLI turns it on by default once it is available to
  // the account; off in the user's settings keeps it off.
  enableArtifact: toggle,
  // Not a key of its own in the file: ENABLE_TOOL_SEARCH under `env`. Tools are then described to the model
  // only when it looks for them, instead of all of them with every request.
  toolSearch: toggle,
  // Not a key of its own either: CLAUDE_CODE_ENABLE_TODO_TOOLS under `env`. Claude Code gives its task list tools
  // (TaskCreate, TaskUpdate…) only to older models unless this is on; the service turns it on for the runs it starts,
  // since the clients show the list, and off here takes them away again. A service before 0.3.22 does not send it:
  // unset, so that a client of the same protocol still reads its settings.
  todoTools: toggle.default(null),
  // Under `permissions` in the file: the first from CLI 2.1.319, the second from 2.1.314.
  denyInsteadOfPrompting: toggle,
  blockWritesOutsideWorkingDirectories: toggle,
});
export type NativeSettings = z.infer<typeof nativeSettingsSchema>;
// The service's own setting, not the CLI's: before the prompt cache of an idle session lapses, it compacts the session
// with /compact, as the compact button does, so that the summary reads the cache instead of the whole context anew.
// Only a session whose last turn wrote a one-hour cache and holds `minTokens` or more, `afterMinutes` after that turn.
export const idleCompactionSchema = z.object({
  enabled: z.boolean(),
  afterMinutes: z.number().int().min(10).max(55),
  minTokens: z.number().int().min(20_000).max(1_000_000),
});
export type IdleCompaction = z.infer<typeof idleCompactionSchema>;
export const contextUsageSchema = z.object({
  model: z.string(),
  usedTokens: z.number().nonnegative(),
  windowTokens: z.number().positive(),
  percentage: z.number().nonnegative(),
  measuredAt: timestamp,
  categories: z.array(
    z.object({
      // The CLI's stable name for the row (CLI 2.1.304 and later), where `name` is English text that may change.
      id: z.string().optional(),
      name: z.string(),
      tokens: z.number().nonnegative(),
      kind: z.enum(['used', 'free', 'buffer', 'deferred']),
    }),
  ),
});
export const nativeUsageSchema = z.object({
  costUsd: z.number().nonnegative().nullable(),
  inputTokens: z.number().nonnegative(),
  outputTokens: z.number().nonnegative(),
  cacheReadTokens: z.number().nonnegative(),
  cacheWriteTokens: z.number().nonnegative(),
  // The cache writes that last an hour and those that last five minutes, which the API prices differently (CLI 2.1.311
  // and later). Writes a response did not say the lifetime of are in neither, so the two may add up to less.
  cacheWrite1hTokens: z.number().nonnegative().optional(),
  cacheWrite5mTokens: z.number().nonnegative().optional(),
  measuredAt: timestamp,
});
export const rateLimitsSchema = z.object({
  available: z.boolean(),
  windows: z.array(
    z.object({
      name: z.string(),
      utilization: z.number().nonnegative().nullable(),
      resetsAt: z.string().nullable(),
    }),
  ),
  measuredAt: timestamp.optional(),
});
// The plan quota of the account the service runs Claude Code under, as the service holds it (see `Quotas`): the
// account's, not a session's. `error` says why the service's last read of it failed; the reading kept says how old it is.
export const accountQuotaSchema = z.object({
  rateLimits: rateLimitsSchema.nullable(),
  error: wordsSchema.optional(),
});
export type AccountQuota = z.infer<typeof accountQuotaSchema>;
const usageTotals = {
  requests: z.number().int().nonnegative(),
  inputTokens: z.number().nonnegative(),
  outputTokens: z.number().nonnegative(),
  cacheReadTokens: z.number().nonnegative(),
  cacheCreationTokens: z.number().nonnegative(),
  // The official CLI's API-price estimate, not a subscription bill.
  costUsd: z.number().nonnegative(),
};
export const usageSummarySchema = z.object({
  retentionDays: z.number().int().positive(),
  firstRecordAt: timestamp.nullable(),
  // One entry per official quota period; totals cover requests since that period started.
  windows: z.array(
    z.object({
      name: z.string(),
      startedAt: timestamp,
      resetsAt: timestamp.nullable(),
      utilization: z.number().nonnegative().nullable(),
      ...usageTotals,
    }),
  ),
});
export const usagePageSchema = z.object({
  rows: z.array(
    z.object({
      id: z.number().int().positive(),
      at: timestamp,
      sessionId: z.string().nullable(),
      sessionTitle: z.string().nullable(),
      model: z.string(),
      inputTokens: z.number().nonnegative(),
      outputTokens: z.number().nonnegative(),
      cacheReadTokens: z.number().nonnegative(),
      cacheCreationTokens: z.number().nonnegative(),
      costUsd: z.number().nonnegative(),
      durationMs: z.number().nonnegative(),
      ttftMs: z.number().nonnegative().nullable(),
      source: z.string().nullable(),
    }),
  ),
  hasMore: z.boolean(),
  totals: z.object({
    ...usageTotals,
    durationMs: z.number().nonnegative(),
    ttftMs: z.number().nonnegative().nullable(),
    outputPerSecond: z.number().nonnegative().nullable(),
  }),
  models: z.array(z.string()),
  // Every model of the time range, whatever the model filter, the costliest first.
  byModel: z.array(z.object({ model: z.string(), ...usageTotals })),
  // Every computer of the time range, whatever the computer filter, the costliest first: each request counts
  // for the computer its session was on when it was made. Without an ID are the requests of no known session;
  // without a name, a computer the service no longer knows.
  byDevice: z.array(
    z.object({ deviceId: id.nullable(), deviceName: z.string().nullable(), ...usageTotals }),
  ),
  series: z.array(
    z.object({
      at: timestamp,
      requests: z.number().int().nonnegative(),
      tokens: z.number().nonnegative(),
      inputTokens: z.number().nonnegative(),
      outputTokens: z.number().nonnegative(),
      cacheReadTokens: z.number().nonnegative(),
      cacheCreationTokens: z.number().nonnegative(),
      costUsd: z.number().nonnegative(),
    }),
  ),
});
export type UsageSummary = z.infer<typeof usageSummarySchema>;
export type UsagePage = z.infer<typeof usagePageSchema>;
export const runStatusSchema = z.enum([
  'running',
  'awaiting_approval',
  'completed',
  'cancelled',
  'failed',
]);
// What a run waits for. In `awaiting_approval`: a decision on a tool, or an answer to a question Claude asked.
// While `running`, `background`: Claude has finished its turn and only the background tasks it started go on; so
// says a terminal's CLI at rest (`activity`) in its events, not in the session's `activeRun`.
export const waitingSchema = z.enum(['approval', 'question', 'background']);
// What the CLI of a terminal that continues its session is doing, as its hooks report it.
export const terminalActivitySchema = z.enum(['working', 'waiting', 'idle']);
export type TerminalActivity = z.infer<typeof terminalActivitySchema>;
export const terminalStatuses = new Set<RunStatus>(['completed', 'cancelled', 'failed']);
export type RunStatus = z.infer<typeof runStatusSchema>;

const scenarioSchema = z.enum(['chat', 'tool', 'question', 'plan', 'error']);
export const QUEUE_ITEM_LIMIT = 20;
// Bounds the text in a session.queue snapshot to keep it within MAX_FRAME_BYTES, even were every character escaped to
// six bytes in JSON.
export const QUEUE_TEXT_LIMIT = 40_000;
const messageText = z.string().trim().min(1).max(MESSAGE_LIMIT);
const queueContent = {
  text: messageText.optional(),
  compact: z.literal(true).optional(),
};
const oneContent = (item: { text?: string; compact?: true }) =>
  (item.text !== undefined) !== (item.compact !== undefined);
const queueItemSchema = z
  .object({ id, ...queueContent, scenario: scenarioSchema.optional() })
  .strict()
  .refine(oneContent);
export type QueueItem = z.infer<typeof queueItemSchema>;
export const queueSchema = z.object({
  paused: z.boolean(),
  items: z
    .array(queueItemSchema)
    .max(QUEUE_ITEM_LIMIT)
    .refine(
      (items) => items.reduce((sum, item) => sum + (item.text?.length ?? 0), 0) <= QUEUE_TEXT_LIMIT,
    ),
});
export type MessageQueue = z.infer<typeof queueSchema>;

const toolSchema = z.object({
  toolId: z.string().min(1),
  name: z.string().min(1),
  input: z.string(),
  target: z.enum(['Windows (simulation)', 'Windows', 'Linux']),
});
export const eventPayloadSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('message.user'),
    messageId: id,
    text: z.string(),
    scenario: scenarioSchema,
    // Sent by the "continue" button rather than written: the page shows a mark in place of the text.
    continued: z.boolean().optional(),
  }),
  z.object({
    type: z.literal('message.delivery'),
    messageId: id,
    // `withdrawn`: taken back before Claude had it; it is no part of the conversation.
    status: z.enum(['submitted', 'queued', 'received', 'not_sent', 'unconfirmed', 'withdrawn']),
    // Received just as Claude took it, at this point of the run: the message belongs here in the conversation,
    // rather than where it was sent. Without it, a receipt may come long after (at the end of the turn).
    here: z.literal(true).optional(),
  }),
  z.object({
    type: z.literal('run.status'),
    status: runStatusSchema,
    connectionId: id,
    surface: z.enum(['chat', 'terminal']).optional(),
    waiting: waitingSchema.optional(),
    activity: terminalActivitySchema.optional(),
    // The computer whose ccdt shows the terminal, by its name.
    holder: z.string().optional(),
    reason: wordsSchema.optional(),
  }),
  z.object({ type: z.literal('text.delta'), messageId: id, text: z.string() }),
  z.object({ type: z.literal('thinking.delta'), messageId: id, text: z.string() }),
  z.object({
    type: z.literal('native.session'),
    nativeSessionId: id,
    model: z.string(),
    version: z.string(),
    requestedPermissionMode: permissionModeSchema.optional(),
    permissionMode: z.string().optional(),
    requestedEffort: effortSchema.nullable().optional(),
    effort: effortSchema.nullable().optional(),
  }),
  z.object({
    type: z.literal('native.context'),
    nativeSessionId: id,
    persisted: z.boolean(),
    updatedAt: timestamp.optional(),
  }),
  // Words of the service, or a status of the CLI's own (`compacting`) that the client knows by its word.
  z.object({ type: z.literal('native.notice'), text: wordsSchema }),
  // The user stopped the turn under way and the run went on with what was sent meanwhile, as Claude Code does.
  z.object({ type: z.literal('turn.stopped'), reason: wordsSchema }),
  // The mode the CLI works in changed during the run: Claude entered plan mode by itself, or a plan was approved
  // and the mode chosen for it took over. The session keeps it for the turns that follow.
  z.object({ type: z.literal('native.mode'), permissionMode: permissionModeSchema }),
  // The background tasks alive in the run's CLI; each list replaces the one before.
  z.object({
    type: z.literal('native.tasks'),
    tasks: z.array(z.object({ id: z.string().min(1), kind: z.string(), description: z.string() })),
  }),
  z.object({
    type: z.literal('native.capabilities'),
    models: z.array(modelInfoSchema),
    account: nativeAccountSchema,
    commands: z.array(z.string()),
    // What each command does and takes, in Claude Code's words; those bound to its own terminal are left out.
    commandDetails: z
      .array(
        z.object({
          name: z.string(),
          description: z.string(),
          argumentHint: z.string(),
          aliases: z.array(z.string()).optional(),
        }),
      )
      .optional(),
  }),
  z.object({
    type: z.literal('native.metrics'),
    context: contextUsageSchema.nullable(),
    usage: nativeUsageSchema.nullable(),
    // How long the prompt cache the turn wrote lasts, as its requests were billed; only on a turn's end, and only when
    // it wrote one.
    cacheTtl: z.enum(['5m', '1h']).optional(),
    errors: z.object({ context: wordsSchema.optional() }).optional(),
  }),
  z.object({ type: z.literal('native.title'), title: z.string().min(1).max(120) }),
  z.object({
    type: z.literal('native.compact'),
    trigger: z.string(),
    previousTokens: z.number().nonnegative().nullable(),
  }),
  // What one question cost, summed from the model requests the CLI reported for it; the figures are the call log's.
  // A question runs on through the turns its background tasks start, and each of those turns sends the figures so far
  // under the same messageId; the last one received is the current one.
  z.object({
    type: z.literal('turn.stats'),
    // The user message the figures answer; a run that resumed without one reports under none.
    messageId: id.optional(),
    requests: z.number().int().nonnegative(),
    inputTokens: z.number().nonnegative(),
    outputTokens: z.number().nonnegative(),
    cacheReadTokens: z.number().nonnegative(),
    cacheCreationTokens: z.number().nonnegative(),
    modelMs: z.number().nonnegative(),
    // Averages over the requests that report a first-token time; null when none does.
    ttftMs: z.number().nonnegative().nullable(),
    outputPerSecond: z.number().nonnegative().nullable(),
    // Fewer requests were reported than the question made, or a background task is still running and may add more.
    partial: z.boolean(),
  }),
  z.object({ type: z.literal('tool.requested'), ...toolSchema.shape }),
  z.object({ type: z.literal('tool.input'), toolId: z.string().min(1), input: z.string() }),
  z.object({ type: z.literal('tool.input.delta'), toolId: z.string().min(1), text: z.string() }),
  z.object({
    type: z.literal('tool.progress'),
    toolId: z.string().min(1),
    elapsedSeconds: z.number().nonnegative(),
  }),
  // The task a tool call waits on in the foreground (a command, a subagent): while it runs, the user may end it or
  // send it to the background, and the call returns either way.
  z.object({
    type: z.literal('tool.task'),
    toolId: z.string().min(1),
    taskId: z.string().min(1).max(200),
  }),
  // What a background task says of itself while it runs. It is worth something only until the task ends, so
  // it reaches the windows as a fragment and is never recorded.
  z.object({
    type: z.literal('native.progress'),
    taskId: z.string().min(1),
    tool: z.string().max(100).optional(),
    toolUses: z.number().int().nonnegative().optional(),
    summary: z.string().max(300).optional(),
  }),
  z.object({
    type: z.literal('approval.requested'),
    approvalId: id,
    toolId: z.string().min(1),
    // Why Claude Code asks, in its words; `safetyCheck` when one of its own safety checks asks, which it does in
    // every mode, bypassing permissions too, and which no rule allows.
    reason: z.string().max(4000).optional(),
    safetyCheck: z.boolean().optional(),
    // In the auto and bypassPermissions modes a removal's approval is denied when nobody has answered it by then, as
    // Claude Code does in its terminal; `approval.held` takes the time limit off.
    deadline: timestamp.optional(),
  }),
  // Someone is there: the approval's countdown stopped, and it waits for an answer.
  z.object({ type: z.literal('approval.held'), approvalId: id }),
  z.object({
    type: z.literal('approval.resolved'),
    approvalId: id,
    allowed: z.boolean(),
    // For a plan approved: the mode it is carried out in, and whether the user changed it first.
    mode: planModeSchema.optional(),
    edited: z.boolean().optional(),
    // Denied because nobody answered it in time (see `approval.requested`).
    expired: z.boolean().optional(),
  }),
  z.object({
    type: z.literal('tool.result'),
    toolId: z.string().min(1),
    status: z.enum(['completed', 'denied', 'cancelled', 'failed', 'unknown']),
    output: z.string(),
    // A result the service gave in the tool's stead says so in `phrase` too; `output` holds it in the source
    // language, as the record of the run.
    phrase: phraseSchema.optional(),
    exitCode: z.number().int().nullable(),
  }),
  z.object({
    type: z.literal('tool.output'),
    toolId: z.string().min(1),
    stream: z.enum(['stdout', 'stderr']),
    text: z.string(),
  }),
  z.object({
    type: z.literal('run.error'),
    code: z.string(),
    message: z.string(),
    phrase: phraseSchema.optional(),
  }),
]);
export type EventPayload = z.infer<typeof eventPayloadSchema>;
type Payload<T extends EventPayload['type']> = Extract<EventPayload, { type: T }>;
export type NativeSession = Payload<'native.session'>;
export type NativeContext = Payload<'native.context'>;
export type NativeCapabilities = Payload<'native.capabilities'>;
export type NativeMetrics = Payload<'native.metrics'>;
// Output that arrives in pieces. While it arrives, each piece goes to those watching as a `session.fragment`,
// which is neither stored nor numbered; once the stretch is over it is recorded as one event of the same
// type holding all of its text.
export const fragmentTypes = [
  'text.delta',
  'thinking.delta',
  'tool.input.delta',
  'tool.output',
] as const;
export type Fragment = Payload<(typeof fragmentTypes)[number]>;
export function isFragment(payload: EventPayload): payload is Fragment {
  return (fragmentTypes as readonly string[]).includes(payload.type);
}
// Whether `next` goes on where `open` stopped: the same message, or the same tool and stream.
export function continues(open: Fragment, next: Fragment) {
  if (open.type !== next.type) return false;
  if ('messageId' in open) return open.messageId === (next as typeof open).messageId;
  if (open.toolId !== (next as typeof open).toolId) return false;
  return open.type !== 'tool.output' || open.stream === (next as typeof open).stream;
}
export type TurnStats = Payload<'turn.stats'>;
export const eventSchema = z.object({
  sessionId: id,
  runId: id,
  sequence: z.number().int().positive(),
  createdAt: timestamp,
  payload: eventPayloadSchema,
});
export type SessionEvent = z.infer<typeof eventSchema>;
// The systems a device may run. What runs its scripts and how its paths are written follow from it.
export const devicePlatformSchema = z.enum(['win32', 'darwin', 'linux']);
export type DevicePlatform = z.infer<typeof devicePlatformSchema>;
// The shells a device runs Claude's scripts in, each under a host name of its own (`device-pwsh` and so on): PowerShell
// 7 on Windows, and Git Bash too where Git for Windows is installed; on macOS and Linux the user's own shell.
export const deviceShellSchema = z.enum(['pwsh', 'bash', 'zsh']);
export type DeviceShell = z.infer<typeof deviceShellSchema>;
// One of the user's computers: the client there makes the ID once and keeps it. Its system is recorded
// unless it is Windows, which is what every computer was before others were supported.
// `name` is what the service calls it: the name the user gave it (`device.rename`), else the one it gives itself, its
// host name; `hostname` is that host name, given when the user named the computer otherwise. A record keeps the name
// the computer had then; the service names it afresh on its way out (see device-names.ts).
export const deviceSchema = z.object({
  id,
  name: z.string().trim().min(1).max(120),
  hostname: z.string().trim().min(1).max(120).optional(),
  platform: devicePlatformSchema.optional(),
});
// What the user may call one of their computers: a name of its own, which no other computer has.
export const deviceAliasSchema = z
  .string()
  .regex(/^[^\u0000-\u001f\u007f-\u009f]*$/)
  .trim()
  .max(40);
export const platformOf = (device?: { platform?: DevicePlatform } | null): DevicePlatform =>
  device?.platform ?? 'win32';
export type Device = z.infer<typeof deviceSchema>;
// An opaque CLI identifier, never a client-supplied directory or filename.
export const subagentIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
export const subagentSummarySchema = z.object({
  agentId: subagentIdSchema,
  toolUseId: z.string().min(1).max(256).optional(),
  description: z.string().max(300).optional(),
  agentType: z.string().max(100).optional(),
  status: z.enum(['running', 'completed', 'failed', 'stopped', 'unknown']),
  background: z.boolean().optional(),
});
export type SubagentSummary = z.infer<typeof subagentSummarySchema>;

// The plan quota ended the session's last turn, or that of the terminal that has it, and resets then. `continues`:
// the service takes the session up again once it did, unless the user cancels it (`run.continue.cancel`) or begins
// something else; the CLI of a terminal waits by itself.
export const usageLimitSchema = z.object({
  resetsAt: timestamp,
  continues: z.literal(true).optional(),
});
export type UsageLimit = z.infer<typeof usageLimitSchema>;
export const sessionSchema = z.object({
  id,
  title: z.string().min(1).max(120),
  autoTitle: z.boolean().default(false),
  subagentCount: z.number().int().nonnegative().optional(),
  // An expanded, unsubscribed row can refresh without another session subscription.
  subagentRevision: z.number().int().nonnegative().optional(),
  projectPath: z.string().min(1).max(2048),
  // The computer the project directory is on, and so where the session's runs and commands are, whichever of
  // the user's computers sends its messages. A session from before 0.2.11 has none until a computer sends it one.
  device: deviceSchema.optional(),
  permissionMode: permissionModeSchema.default('auto'),
  // The mode the session was in before it went into plan mode, which a plan approved goes back to by default.
  modeBeforePlan: planModeSchema.optional(),
  model: z.string().trim().min(1).max(200).nullable().default(null),
  effort: effortSchema.nullable().default(null),
  // The user asked not to be told of the session: no window notifies of it, and no plugin hears of its runs.
  muted: z.boolean().optional(),
  // Pinned on top of every client's list. False once it was unpinned, rather than absent: a computer that kept its
  // pins itself, before the service did, hands over only those nobody decided on here.
  pinned: z.boolean().optional(),
  // How many messages wait in the session's queue, and whether it is paused: what a list of sessions shows of it.
  // The service works it out from the queue; the messages themselves come in `session.queue`.
  queued: z
    .object({ count: z.number().int().positive().max(QUEUE_ITEM_LIMIT), paused: z.boolean() })
    .optional(),
  usageLimit: usageLimitSchema.optional(),
  // The directory on the service that Claude Code works in, under its native/ folder: the one of the session's
  // project, which all sessions of the project share. A fork keeps it from the session it was forked from.
  // Sessions from before projects had one leave it out and work in a directory named after themselves.
  nativeRoot: id.optional(),
  // The project whose memory the session uses in place of that of the project it is in, as the user chose it: a
  // project of a computer, by the computer's ID and the folder's path (see `projectSchema.memory`).
  memory: z.object({ device: id, path: z.string().min(1).max(2048) }).optional(),
  // What the system prompt of the session's native runs says. It is kept word for word until a compaction,
  // which loses the prompt cache anyway: a move to another project or another computer is told to Claude
  // with the user's next message instead, and `told` is what it was last told that way.
  prompt: z
    .object({
      projectPath: z.string(),
      device: id.optional(),
      // The system the prompt describes; Windows where none is recorded.
      platform: devicePlatformSchema.optional(),
      // The device's shells the prompt names, and the one it says the user prefers, if any.
      shells: z.array(deviceShellSchema).optional(),
      shell: deviceShellSchema.optional(),
      told: z
        .object({
          projectPath: z.string(),
          device: id.optional(),
          platform: devicePlatformSchema.optional(),
          shells: z.array(deviceShellSchema).optional(),
          shell: deviceShellSchema.optional(),
        })
        .optional(),
      compacted: z.boolean().optional(),
    })
    .optional(),
  createdAt: timestamp,
  updatedAt: timestamp,
  activeRun: z
    .object({
      id,
      status: runStatusSchema,
      connectionId: id,
      surface: z.enum(['chat', 'terminal']).optional(),
      waiting: waitingSchema.optional(),
      activity: terminalActivitySchema.optional(),
      holder: z.string().optional(),
    })
    .nullable(),
});
export type Session = z.infer<typeof sessionSchema>;
// A folder of one of the user's computers that the user keeps as a project. The service keeps the list, for every
// client of every computer alike. A session belongs to the project its computer and folder name; a session whose
// folder is no project is a plain one.
export const projectSchema = z.object({
  device: deviceSchema,
  path: z.string().min(1).max(2048),
  // What the user calls it; the folder's own name where it has none.
  name: z.string().min(1).max(60).optional(),
  // The directory on the service that Claude Code works in for it, under its native/ folder (see `nativeRoot`).
  root: id,
  createdAt: timestamp,
  // The address of the folder's Git remote `origin` as its computer last reported it (see `normalizeRemote`).
  remote: z.string().min(1).max(2048).optional(),
  // The memory the project's sessions keep on the service when it is not Claude Code's own for the project: that of
  // a group of projects, which those with the same remote share by themselves and others when the user links them.
  // `manual`: the user linked the project, or took it out of a group; the same remote then no longer moves it.
  // `overfull`: the group's index is longer than Claude Code reads at the start of a session.
  memory: z
    .object({
      group: id,
      manual: z.literal(true).optional(),
      overfull: z.literal(true).optional(),
    })
    .optional(),
});
export type Project = z.infer<typeof projectSchema>;
// Whether a folder of a computer is one of the projects.
export const projectOf = (
  projects: Project[],
  deviceId: string | undefined,
  path: string,
): Project | undefined =>
  projects.find(
    (project) => project.device.id === deviceId && pathKey(project.path) === pathKey(path),
  );
// Whether a session's run is at work, so that the restart of a service upgrade would cut it off: a turn under way or
// waiting on the user, or a terminal whose CLI works or waits. A terminal open at rest, and a turn ended but for the
// background tasks it left, are not: an upgrade only ends them, and the session goes on after it.
export function runWorking(run: Session['activeRun']) {
  if (!run) return false;
  if (run.surface === 'terminal') return run.activity === 'working' || run.activity === 'waiting';
  return run.waiting !== 'background';
}
// The first release whose service takes `force` on `service.update.install`, and upgrades past what is at work.
export const FORCED_UPGRADE_SINCE = '0.3.15';
export const snapshotSchema = z.object({ session: sessionSchema, events: z.array(eventSchema) });
export type SessionSnapshot = z.infer<typeof snapshotSchema>;
export const historyPageSchema = snapshotSchema.extend({
  requestId: id,
  mode: z.enum(['replace', 'prepend', 'append']),
  firstSequence: z.number().int().nonnegative(),
  lastSequence: z.number().int().nonnegative(),
  hasEarlier: z.boolean(),
  // The service's history no longer goes on from the events the client said it held: they are to be dropped.
  reset: z.literal(true).optional(),
});
export type HistoryPage = z.infer<typeof historyPageSchema>;

const versionSchema = z.string().regex(/^\d+\.\d+\.\d+$/);
const installerSchema = z.object({
  version: versionSchema,
  size: z.number().int().positive(),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
});
// Where the service stands against the published releases. `manual` is a newer release this installation cannot
// install by itself; `installing` carries the step in `detail`, `failed` the reason.
export const serviceUpdateSchema = z.object({
  state: z.enum(['idle', 'checking', 'available', 'manual', 'installing', 'restarting', 'failed']),
  latest: versionSchema.optional(),
  detail: wordsSchema.optional(),
  checkedAt: z.number().int().nonnegative().optional(),
});
export type ServiceUpdate = z.infer<typeof serviceUpdateSchema>;
// Which Claude Code a kind of session starts: the one this release came with, or the custom one the user installed
// beside it. Conversations go through the Agent SDK; terminals run the CLI's own interface (ccdt).
export const claudeUseSchema = z.enum(['bundled', 'custom']);
export type ClaudeUse = z.infer<typeof claudeUseSchema>;
export const claudeUsesSchema = z.object({ chat: claudeUseSchema, terminal: claudeUseSchema });
export type ClaudeUses = z.infer<typeof claudeUsesSchema>;
// The Claude Code versions of the service. `available` is whether this installation can hold a custom version;
// `latest` is the newest one published, once looked up; `installing` names the version in `target`, `failed` says
// why in `detail`.
export const claudeVersionsSchema = z.object({
  available: z.boolean(),
  bundled: versionSchema.optional(),
  custom: versionSchema.optional(),
  latest: versionSchema.optional(),
  uses: claudeUsesSchema,
  state: z.enum(['idle', 'checking', 'installing', 'failed']),
  target: versionSchema.optional(),
  detail: wordsSchema.optional(),
});
export type ClaudeVersions = z.infer<typeof claudeVersionsSchema>;
const request = { requestId: id };

// What tells this service from the user's others, where windows and terminals of several stand side by side: a
// name, a colour of a fixed few, which each client draws in its own shades, and a mark of a letter or two or an
// emoji. Kept by the service, so every computer, browser and ccdt shows the same.
export const IDENTITY_COLORS = [
  'violet',
  'blue',
  'cyan',
  'green',
  'lime',
  'yellow',
  'orange',
  'red',
  'pink',
  'gray',
] as const;
export type IdentityColor = (typeof IDENTITY_COLORS)[number];
export const serviceIdentitySchema = z
  .object({
    name: z
      .string()
      .regex(/^[^\u0000-\u001f\u007f-\u009f]*$/)
      .trim()
      .min(1)
      .max(40),
    color: z.enum(IDENTITY_COLORS),
    mark: z
      .string()
      .regex(/^[^\s\u0000-\u001f\u007f-\u009f]*$/)
      .min(1)
      .max(16)
      .refine((value) => Array.from(new Intl.Segmenter().segment(value)).length <= 2)
      .optional(),
  })
  .strict();
export type ServiceIdentity = z.infer<typeof serviceIdentitySchema>;
// The request ID a frame carries, also one that is no valid command: what it asked is answered as failed by it.
export const requestIdOf = (value: unknown) => z.object(request).safeParse(value).data?.requestId;
export const MAX_MCP_SERVERS = 32;
export const mcpServerNameSchema = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,47}$/)
  .refine((name) => !name.includes('__'), 'MCP server name cannot contain consecutive underscores');
// Each registration identifies a local hub route. An empty list replaces the batch, or withdraws only the
// connection's matching registration when an ID is supplied.
export const sessionMcpSchema = z
  .object({
    type: z.literal('session.mcp'),
    ...request,
    sessionId: id,
    registrationId: id.optional(),
    servers: z
      .array(mcpServerNameSchema)
      .max(MAX_MCP_SERVERS)
      .refine((names) => new Set(names).size === names.length, 'Duplicate MCP server names'),
  })
  .strict()
  .refine(({ registrationId, servers }) => registrationId || servers.length === 0, {
    path: ['registrationId'],
    message: 'MCP registration ID is required',
  });
export const commandSchema = z.discriminatedUnion('type', [
  ...webCommandSchemas,
  ...pluginCommandSchemas,
  ...bgCommandSchemas,
  sessionMcpSchema,
  z
    .object({
      type: z.literal('server.session.create'),
      ...request,
      title: z.string().trim().min(1).max(120),
      autoTitle: z.literal(true).optional(),
    })
    .strict(),
  // On the computer of this connection, whose folder becomes a project unless the session is `plain`, or on
  // `deviceId`, another of the user's that is connected, in one of its projects.
  z
    .object({
      type: z.literal('session.create'),
      ...request,
      title: z.string().trim().min(1).max(120),
      // The title is the client's word for a new session, which Claude's name for it replaces.
      autoTitle: z.literal(true).optional(),
      projectPath: z.string().trim().min(1).max(2048),
      deviceId: id.optional(),
      // A session of no project, in a folder made for it alone.
      plain: z.literal(true).optional(),
    })
    .strict(),
  z.object({ type: z.literal('account.status'), ...request }).strict(),
  z
    .object({
      type: z.literal('account.login'),
      ...request,
      method: z.enum(['browser', 'setup-token']).optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('account.token'),
      ...request,
      token: z
        .string()
        .trim()
        .min(1)
        .max(8192)
        .regex(/^[\x21-\x7e]+$/),
    })
    .strict(),
  z
    .object({
      type: z.literal('account.code'),
      ...request,
      code: z
        .string()
        .trim()
        .regex(/^[\x21-\x7e]{1,2048}$/),
    })
    .strict(),
  z.object({ type: z.literal('account.cancel'), ...request }).strict(),
  z.object({ type: z.literal('account.logout'), ...request }).strict(),
  // Saves an API key and uses it from then on, keeping the subscription sign-in; `.remove` forgets it, and the
  // subscription is used again. `account.use` chooses between the credentials kept, signed out of none.
  z
    .object({
      type: z.literal('account.apiKey'),
      ...request,
      key: z
        .string()
        .trim()
        .min(1)
        .max(1024)
        .regex(/^[\x21-\x7e]+$/),
    })
    .strict(),
  z.object({ type: z.literal('account.apiKey.remove'), ...request }).strict(),
  z.object({ type: z.literal('account.use'), ...request, use: credentialUseSchema }).strict(),
  z.object({ type: z.literal('settings.get'), ...request }).strict(),
  z
    .object({
      type: z.literal('settings.update'),
      ...request,
      // Defaults are for old replies only. Applying them to a patch would clear unrelated settings.
      values: nativeSettingsSchema
        .extend({
          model: nativeSettingsSchema.shape.model.removeDefault(),
          effortLevel: nativeSettingsSchema.shape.effortLevel.removeDefault(),
          todoTools: nativeSettingsSchema.shape.todoTools.removeDefault(),
        })
        .partial()
        .strict(),
    })
    .strict(),
  // Sets the service's identity, or with null takes it away.
  z
    .object({
      type: z.literal('identity.update'),
      ...request,
      identity: serviceIdentitySchema.nullable(),
    })
    .strict(),
  z.object({ type: z.literal('compaction.get'), ...request }).strict(),
  z
    .object({
      type: z.literal('compaction.update'),
      ...request,
      values: idleCompactionSchema.partial().strict(),
    })
    .strict(),
  // The shell the user prefers Claude to run scripts in on the computer of this connection; null leaves it to Claude.
  z
    .object({ type: z.literal('device.shell'), ...request, shell: deviceShellSchema.nullable() })
    .strict(),
  z.object({ type: z.literal('instructions.get'), ...request }).strict(),
  z
    .object({
      type: z.literal('instructions.update'),
      ...request,
      text: z.string().max(INSTRUCTIONS_LIMIT),
      // The version the text was edited from; the file is written only if it is still that one.
      version: z.string().max(100),
    })
    .strict(),
  // With `deviceId`, the totals of each period are those of that computer alone; how much of the period is
  // used stays the account's.
  z.object({ type: z.literal('usage.summary'), ...request, deviceId: id.optional() }).strict(),
  z.object({ type: z.literal('session.stats'), ...request, sessionId: id }).strict(),
  z.object({ type: z.literal('service.update.check'), ...request }).strict(),
  // With `check`, the newest published version is looked up as well.
  z
    .object({
      type: z.literal('claude.versions.get'),
      ...request,
      check: z.literal(true).optional(),
    })
    .strict(),
  // Installs a version as the custom one, in place of the custom one there is; sessions running take no notice.
  z
    .object({
      type: z.literal('claude.versions.install'),
      ...request,
      version: z.union([versionSchema, z.literal('latest')]),
    })
    .strict(),
  z.object({ type: z.literal('claude.versions.remove'), ...request }).strict(),
  z
    .object({
      type: z.literal('claude.versions.use'),
      ...request,
      uses: claudeUsesSchema.partial().strict(),
    })
    .strict(),
  z
    .object({
      type: z.literal('service.update.install'),
      ...request,
      version: versionSchema,
      // Upgrades even while sessions are at work, which the restart cuts off.
      force: z.boolean().optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('usage.query'),
      ...request,
      from: timestamp.optional(),
      to: timestamp.optional(),
      model: z.string().min(1).max(200).optional(),
      deviceId: id.optional(),
      beforeId: z.number().int().positive().optional(),
      // Rows to skip from the newest, for a page of a range whose end is fixed.
      offset: z.number().int().min(0).max(10_000_000).optional(),
      limit: z.number().int().min(1).max(200).default(100),
      bucketMinutes: z.number().int().min(5).max(1440).default(60),
      // Minutes east of UTC, so day buckets follow the viewer's calendar.
      offsetMinutes: z.number().int().min(-840).max(840).default(0),
    })
    .strict(),
  z.object({ type: z.literal('session.delete'), ...request, sessionId: id }).strict(),
  z
    .object({
      type: z.literal('session.rename'),
      ...request,
      sessionId: id,
      title: z.string().trim().min(1).max(120),
    })
    .strict(),
  z
    .object({
      type: z.literal('session.configure'),
      ...request,
      sessionId: id,
      permissionMode: permissionModeSchema,
      model: z.string().trim().min(1).max(200).nullable().optional(),
      effort: effortSchema.nullable().optional(),
    })
    .strict(),
  // Mutes a session's notifications, or lets them be heard again, during a run as well.
  z
    .object({ type: z.literal('session.mute'), ...request, sessionId: id, muted: z.boolean() })
    .strict(),
  // Pins a session or unpins it, during a run as well; it does not count as an update of the session.
  z
    .object({ type: z.literal('session.pin'), ...request, sessionId: id, pinned: z.boolean() })
    .strict(),
  // Points a session at a directory on the computer that asks, which the session is on from then and which becomes
  // a project, or at a project of another connected computer (`deviceId`).
  z
    .object({
      type: z.literal('session.move'),
      ...request,
      sessionId: id,
      projectPath: z.string().trim().min(1).max(2048),
      // As for `session.create`: to a project of another connected computer.
      deviceId: id.optional(),
    })
    .strict(),
  // Points a project of the computer that asks at another directory there, with all its sessions; what Claude
  // Code keeps of the project on the service goes along.
  z
    .object({
      type: z.literal('project.move'),
      ...request,
      from: z.string().trim().min(1).max(2048),
      to: z.string().trim().min(1).max(2048),
    })
    .strict(),
  // Makes a folder of the computer that asks one of its projects, under `name` if one is given.
  z
    .object({
      type: z.literal('project.add'),
      ...request,
      path: z.string().trim().min(1).max(2048),
      name: z.string().trim().min(1).max(60).optional(),
    })
    .strict(),
  // A project of the computer that asks, or of another of the user's (`deviceId`), connected or not. Removing one
  // leaves the folder and its sessions where they are, plain sessions from then; what Claude Code keeps of it on
  // the service stays too, for when the folder is a project again.
  z
    .object({
      type: z.literal('project.remove'),
      ...request,
      deviceId: id.optional(),
      path: z.string().trim().min(1).max(2048),
    })
    .strict(),
  // Has a project share the memory of another, of any of the user's computers, connected or not.
  z
    .object({
      type: z.literal('project.memory.link'),
      ...request,
      deviceId: id.optional(),
      path: z.string().trim().min(1).max(2048),
      to: z.object({ deviceId: id, path: z.string().trim().min(1).max(2048) }).strict(),
    })
    .strict(),
  // Gives a project that shares its memory one of its own again, a copy of the one it shared.
  z
    .object({
      type: z.literal('project.memory.unlink'),
      ...request,
      deviceId: id.optional(),
      path: z.string().trim().min(1).max(2048),
    })
    .strict(),
  // Has a session use the memory of a project other than its own, or with null its own project's again.
  z
    .object({
      type: z.literal('session.memory'),
      ...request,
      sessionId: id,
      project: z
        .object({ deviceId: id, path: z.string().trim().min(1).max(2048) })
        .strict()
        .nullable(),
    })
    .strict(),
  // Puts the projects of a computer in this order, for every window; one not named comes after them.
  z
    .object({
      type: z.literal('project.order'),
      ...request,
      deviceId: id.optional(),
      paths: z.array(z.string().trim().min(1).max(2048)).max(1000),
    })
    .strict(),
  // An empty name gives the project back the folder's own.
  z
    .object({
      type: z.literal('project.rename'),
      ...request,
      deviceId: id.optional(),
      path: z.string().trim().min(1).max(2048),
      name: z.string().trim().max(60),
    })
    .strict(),
  // Names one of the user's computers for every window, ccdt and Claude; an empty name gives it back its host name.
  z
    .object({
      type: z.literal('device.rename'),
      ...request,
      deviceId: id,
      name: deviceAliasSchema,
    })
    .strict(),
  z.object({ type: z.literal('session.compact'), ...request, sessionId: id }).strict(),
  // Copies a session under a new ID. With `beforeMessageId` the copy ends just before that user message,
  // which is how an earlier message is edited and sent again without losing the original. The copy is on the
  // computer that asks: `projectPath` is its directory there when that is not the one of the original.
  z
    .object({
      type: z.literal('session.fork'),
      ...request,
      sessionId: id,
      // The copy's title, in the client's words (it marks it as a fork of the source's).
      title: z.string().trim().min(1).max(120),
      beforeMessageId: id.optional(),
      projectPath: z.string().trim().min(1).max(2048).optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('session.status'),
      ...request,
      sessionId: id,
      // Asked for on the account page: the plan quota is read anew.
      quota: z.boolean().optional(),
    })
    .strict(),
  // Whether this client keeps the plan quota current on its screen. While any connected client does, the service
  // reads it once a minute during runs; otherwise only what the replies carry is taken.
  z.object({ type: z.literal('quota.watch'), ...request, active: z.boolean() }).strict(),
  // The session this client shows in a window in front of the user, or none. The user is told of that session where
  // they look already, so the service's plugins do not push it elsewhere; each connection says it anew.
  z.object({ type: z.literal('presence'), ...request, sessionId: id.nullable() }).strict(),
  z
    .object({
      type: z.literal('terminal.open'),
      ...request,
      sessionId: id,
      // Sent by ccdt before 0.3.10, when a terminal could also be one apart from the session's conversation. Every
      // terminal continues it now, and what it adds is recorded in the session; the field is let through, unread.
      continueSession: z.boolean().optional(),
      // The terminal shown before the connection was lost: shown again, and none opened in its place once it ended.
      terminalId: id.optional(),
      cols: z.number().int().min(20).max(400),
      rows: z.number().int().min(5).max(160),
    })
    .strict(),
  z
    .object({ type: z.literal('terminal.close'), ...request, sessionId: id, terminalId: id })
    .strict(),
  // A message for the CLI of the terminal holding the session, from a window that does not show it: entered there as a
  // person at it would, and sent.
  z
    .object({
      type: z.literal('terminal.send'),
      ...request,
      sessionId: id,
      terminalId: id,
      text: z.string().trim().min(1).max(MESSAGE_LIMIT),
    })
    .strict(),
  z
    .object({
      type: z.literal('session.subscribe'),
      ...request,
      sessionId: id,
      afterSequence: z.number().int().nonnegative().default(0),
      // When the event at `afterSequence` was recorded, as the client holds it: one that is no longer there resets.
      afterCreatedAt: timestamp.optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('subagent.list'),
      ...request,
      sessionId: id,
      offset: z.number().int().nonnegative().optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('subagent.history'),
      ...request,
      sessionId: id,
      agentId: subagentIdSchema,
      beforeSequence: z.number().int().positive().optional(),
    })
    .strict(),
  z
    .object({
      type: z.literal('session.history'),
      ...request,
      sessionId: id,
      beforeSequence: z.number().int().positive(),
      // Events at or before this one are held already: the page stops there.
      afterSequence: z.number().int().nonnegative().default(0),
    })
    .strict(),
  z
    .object({
      type: z.literal('message.send'),
      ...request,
      sessionId: id,
      text: messageText,
      scenario: scenarioSchema.default('chat'),
    })
    .strict(),
  // A message sent while Claude works, taken back before Claude has it.
  z
    .object({
      type: z.literal('message.withdraw'),
      ...request,
      sessionId: id,
      messageId: id,
    })
    .strict(),
  z
    .object({
      type: z.literal('queue.add'),
      ...request,
      sessionId: id,
      itemId: id,
      ...queueContent,
      scenario: scenarioSchema.default('chat'),
    })
    .strict()
    .refine(oneContent),
  z
    .object({
      type: z.literal('queue.remove'),
      ...request,
      sessionId: id,
      itemId: id,
    })
    .strict(),
  z
    .object({
      type: z.literal('queue.move'),
      ...request,
      sessionId: id,
      itemId: id,
      index: z.number().int().nonnegative(),
    })
    .strict(),
  z.object({ type: z.literal('queue.send'), ...request, sessionId: id, itemId: id }).strict(),
  z.object({ type: z.literal('queue.resume'), ...request, sessionId: id }).strict(),
  z.object({ type: z.literal('run.cancel'), ...request, sessionId: id, runId: id }).strict(),
  // Takes up a session whose last turn was stopped or cut off, without the user writing a message.
  z.object({ type: z.literal('run.continue'), ...request, sessionId: id }).strict(),
  // The session is not to be taken up by itself once the plan quota resets (`usageLimit.continues`).
  z.object({ type: z.literal('run.continue.cancel'), ...request, sessionId: id }).strict(),
  z
    .object({
      type: z.literal('run.task.stop'),
      ...request,
      sessionId: id,
      runId: id,
      taskId: z.string().min(1).max(200),
    })
    .strict(),
  // Sends the task a tool call waits on to the background: the call returns, and the turn goes on without it.
  z
    .object({
      type: z.literal('run.task.background'),
      ...request,
      sessionId: id,
      runId: id,
      toolId: z.string().min(1).max(200),
    })
    .strict(),
  z
    .object({
      type: z.literal('approval.reply'),
      ...request,
      sessionId: id,
      runId: id,
      approvalId: id,
      allowed: z.boolean(),
      // The answers to a question Claude asked, keyed by the question's text.
      answers: z.record(z.string().max(2000), z.string().max(4000)).optional(),
      // Only for Claude's plan: allowed, the mode to carry it out in and the plan as the user changed it; not
      // allowed, what the user says to plan further by.
      plan: z
        .object({
          mode: planModeSchema.optional(),
          edited: z.string().trim().min(1).max(PLAN_LIMIT).optional(),
          feedback: z.string().trim().max(PLAN_LIMIT).optional(),
        })
        .optional(),
    })
    .strict(),
  // Stops an approval's countdown, as a key pressed does in Claude Code's terminal.
  z
    .object({
      type: z.literal('approval.hold'),
      ...request,
      sessionId: id,
      runId: id,
      approvalId: id,
    })
    .strict(),
]);
export type Command = z.infer<typeof commandSchema>;
export const terminalControlSchema = z.discriminatedUnion('type', [
  z
    .object({
      type: z.literal('terminal.input'),
      sessionId: id,
      terminalId: id,
      data: z.string().min(1).max(8192),
    })
    .strict(),
  z
    .object({
      type: z.literal('terminal.resize'),
      sessionId: id,
      terminalId: id,
      cols: z.number().int().min(20).max(400),
      rows: z.number().int().min(5).max(160),
    })
    .strict(),
  z
    .object({
      type: z.literal('terminal.ack'),
      sessionId: id,
      terminalId: id,
      bytes: z.number().int().positive().max(MAX_FRAME_BYTES),
    })
    .strict(),
]);
export type TerminalControl = z.infer<typeof terminalControlSchema>;
const tunnelSecret = z.string().min(32).max(128);
export const authSchema = z
  .object({
    type: z.literal('auth'),
    // Any number is accepted here: a client of another version holding the right token is told how to upgrade.
    protocolVersion: z.number().int().positive(),
    token: z.string().min(24).max(512),
    deviceName: z.string().trim().min(1).max(120),
    tunnel: z.boolean().default(false),
  })
  .strict();
// Which of the user's computers the connection is from, named by `auth.deviceName`. It follows `auth` as a
// frame of its own because the frame of `auth` has to stay what every version reads.
// The system is not the page's to say: the desktop's main process writes it into the frame on its way out.
// `forwardConsent`: the connection puts the forwards Claude requests to its user (`forward.request`), as the desktop
// client does; the desktop's main process writes it as it does the system.
// `desktop`: the connection is the desktop client's. Its execution channel carries the computer's commands while it
// is there, whatever ccdt of the same computer connects later: some of the computer's MCP servers (the built-in
// browser) are served by the desktop process alone. Written by the desktop's main process too.
export const deviceIdentitySchema = z
  .object({
    type: z.literal('device'),
    id,
    platform: devicePlatformSchema.optional(),
    forwardConsent: z.literal(true).optional(),
    desktop: z.literal(true).optional(),
  })
  .strict();
// The Git remotes of this computer's projects, where they are not what the service has (`Project.remote`): sent by the
// client's connection once it knows the projects, null for a folder without one.
export const projectRemotesSchema = z
  .object({
    type: z.literal('project.remotes'),
    remotes: z
      .array(
        z
          .object({
            path: z.string().trim().min(1).max(2048),
            remote: z.string().min(1).max(2048).nullable(),
          })
          .strict(),
      )
      .max(500),
  })
  .strict();
// The client is closing the connection on purpose. Without it a connection that ends is taken for a fault on
// the way, and what the device was running is kept for it to come back to.
export const leaveSchema = z.object({ type: z.literal('leave') }).strict();
// These controls only advance or discard a history owned by this authenticated connection.
export const historyControlSchema = z
  .object({
    type: z.enum(['session.history.next', 'session.history.cancel']),
    requestId: id,
  })
  .strict();
// A forward is the device's: a TCP port on the service's loopback whose connections the device joins to an address
// it keeps to itself, for Claude and the service's other programs to reach a service of the user's computer or
// network. The service knows a forward by its ID and port alone.
export const forwardIdSchema = z.string().regex(/^[a-z0-9]{1,16}$/);
export const forwardPortSchema = z.number().int().min(1024).max(65535);
export const MAX_FORWARDS = 32;
// Sent by the connection that carries the device's commands once its channel is ready, and again whenever the user
// changes the forwards: the whole list each time, an empty one when forwarding is off.
export const forwardOfferSchema = z
  .object({
    type: z.literal('forward.offer'),
    forwards: z
      .array(z.object({ id: forwardIdSchema, port: forwardPortSchema }).strict())
      .max(MAX_FORWARDS),
  })
  .strict();
export type ForwardOffer = z.infer<typeof forwardOfferSchema>;
// The user's answer to a `forward.request`, from the connection it was put to. Once the user agreed, the forward is
// saved on the device and comes with its next `forward.offer`.
export const forwardAnswerSchema = z
  .object({ type: z.literal('forward.answer'), requestId: id, accepted: z.boolean() })
  .strict();
// What Claude asks the user's computer to forward: a port on the service's loopback and the address there it reaches.
export const forwardRequestSchema = z.object({
  port: forwardPortSchema,
  target: z.string().trim().min(3).max(260),
  name: z.string().trim().max(64),
});
export type ForwardRequest = z.infer<typeof forwardRequestSchema>;

// Local MCP servers on a computer, reached through the built-in `TUNNEL_TARGETS.mcp` stream rather than user port
// forwards. Only wire-safe summaries leave the computer (no commands, URLs, headers, or env values).
export const MAX_MCP_ERROR_LENGTH = 300;
// Server-computed Claude Code MCP server name (`<deviceKey>-<name>`, truncated to <= 60 chars with a
// stable hash suffix on the server). Sent downward in `devices[].mcps`; never accepted on `mcp.offer`.
export const ccMcpNameSchema = z
  .string()
  .regex(/^[a-z0-9][A-Za-z0-9_-]{0,59}$/)
  .refine(
    (name) => !name.includes('__'),
    'Claude MCP server name cannot contain consecutive underscores',
  );
export const mcpTransportSchema = z.enum(['stdio', 'http', 'sse']);
export const mcpServerStateSchema = z.enum(['idle', 'connecting', 'ready', 'error']);
export const mcpServerSummarySchema = z
  .object({
    name: mcpServerNameSchema,
    transport: mcpTransportSchema,
    state: mcpServerStateSchema,
    tools: z.number().int().min(0).max(10_000).optional(),
    error: z.string().max(MAX_MCP_ERROR_LENGTH).optional(),
  })
  .strict();
export type McpServerSummary = z.infer<typeof mcpServerSummarySchema>;
export const deviceMcpSummarySchema = mcpServerSummarySchema.extend({
  ccName: ccMcpNameSchema.optional(),
});
export type DeviceMcpSummary = z.infer<typeof deviceMcpSummarySchema>;
// Sent by the connection carrying the execution channel once `tunnel.ready` arrives and whenever the computer's
// enabled MCP list or upstream states change.
export const mcpOfferSchema = z
  .object({
    type: z.literal('mcp.offer'),
    servers: z
      .array(mcpServerSummarySchema)
      .max(MAX_MCP_SERVERS)
      .refine(
        (servers) => new Set(servers.map((server) => server.name)).size === servers.length,
        'Duplicate MCP server names',
      ),
  })
  .strict();
export type McpOffer = z.infer<typeof mcpOfferSchema>;

// Another connection that took a terminal or ended it: the computer it is from by its name, or a browser.
export const terminalActorSchema = z.object({
  name: z.string(),
  browser: z.boolean().optional(),
});
export type TerminalActor = z.infer<typeof terminalActorSchema>;

export const sessionNoticeSchema = z.enum(['done', 'waiting']);
export type SessionNotice = z.infer<typeof sessionNoticeSchema>;

export const serverMessageSchema = z.discriminatedUnion('type', [
  ...pluginMessageSchemas,
  ...bgMessageSchemas,
  z.object({
    type: z.literal('session.history.part'),
    requestId: id,
    sessionId: id,
    data: z
      .string()
      .min(1)
      .max(32 * 1024),
    last: z.boolean(),
  }),
  z.object({
    type: z.literal('web.settings.state'),
    requestId: id,
    values: webSettingsStateSchema,
  }),
  z.object({ type: z.literal('web.totp.setup'), requestId: id, ...webTotpSetupSchema.shape }),
  z.object({
    type: z.literal('web.certificate.state'),
    requestId: id,
    ...webCertificateStateSchema.shape,
  }),
  z.object({
    type: z.literal('ready'),
    protocolVersion: z.literal(PROTOCOL_VERSION),
    connectionId: id,
    adapter: z.enum(['simulation', 'claude-code']),
    model: z.string().optional(),
    settings: nativeSettingsSchema.optional(),
    // The service's own release version, and where it stands against the published releases if it follows them.
    version: versionSchema,
    update: serviceUpdateSchema.optional(),
    // The newest Windows installer the service holds, for clients that want to upgrade themselves.
    client: installerSchema.optional(),
    sessions: z.array(sessionSchema),
    projects: z.array(projectSchema),
    // Names the stored history: it changes when history is rewritten, and what a client kept of the old goes.
    // Without it a client keeps nothing.
    historyId: id.optional(),
    // The service's own computer, where sessions of the browser are: the client names it in its language, and
    // shows it so in a session's place whatever name the record holds.
    serverDeviceId: id,
    browser: z.object({ sessionId: id, serverDeviceId: id, selfSigned: z.boolean() }).optional(),
    // The service's files, where the file panel can reach them (see `files.attach`): the data directory, whose
    // `native/<root>` are the sessions' working directories, the home directory, and whether its secrets are kept
    // out of reach (Landlock), which a service without it says so the panel can tell the user.
    files: z
      .object({
        server: z.boolean(),
        dataDir: z.string(),
        home: z.string(),
        protected: z.boolean(),
        // The CLI's configuration directory, which keeps each working directory's memory and session records.
        claude: z.string().optional(),
      })
      .optional(),
    // The plan quota the service holds; every change to it follows as `quota`.
    quota: accountQuotaSchema.optional(),
    // What the user named the service by, if anything; every change to it follows as `identity.state`.
    identity: serviceIdentitySchema.optional(),
  }),
  z.object({
    type: z.literal('response'),
    requestId: id,
    ok: z.boolean(),
    sessionId: id.optional(),
    code: z.string().optional(),
    // A failure in English, for logs and clients from before phrases; `phrase` says it for the user.
    message: z.string().optional(),
    phrase: phraseSchema.optional(),
  }),
  z.object({ type: z.literal('session.queue'), sessionId: id, queue: queueSchema }),
  z.object({ type: z.literal('session.snapshot'), ...historyPageSchema.shape }),
  z.object({
    type: z.literal('subagent.list'),
    ...request,
    sessionId: id,
    agents: z.array(subagentSummarySchema),
    nextOffset: z.number().int().positive().optional(),
  }),
  z.object({ type: z.literal('subagent.updated'), sessionId: id, agent: subagentSummarySchema }),
  z.object({
    type: z.literal('subagent.page'),
    ...request,
    sessionId: id,
    agentId: subagentIdSchema,
    events: z.array(eventSchema),
    firstSequence: z.number().int().nonnegative(),
    hasEarlier: z.boolean(),
    preparing: z.boolean().optional(),
    truncated: z.boolean().optional(),
  }),
  z.object({ type: z.literal('session.updated'), session: sessionSchema }),
  // What the service alone sees of a session that the user is to be told of: the Claude of a `ccdt` terminal has said
  // what it had to (`done`), or the terminal waits for a choice (`waiting`). It is not sent while that terminal is in
  // front of the user or a window shows the session (`presence`), nor for a muted session.
  z.object({ type: z.literal('session.notice'), sessionId: id, kind: sessionNoticeSchema }),
  z.object({ type: z.literal('session.deleted'), sessionId: id }),
  // The plan quota as the service now holds it, sent to every connection whenever it changes.
  z.object({ type: z.literal('quota'), ...accountQuotaSchema.shape }),
  z.object({ type: z.literal('session.event'), event: eventSchema }),
  z.object({
    type: z.literal('session.fragment'),
    sessionId: id,
    runId: id,
    payload: eventPayloadSchema,
  }),
  z.object({ type: z.literal('account.state'), ...accountStateSchema.shape }),
  // One-time result for the connection that generated it; never part of broadcast account state or history.
  z.object({ type: z.literal('account.token.created'), ...setupTokenResultSchema.shape }),
  z.object({
    type: z.literal('settings.state'),
    requestId: id.optional(),
    values: nativeSettingsSchema,
  }),
  // Sent to every connection when it changes; the one that asked finds its request ID.
  z.object({
    type: z.literal('identity.state'),
    requestId: id.optional(),
    identity: serviceIdentitySchema.nullable(),
  }),
  // Sent to every connection when it changes; the one that asked finds its request ID.
  z.object({
    type: z.literal('compaction.state'),
    requestId: id.optional(),
    values: idleCompactionSchema,
  }),
  // Sent to every connection when it changes, an installation's progress too; the one that asked finds its request ID.
  z.object({
    type: z.literal('claude.versions'),
    requestId: id.optional(),
    ...claudeVersionsSchema.shape,
  }),
  z.object({
    type: z.literal('instructions.state'),
    requestId: id,
    text: z.string(),
    version: z.string(),
  }),
  z.object({ type: z.literal('usage.summary'), requestId: id, ...usageSummarySchema.shape }),
  z.object({ type: z.literal('usage.page'), requestId: id, ...usagePageSchema.shape }),
  // What a whole session has cost so far, summed from the model requests the call log holds for it.
  z.object({
    type: z.literal('session.stats'),
    requestId: id,
    sessionId: id,
    // Distinct prompts, which is how many turns the log has seen, and the model requests they made.
    turns: z.number().int().nonnegative(),
    requests: z.number().int().nonnegative(),
    inputTokens: z.number().nonnegative(),
    outputTokens: z.number().nonnegative(),
    cacheReadTokens: z.number().nonnegative(),
    cacheCreationTokens: z.number().nonnegative(),
    modelMs: z.number().nonnegative(),
    ttftMs: z.number().nonnegative().nullable(),
    outputPerSecond: z.number().nonnegative().nullable(),
    // The official CLI's API-price estimate, not a subscription bill.
    costUsd: z.number().nonnegative(),
    // The oldest record the call log holds at all. The log is pruned, so a session older than this is counted from here.
    firstRecordAt: timestamp.nullable(),
  }),
  z.object({ type: z.literal('terminal.opened'), sessionId: id, terminalId: id }),
  // The terminal is no longer shown here and goes on running: another connection shows it (`taken`, `by` it), or
  // this one left its output unacknowledged for 30 s (`stalled`) and may open it again.
  z.object({
    type: z.literal('terminal.detached'),
    sessionId: id,
    terminalId: id,
    reason: z.enum(['taken', 'stalled']),
    by: terminalActorSchema.optional(),
  }),
  z.object({
    type: z.literal('terminal.data'),
    sessionId: id,
    terminalId: id,
    data: z.string(),
    bytes: z.number().int().positive(),
  }),
  // `by` another connection, when it was not this one's or its CLI's own end.
  z.object({
    type: z.literal('terminal.closed'),
    sessionId: id,
    terminalId: id,
    exitCode: z.number().int().nullable(),
    by: terminalActorSchema.optional(),
  }),
  // Every version must keep reading this frame: with code `version_mismatch` it is how a client of another
  // protocol version learns the service's version and the installer it may fetch.
  z.object({
    type: z.literal('connection.error'),
    code: z.string(),
    // In English: clients of every version read it. Those with phrases say `phrase` instead.
    message: z.string(),
    phrase: phraseSchema.optional(),
    service: versionSchema.optional(),
    // The installer of the service's version, while the service is still fetching it.
    preparing: z
      .object({
        version: versionSchema,
        received: z.number().int().nonnegative(),
        size: z.number().int().nonnegative(),
      })
      .optional(),
    client: installerSchema.optional(),
  }),
  // `client` is the installer for clients, once the service has fetched it after it started.
  z.object({
    type: z.literal('service.update'),
    ...serviceUpdateSchema.shape,
    client: installerSchema.optional(),
  }),
  // The user's computers connected now, each with whether commands reach it yet: sent on signing in and
  // whenever it changes. A computer not listed is away, and its sessions can only be read.
  z.object({
    type: z.literal('devices'),
    devices: z.array(
      deviceSchema.extend({
        ready: z.boolean(),
        server: z.literal(true).optional(),
        // The host name sessions reach it by (`deviceHost`), which stays whatever it is named.
        host: z.string().optional(),
        // The shells the computer runs scripts in, and the one its user prefers, if any; none for the service.
        shells: z.array(deviceShellSchema).optional(),
        shell: deviceShellSchema.optional(),
        // Enabled local MCP servers reported by this computer, wire-safe summaries with server-assigned `ccName`.
        mcps: z.array(deviceMcpSummarySchema).max(MAX_MCP_SERVERS).optional(),
        // Background services held by the client on this computer (running and retained exited/stopped records).
        bg: z.array(bgServiceSummarySchema).max(MAX_BG_SERVICES).optional(),
      }),
    ),
  }),
  // The projects of all the user's computers, sent on signing in (`ready`) and to every window whenever they change.
  z.object({ type: z.literal('projects'), projects: z.array(projectSchema) }),
  // The execution channel runs over a connection the device opens to this same address (`tunnelCarrierSchema`).
  // `secret` signs it in; it belongs to this connection alone and ends with it.
  z.object({ type: z.literal('tunnel.offer'), connectionId: id, secret: tunnelSecret }),
  z.object({ type: z.literal('tunnel.ready'), connectionId: id }),
  // How each forward the device offered (`forwardOfferSchema`) stands: listening on the service's loopback, or why not.
  z.object({
    type: z.literal('forward.state'),
    forwards: z.array(
      z.object({
        id: forwardIdSchema,
        port: forwardPortSchema,
        state: z.enum(['open', 'taken', 'failed']),
      }),
    ),
  }),
  // Claude asks for a forward on this computer, from the session named: the connection that said `forwardConsent`
  // shows it to the user and answers with `forward.answer`.
  forwardRequestSchema.extend({
    type: z.literal('forward.request'),
    requestId: id,
    session: z.object({ id, title: z.string().max(120) }).optional(),
  }),
  // A request no longer waits for an answer: Claude stopped waiting, or the time for it ran out.
  z.object({ type: z.literal('forward.withdrawn'), requestId: id }),
]);
export type ServerMessage = z.infer<typeof serverMessageSchema>;

// The first and only text frame of the connection that carries a device's execution channel. Once the service has
// accepted it, its binary frames are an HTTP/2 connection (RFC 9113) in which the device is the server: each TCP
// connection the service forwards to the device is a CONNECT stream (§8.5) to one of the targets below, so that
// HTTP/2 carries their ends, resets and flow control as the standard says. A newer one replaces the one before.
export const tunnelCarrierSchema = z
  .object({ type: z.literal('tunnel.carrier'), connectionId: id, secret: tunnelSecret })
  .strict();
export type TunnelCarrier = z.infer<typeof tunnelCarrierSchema>;
// How a carrier is closed when it could not be attached.
export const TUNNEL_CLOSE = { refused: 4001, unknown: 4004 } as const;
// What a CONNECT stream names to reach built-in device targets (its SSH service or local MCP hub): names under
// `.invalid` (RFC 6761), which the device maps itself and no resolver ever looks up.
export const TUNNEL_TARGETS = { ssh: 'ssh.invalid:22', mcp: 'mcp.invalid:1' } as const;
// What a CONNECT stream names to reach a forward the device offered: its ID, which the device maps to the address
// it keeps for it. The service never learns that address.
export const forwardTarget = (id: string) => `${id}.forward.invalid:1`;
// The HTTP/2 flow-control windows of a carrier: per stream, and for the connection as a whole. HTTP/2's own
// default of 64 KiB would hold one stream to 64 KiB per round trip; these allow tens of MB/s at a few hundred ms.
export const TUNNEL_WINDOWS = { stream: 8 << 20, connection: 32 << 20 } as const;

// A connection for the file panel: signed in with the secret of the execution channel of the connection it
// belongs to, it carries one SSH connection whose SFTP sessions reach the service's files and those of the
// user's online computers. Each SFTP session names its computer in this environment variable: `server` for
// the service, or a computer's ID.
export const filesAttachSchema = z
  .object({ type: z.literal('files.attach'), connectionId: id, secret: tunnelSecret })
  .strict();
export type FilesAttach = z.infer<typeof filesAttachSchema>;
export const FILES_TARGET_ENV = 'CC_DESK_TUNNEL_FILES';

export const tunnelCredentialsSchema = z
  .object({
    type: z.literal('tunnel.credentials'),
    connectionId: id,
    username: z
      .string()
      .min(1)
      .max(256)
      .regex(/^[a-zA-Z0-9_.\\@ -]+$/),
    privateKey: z.string().min(1).max(16384),
    hostPublicKey: z.string().regex(/^ssh-ed25519 [A-Za-z0-9+/=]+$/),
    // What the SSH service runs scripts in.
    shells: z.array(deviceShellSchema).min(1).max(3),
  })
  .strict();
export type TunnelCredentials = z.infer<typeof tunnelCredentialsSchema>;
