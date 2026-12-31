import { mkdirSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { query, getSessionInfo } from '@anthropic-ai/claude-agent-sdk';
import type {
  McpHttpServerConfig,
  Query,
  SDKResultMessage,
  SDKSessionInfo,
  SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk';
import type {
  Effort,
  EventPayload,
  NativeMetrics,
  PermissionMode,
  PlanMode,
  Session,
} from '@cc-desk-tunnel/protocol';
import { phrase, type Phrase } from '@cc-desk-tunnel/i18n';
import { said } from './errors.ts';
import { sessionPrompt, withHelpRead } from './session-prompt.ts';
import { withMemory } from './shared-memory.ts';
import type { SessionMcpPrompt } from './session-prompt.ts';
import { autoModeRules, withAutoMode } from './auto-mode.ts';
import type { AutoModeRules } from './auto-mode.ts';
import type { Confinement } from './confinement.ts';
import type { Execution } from './device-terms.ts';
import { AgentTasks } from './subagents.ts';
import { ClaudeStream } from './claude-stream.ts';
import type { SshConnection } from './tunnel.ts';
import { cacheTtl, cacheWrites } from './idle-compaction.ts';
import { loginExpiryWarnings } from './login-expiry.ts';
import { loginOf, nativeCapabilities, nativeMetrics, Quotas } from './native-controls.ts';
import type { NativeInput } from './native-input.ts';
import { safeReadNativeSettings } from './native-settings.ts';
import { questionTally } from './question.ts';
import { removalAsk } from './removal-hook.ts';
import { countdownOff } from './approval-countdown.ts';
import { children, expendable } from './memory.ts';
import { failedInjectedMcps } from './mcp.ts';
import { withSettings } from './credentials.ts';

// Whether the native session is on record once a run or a terminal let it go, for the clients to offer compacting it.
// It is recorded last, so that the page of history a client opens the session with holds it.
// What the service starts the CLI with unless its environment or the user's settings say otherwise (the settings'
// `env` is applied by the CLI over its environment). Claude Code keeps a task list only on older models unless
// asked to; the clients show that list, as the official guide says an application that renders progress should.
export const cliDefaults: Record<string, string> = { CLAUDE_CODE_ENABLE_TODO_TOOLS: '1' };

export function nativeContext(sessionId: string, info: SDKSessionInfo | undefined) {
  return {
    type: 'native.context',
    nativeSessionId: sessionId,
    persisted: !!info,
    updatedAt: info ? new Date(info.lastModified).toISOString() : undefined,
  } satisfies EventPayload;
}

// The title the CLI gives a session, which the session takes while its title is automatic: one set with /rename or the
// one it wrote itself (`customTitle` is either), or the first prompt. Its `summary` puts the last prompt before the
// first (SDK 0.3.354), with which the session would go by another name after every turn.
export function nativeTitle(info: SDKSessionInfo | undefined) {
  const named = info?.customTitle?.trim() || info?.firstPrompt?.trim() || info?.summary?.trim();
  const title = named?.slice(0, 120);
  return title ? ({ type: 'native.title', title } satisfies EventPayload) : undefined;
}

// What a terminal's turn tells of the session's title: a title the session does not have yet, only while its title is
// automatic. A terminal stays open over many turns, so it is told as each ends, not once as a chat run ends.
export function terminalTitle(
  session: Pick<Session, 'title' | 'autoTitle'>,
  info: SDKSessionInfo | undefined,
) {
  const title = session.autoTitle ? nativeTitle(info) : undefined;
  return title && title.title !== session.title ? title : undefined;
}

// The name the user gave a session, none while its title is automatic. A session that starts with one tells its CLI
// (the SDK's `title`, the terminal's --name), which writes it in its record as a /rename would: a session named in
// a window before its first run would otherwise go by the CLI's own title there (its terminal's title, /resume).
// Later renames in a window are written to the record as they are made.
export const givenTitle = (session: Pick<Session, 'title' | 'autoTitle'>) =>
  session.autoTitle ? undefined : session.title;

// A name the user gave the session in the CLI itself (/rename). It is theirs as one given in a window is: the session
// takes it whatever its title was, and its title is automatic no more. A window's rename is written to the CLI's
// record too, so the two differ only when the CLI's is the later one.
export function renamedInCli(session: Pick<Session, 'title'>, info: SDKSessionInfo | undefined) {
  const title = info?.customTitle?.trim().slice(0, 120);
  return title && title !== session.title
    ? ({ type: 'native.title', title } satisfies EventPayload)
    : undefined;
}

// Whether reasoning summaries are asked for: only when the setting is on, as in the interactive CLI, whose
// default is off. A settings file that cannot be read leaves them off.
function thinkingShown() {
  return safeReadNativeSettings()?.showThinkingSummaries === true;
}

export type ClaudeOptions = {
  executable: string;
  model?: string;
  settingsPath?: string;
  maxTurns?: number;
  contextRetentionDays?: number;
  // Added to the CLI's inherited environment; set by the service for its usage collector and the credential in use.
  environment?: Record<string, string>;
  // Settings of the service's own over the provider's: those of the credential in use (credentials.ts).
  settings?: Record<string, unknown>;
  // The help of CC Desk Tunnel as Markdown (scripts/help-markdown.mjs), where the build put it: the prompt points
  // Claude to it, and it may read it there without asking.
  help?: string;
  // How the CLI and the plugins are confined where the kernel allows it; `executable` is then the script that
  // starts the CLI so (see confinement.ts).
  confinement?: Confinement;
};
// The settings the CLI starts with: the provider's file, read here as a confined CLI cannot read it, and for a
// session the rules that tell auto mode of the user's computers (see auto-mode.ts) and the rule that lets it read the
// help (see `withHelpRead`), the memory it shares with other projects, if it does (see shared-memory.ts), and the
// settings of the credential in use (see `credentialLaunch`).
export function cliSettings(
  settingsPath: string | undefined,
  rules?: AutoModeRules,
  help?: string,
  memory?: string,
  credential?: Record<string, unknown>,
) {
  if (!settingsPath && !rules && !help && !memory && !credential) return undefined;
  const settings: Record<string, unknown> = settingsPath
    ? JSON.parse(readFileSync(settingsPath, 'utf8'))
    : {};
  return withSettings(
    withMemory(withHelpRead(rules ? withAutoMode(settings, rules) : settings, help), memory),
    credential,
  );
}

// Device-local MCP servers coexist with the server's user/project/plugin MCPs (never set strictMcpConfig). They go on
// the command line, which every CLI reads: the SDK's default sends them over stdin, which a CLI older than 2.1.326 the
// user may have chosen cannot read, and the session does not start. They hold loopback addresses, the project's path
// and the session's ID, no credential.
export function sdkMcpOptions(
  mcpServers?: Record<string, McpHttpServerConfig>,
):
  | { mcpServers: Record<string, McpHttpServerConfig>; mcpServersDelivery: 'argv' }
  | Record<string, never> {
  return mcpServers && Object.keys(mcpServers).length
    ? { mcpServers, mcpServersDelivery: 'argv' }
    : {};
}
export type ClaudeRun = {
  agent?: Parameters<AgentTasks['observe']>[1];
  sessionId: string;
  // The session whose Linux directory holds this session's native history; itself unless it is a fork.
  nativeRoot: string;
  projectPath: string;
  // How commands run on the session's own computer, as its prompt has it; none for a session the service owns.
  execution?: Execution;
  permissionMode: PermissionMode;
  model?: string | null;
  effort?: Effort | null;
  input: NativeInput;
  dataDir: string;
  resume: boolean;
  // The name the user gave the session, for a session that starts (see `givenTitle`).
  title?: string;
  signal: AbortSignal;
  emit: (event: EventPayload) => void;
  // Asks the user about a tool call. A question Claude asks comes back with the answers chosen, or with how it went
  // unanswered; Claude's plan with how the user decided on it. A `timed` approval is denied when nobody answers it in
  // time, or at once when too many have gone unanswered (`expired`, with how many then: approval-countdown.ts).
  approve: (
    toolId: string,
    waiting: 'approval' | 'question' | 'plan',
    why?: { reason?: string; safetyCheck?: boolean },
    timed?: boolean,
  ) => Promise<{
    allowed: boolean;
    answers?: Record<string, string>;
    unanswered?: Unanswered;
    plan?: PlanDecision;
    expired?: { times?: number };
  }>;
  // The session's `ssh`, `scp` and `sftp`, which reach the user's computers (see `sessionSsh`).
  ssh?: SshConnection;
  // Local MCP servers on the session's own computer, forwarded through the device's fixed loopback `Door.mcpPort`.
  mcpServers?: Record<string, McpHttpServerConfig>;
  // Maps injected CC MCP server names back to the device's local MCP names for user-facing failure notices.
  mcpDisplayNames?: Record<string, string>;
  // Device key + computer name included in the system prompt only when device MCPs are injected.
  mcpPrompt?: SessionMcpPrompt;
  // The memory of the project's group, when it has one (see `SessionStore.memoryOf`).
  memory?: { directory: string; shared: boolean };
  // Called with the sorted names of injected MCPs that reported `failed`.
  onMcpFailed?: (failed: string[]) => void;
  // Reconcile changes made before the CLI was ready to update its MCP servers.
  onMcpReady?: () => void;
  // Told when Claude has finished its turn and the run goes on only for background tasks, and when it resumes.
  waiting: (background: boolean) => void;
  // Told when a turn ends: the figures so far for the user message the turn answered. A turn that a background task
  // started adds to the question it belongs to, so these are running totals and `background` says more may follow.
  turnEnded: (turn: {
    messageId?: string;
    startedAt: number;
    endedAt: number;
    requests: number;
    outputTokens: number;
    promptIds: string[];
    background: boolean;
  }) => void;
  // Told when the plan quota refused the turn that ended just now, and when it resets.
  limited?: (resetsAt: number) => void;
  // Filled in while the CLI is running, so the service can ask it for fresh account quota mid-run and end
  // one of its background tasks.
  controls: {
    // `asked`: the user asked on the account page, which reads the quota anew. Gives why that brought none, if so.
    refresh?: (asked?: boolean) => Promise<Phrase | undefined>;
    stopTask?: (taskId: string) => Promise<void>;
    backgroundTask?: (toolId: string) => Promise<boolean>;
    // Stops the turn under way as the CLI's own Esc does: what the user sent meanwhile and Claude has not taken
    // goes on as a turn of its own, in the same run; with nothing such, the run ends stopped.
    interrupt?: () => Promise<void>;
    // Replaces this run's injected MCP servers when the device or session registration changes.
    setMcpServers?: (
      servers: Record<string, McpHttpServerConfig>,
      displayNames: Record<string, string>,
    ) => Promise<void>;
  };
};
export type Unanswered = 'skipped' | 'replied_in_chat';
// What Claude reads of a question left unanswered.
const UNANSWERED: Record<Unanswered, string> = {
  skipped: 'The user skipped this question without answering it.',
  replied_in_chat:
    'The user did not answer here and replied in the chat instead; read their message.',
};
// A CLI that takes an answer saying how a question went unanswered.
const UNANSWERED_CAPABILITY = 'ask_user_question_unanswered_v1';
// How the user decided on Claude's plan: approved in a mode, as written or as changed; or sent back to plan further.
export type PlanDecision = { mode?: PlanMode; edited?: string; feedback?: string };
// What Claude reads of a plan sent back.
export function keepPlanning(feedback?: string) {
  return feedback?.trim()
    ? `The user has not approved the plan and wants you to keep planning. Their feedback:\n${feedback.trim()}`
    : 'The user has not approved the plan and wants you to keep planning.';
}
// A plan approved: the CLI carries it out in the mode chosen (Claude Code's own plan approval sets it the same
// way), and with the plan as the user changed it, which it writes back to the plan file and tells Claude of. The
// input shown is the plan carried out.
export function approvedPlan(
  mapper: Pick<ClaudeStream, 'tool'>,
  name: string,
  input: Record<string, unknown>,
  id: string,
  plan?: PlanDecision,
) {
  const updatedInput = plan?.edited ? { ...input, plan: plan.edited } : input;
  if (plan?.edited) mapper.tool(name, updatedInput, id);
  return {
    behavior: 'allow' as const,
    updatedInput,
    ...(plan?.mode
      ? {
          updatedPermissions: [
            { type: 'setMode' as const, mode: plan.mode, destination: 'session' as const },
          ],
        }
      : {}),
  };
}
// How long the CLI has to answer a stop before it is ended.
const INTERRUPT_MS = 5000;
// How long a CLI about to be ended has to say that it dropped its work; a service shutting down waits for it.
const DROP_MS = 1500;
// A CLI whose interrupt can drop the messages it holds as well.
const CANCEL_QUEUED_CAPABILITY = 'interrupt_cancel_queued_v1';
// What the SDK's requests take beyond its typings: `cancel_async_message` drops one message the CLI holds, an
// interrupt with `cancelQueued` all of them.
type Stoppable = {
  interrupt(options?: { cancelQueued: boolean }): Promise<unknown>;
  cancelAsyncMessage?(uuid: string): Promise<boolean>;
};
async function answered(request: Promise<unknown>, ms: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      request,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('control request unanswered')), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
// Has the CLI drop all it would still do: the turn under way, the background agents and the messages it holds. A CLI
// ended without this goes on for the two seconds the SDK leaves it to exit, retrying, running tools and taking
// messages up. An older CLI starts on a message it holds as soon as the turn stops, so there each is dropped first.
// Settles once the CLI answered, or did not in time.
export async function dropWork(
  cli: Stoppable,
  capabilities: string[],
  untaken: string[],
  ms = DROP_MS,
) {
  const one = capabilities.includes(CANCEL_QUEUED_CAPABILITY) ? [] : untaken;
  const requests = [
    ...one.map((id) => cli.cancelAsyncMessage?.(id)),
    cli.interrupt({ cancelQueued: true }),
  ];
  await answered(Promise.allSettled(requests), ms).catch(() => {});
}
// How long a CLI whose input has ended is given to exit by itself.
const EXIT_MS = 5000;
const loginExpiry = loginExpiryWarnings();
// The plan quota, held by login for every session and device; the service tells it which clients want it current.
export const quotas = new Quotas();
const quotaOf = (login: string) => (query: Query) => quotas.through(login, query);
// A session's figures as the user asks to see them, and why no quota came with them: `asked` reads it anew.
async function readMetrics(
  query: Query,
  login: string,
  asked: boolean,
  previous: NativeMetrics['usage'] = null,
) {
  const quota = quotas.through(login, query, { asked });
  const metrics = await nativeMetrics(query, undefined, { quota: () => quota, previous });
  return { metrics, unread: (await quota).error };
}
// The PATH of a session's CLI, with its own `ssh`, `scp` and `sftp` first (see `sessionSsh`).
export function sshPath(
  ssh: SshConnection | undefined,
  path = process.env.PATH ?? '',
): Record<string, string> {
  return ssh?.bin ? { PATH: path ? `${ssh.bin}${delimiter}${path}` : ssh.bin } : {};
}

// The Linux working directory of a session's project, which its sessions share as they would the project's own
// folder: the CLI keys native history, auto memory and project settings by it. A fork stays in the directory of
// the session it came from, which is where the CLI puts a fork's history.
export function nativeDirectory(dataDir: string, root: string) {
  return join(dataDir, 'native', root);
}

export function prepareNativeDirectory(options: ClaudeOptions, dataDir: string, sessionId: string) {
  const cwd = nativeDirectory(dataDir, sessionId);
  mkdirSync(cwd, { recursive: true, mode: 0o700 });
  const settingsDirectory = join(cwd, '.claude');
  mkdirSync(settingsDirectory, { recursive: true, mode: 0o700 });
  const localSettingsPath = join(settingsDirectory, 'settings.local.json');
  const settings = existsSync(localSettingsPath)
    ? JSON.parse(readFileSync(localSettingsPath, 'utf8'))
    : {};
  settings.cleanupPeriodDays = options.contextRetentionDays ?? 3650;
  writeFileSync(localSettingsPath, JSON.stringify(settings, null, 2) + '\n', { mode: 0o600 });
  return cwd;
}

// Why the CLI asks about a call: its reason, and whether one of its own safety checks asks. Bypassing permissions
// it asks about nothing else, so every ask then is one; otherwise the kind of reason says so, though a compound
// command's ask comes as its subcommands' results (the SDK passes the kind without typing it). A removal on one of
// the user's computers that the service has it ask about (`guarded`) stands for the same check there.
function asked(context: { decisionReason?: string }, mode: string | undefined, guarded = false) {
  const kind = (context as { decisionReasonType?: unknown }).decisionReasonType;
  const reason = context.decisionReason?.trim().slice(0, 4000);
  return {
    ...(reason ? { reason } : {}),
    ...(guarded || kind === 'safetyCheck' || mode === 'bypassPermissions'
      ? { safetyCheck: true }
      : {}),
  };
}

// The prompts Claude Code times in the auto and bypassPermissions modes are those of its removal checks; the service
// times the same, and its own that stand for them on the user's computers (`guarded`). An ask rule's prompt waits.
function timedAsk(
  context: { decisionReason?: string },
  mode: string | undefined,
  guarded: boolean,
  off: boolean,
) {
  if (off || (mode !== 'auto' && mode !== 'bypassPermissions')) return false;
  const kind = (context as { decisionReasonType?: unknown }).decisionReasonType;
  return guarded || (kind === 'safetyCheck' && /\brm\b/.test(context.decisionReason ?? ''));
}
// What Claude reads of a removal nobody approved in time, in the words Claude Code has for its own.
function unapproved(flagged: string | undefined, times?: number) {
  return (
    'Permission for this command was denied by a safety check, not by the user. The check stops removals that can ' +
    'delete far more than intended: a system, home or workspace directory, or a target it cannot resolve, such as a ' +
    'shell variable that, if unset or empty, turns this into `rm -rf /` or `rm -rf /*`. Only a person may approve ' +
    'such a removal, and no person did (the permission prompt timed out, or none was shown). ' +
    (times !== undefined
      ? `The prompt for such removals has already gone unanswered ${times} times in this session, so it was not shown again. `
      : '') +
    'The command was NOT run; do not claim it succeeded. Do not work around the check by splitting, scripting, or ' +
    're-issuing the removal through another tool or shell: the check exists because a removal like this can destroy ' +
    "the user's data, and getting past it would not make it safe. If the text below suggests a safe rewrite, run that " +
    'instead; it goes through the same check. Otherwise finish the rest of the task without this removal, tell the ' +
    `user what you wanted to delete and why, and leave the removal to them. What was flagged: ${flagged ?? 'this command'}`
  );
}

// The HTTP status of the request a turn failed on, which only a result of a turn that ran to it carries.
const errorStatus = (result: SDKResultMessage) =>
  'api_error_status' in result ? result.api_error_status : undefined;

export async function runClaude(
  options: ClaudeOptions,
  run: ClaudeRun,
): Promise<'completed' | 'failed' | 'cancelled'> {
  if (process.platform === 'win32') throw new Error('Native adapter must run on Linux.');
  const mapper = new ClaudeStream(run.emit, run.permissionMode, run.effort);
  const cwd = prepareNativeDirectory(options, run.dataDir, run.nativeRoot);
  if (run.resume && !(await getSessionInfo(run.sessionId, { dir: cwd }))) {
    run.emit({
      type: 'run.error',
      code: 'native_context_missing',
      ...said(phrase('service:run.contextMissing')),
    });
    return 'failed';
  }
  const abortController = new AbortController();
  let stderr = '',
    failure: Error | undefined;
  let session: Query | undefined;
  // The prompts the CLI took since the last turn ended; the OpenTelemetry records of their requests carry the same ids.
  let promptIds: string[] = [];
  const tally = questionTally();
  const written = cacheWrites();
  // Output tokens of every model call so far, subagents included, as the CLI's running total counts them; a turn's
  // share is the step from one result to the next. A resumed session's total already holds earlier runs.
  let outputSoFar: number | undefined = run.resume ? undefined : 0;
  // What the CLI says it supports, from the `init` that opens each turn.
  let capabilities: string[] = [];
  let settle: ReturnType<typeof setTimeout> | undefined;
  let exiting: ReturnType<typeof setTimeout> | undefined;
  let settled = false;
  // The user stopped the turn under way (`controls.interrupt`); `stoppedRun` once that ended the run.
  let stopping = false;
  let stoppedRun = false;
  // The calls the service has the CLI ask about: removals on the user's computers (see removal-check.ts).
  const guarded = new Set<string>();
  const untimed = countdownOff({ ...process.env, ...options.environment });
  // Aborting the SDK closes the CLI's input, so the CLI is told before. A run already settled has no work left.
  let ending: Promise<void> | undefined;
  const stop = () => {
    run.input.seal();
    if (!session || settled) return abortController.abort();
    ending = dropWork(session, capabilities, run.input.untaken).then(() => abortController.abort());
  };
  run.signal.addEventListener('abort', stop, { once: true });
  if (run.signal.aborted) stop();
  // query() starts the CLI before it returns: the one new child is it.
  const started = children();
  try {
    session = query({
      prompt: run.input.stream(),
      options: {
        cwd,
        pathToClaudeCodeExecutable: options.executable,
        abortController,
        includePartialMessages: true,
        permissionMode: run.permissionMode,
        // The SDK takes the mode that asks about nothing only with this said as well.
        allowDangerouslySkipPermissions: run.permissionMode === 'bypassPermissions',
        persistSession: true,
        systemPrompt: {
          type: 'preset',
          preset: 'claude_code',
          append: sessionPrompt(
            run.projectPath,
            run.sessionId,
            run.execution,
            options.help,
            run.mcpPrompt,
            run.memory?.shared,
          ),
          snapshot: false,
        },
        ...(run.resume
          ? { resume: run.sessionId }
          : { sessionId: run.sessionId, ...(run.title && { title: run.title }) }),
        model: run.model ?? options.model,
        effort: run.effort ?? undefined,
        // Newer models return no reasoning text unless a summary is asked for; headless runs ignore the
        // showThinkingSummaries setting, so this is the only switch. It follows that setting.
        extraArgs: thinkingShown() ? { 'thinking-display': 'summarized' } : {},
        ...sdkMcpOptions(run.mcpServers),
        settings: cliSettings(
          options.settingsPath,
          autoModeRules(run.projectPath, run.execution, cwd),
          options.help,
          run.memory?.directory,
          options.settings,
        ),
        // On the command line, as every CLI reads them; over stdin needs CLI 2.1.327 or later, and an older one the
        // user may have chosen would not start. The service's own hold no credential: an API key reaches the CLI in
        // its environment (see `credentialLaunch`). Said, it also keeps the SDK from warning that the default changes.
        settingsDelivery: 'argv',
        settingSources: ['user', 'project', 'local'],
        hooks: {
          // Claude Code asks about a removal of a drive, a home folder or the project in any permission mode, but sees
          // none in a command for one of the user's computers, which it hands to `ssh`; this has it ask all the same.
          PreToolUse: [
            {
              matcher: 'Bash|Monitor',
              hooks: [
                async (input) => {
                  try {
                    const answer = removalAsk(input, run.execution ? run.projectPath : undefined);
                    if (answer && 'tool_use_id' in input) guarded.add(input.tool_use_id);
                    return answer ?? {};
                  } catch {
                    return {};
                  }
                },
              ],
            },
          ],
          UserPromptSubmit: [
            {
              hooks: [
                async (input) => {
                  if (input.hook_event_name === 'UserPromptSubmit' && input.prompt_id)
                    promptIds.push(input.prompt_id);
                  return {};
                },
              ],
            },
          ],
        },
        maxTurns: options.maxTurns,
        env: { ...cliDefaults, ...process.env, ...options.environment, ...sshPath(run.ssh) },
        stderr: (text) => {
          stderr = (stderr + text).slice(-8192);
        },
        canUseTool: async (name, input, context) => {
          const tool = mapper.tool(name, input, context.toolUseID);
          const question = name === 'AskUserQuestion';
          // Claude asks to carry out the plan it wrote; the CLI has put the plan in the input.
          const planned = name === 'ExitPlanMode';
          const mode = mapper.mode ?? run.permissionMode;
          const removal = guarded.has(context.toolUseID);
          const why = question || planned ? undefined : asked(context, mode, removal);
          const { allowed, answers, unanswered, plan, expired } =
            context.signal.aborted || run.signal.aborted
              ? { allowed: false }
              : await run.approve(
                  tool.id,
                  question ? 'question' : planned ? 'plan' : 'approval',
                  why,
                  !!why && timedAsk(context, mode, removal, untimed),
                );
          if (question && unanswered) {
            // A CLI that knows of it is told how the question went: the tool's result says so, and Claude reads
            // the answer given for each question. An older one refuses an answer that says it.
            const said = UNANSWERED[unanswered];
            if (!capabilities.includes(UNANSWERED_CAPABILITY))
              return { behavior: 'deny', message: said };
            const asked = Array.isArray(input.questions)
              ? (input.questions as { question?: unknown }[])
                  .map((item) => item?.question)
                  .filter((text): text is string => typeof text === 'string')
              : [];
            return {
              behavior: 'allow',
              updatedInput: {
                ...input,
                answers: Object.fromEntries(asked.map((text) => [text, said])),
                annotations: Object.fromEntries(asked.map((text) => [text, { unanswered }])),
              },
            };
          }
          tool.denied = !allowed;
          if (!allowed)
            return {
              behavior: 'deny',
              message: expired
                ? unapproved(why?.reason, expired.times)
                : question
                  ? 'The user declined to answer.'
                  : planned
                    ? keepPlanning(plan?.feedback)
                    : 'The user denied or cancelled this request.',
            };
          if (planned) return approvedPlan(mapper, name, input, context.toolUseID, plan);
          // The official tool takes the user's choices as `answers`, keyed by question text.
          return {
            behavior: 'allow',
            updatedInput: question && answers ? { ...input, answers } : input,
          };
        },
      },
    });
    for (const pid of children()) if (!started.has(pid)) expendable(pid);
    const initialized = await session.initializationResult();
    const login = loginOf(initialized.account);
    // The commands change while the run goes on: each turn's `init` names those bound to the CLI's terminal, and
    // skills found on the way bring a new list. A change is passed on once.
    let commands = initialized.commands;
    let terminal: string[] = [];
    let offered = '';
    const offer = () => {
      const payload = nativeCapabilities(
        initialized.models,
        initialized.account,
        commands,
        run.model ?? options.model ?? safeReadNativeSettings()?.model ?? undefined,
        terminal,
      );
      const key =
        payload.type === 'native.capabilities' ? JSON.stringify(payload.commandDetails) : '';
      if (key === offered || run.signal.aborted) return;
      offered = key;
      run.emit(payload);
    };
    offer();
    let metrics: NativeMetrics | undefined;
    let refresh: Promise<void> | undefined;
    let refreshedAt = 0;
    const running = session;
    run.controls.stopTask = (taskId) => running.stopTask(taskId);
    run.controls.backgroundTask = (toolId) => running.backgroundTasks(toolId);
    // A CLI that does not answer in a few seconds is ended instead, as a stop always did.
    run.controls.interrupt = async () => {
      if (stopping) return;
      stopping = true;
      mapper.stopping = true;
      await answered(running.interrupt(), INTERRUPT_MS);
    };
    const queue: Stoppable = running;
    if (typeof queue.cancelAsyncMessage === 'function')
      run.input.recall = (id) => queue.cancelAsyncMessage!(id);
    let mcpKey = JSON.stringify(run.mcpServers ?? {});
    let mcpUpdate = Promise.resolve();
    run.controls.setMcpServers = (servers, displayNames) => {
      const update = mcpUpdate.then(async () => {
        const key = JSON.stringify(servers);
        if (run.signal.aborted || key === mcpKey) return;
        const { errors } = await running.setMcpServers(servers);
        mcpKey = key;
        run.mcpServers = servers;
        run.mcpDisplayNames = displayNames;
        if (!run.signal.aborted && run.onMcpFailed)
          run.onMcpFailed(
            failedInjectedMcps(
              Object.keys(errors).map((name) => ({ name, status: 'failed' })),
              servers,
              displayNames,
            ),
          );
      });
      mcpUpdate = update.catch(() => {});
      return update;
    };
    run.onMcpReady?.();
    run.controls.refresh = async (asked = false) => {
      const { metrics: payload, unread } = await readMetrics(running, login, asked, metrics?.usage);
      if (payload.type === 'native.metrics') metrics = payload;
      if (!run.signal.aborted) run.emit(payload);
      return unread;
    };
    // Background Bash tasks and subagents live in the CLI process, and the completion of one starts a turn of
    // its own. Closing the CLI with the turn that started them would kill them, so the run stays open until
    // none is left.
    let background = 0;
    let idle = false;
    let told = false;
    let turnStartedAt = Date.now();
    // What each background task last said of itself, and when it was passed on.
    const progress = new Map<string, { said: string; at: number }>();
    const agents = new AgentTasks();
    // When the plan quota resets, while the CLI's last request was refused by it. The CLI says so whenever it changes,
    // of subagents' requests as well: a turn that ends as refused is what counts.
    let refusedUntil: number | undefined;
    for await (const message of session) {
      if (run.agent) agents.observe(message, run.agent);
      if (message.type === 'rate_limit_event') {
        quotas.observe(login, message);
        const { status, resetsAt } = message.rate_limit_info;
        refusedUntil = status === 'rejected' && resetsAt ? resetsAt * 1000 : undefined;
      }
      if (message.type === 'system' && message.subtype === 'init') {
        capabilities = message.capabilities ?? [];
        terminal = message.terminal_slash_commands ?? [];
        offer();
        if (!run.signal.aborted && run.mcpServers && run.onMcpFailed) {
          run.onMcpFailed(
            failedInjectedMcps(message.mcp_servers, run.mcpServers, run.mcpDisplayNames),
          );
        }
      }
      if (message.type === 'system' && message.subtype === 'commands_changed') {
        commands = message.commands;
        offer();
      }
      if (message.type === 'system' && message.subtype === 'task_progress' && !run.signal.aborted) {
        const tool = message.last_tool_name?.slice(0, 100);
        const summary = message.summary?.slice(0, 300);
        const said = `${tool}\n${summary}`;
        const last = progress.get(message.task_id);
        // A task reports every few moments; the same word again is passed on at most every two seconds.
        if (!last || last.said !== said || Date.now() - last.at >= 2000) {
          progress.set(message.task_id, { said, at: Date.now() });
          run.emit({
            type: 'native.progress',
            taskId: message.task_id,
            tool,
            toolUses: message.usage.tool_uses,
            summary,
          });
        }
      }
      if (message.type === 'system' && message.subtype === 'background_tasks_changed') {
        const tasks = message.tasks.filter((task) => !task.ambient);
        background = tasks.length;
        for (const id of progress.keys())
          if (!tasks.some((task) => task.task_id === id)) progress.delete(id);
        if (!run.signal.aborted)
          run.emit({
            type: 'native.tasks',
            tasks: tasks.map((task) => ({
              id: task.task_id,
              kind: task.task_type,
              description: task.description,
            })),
          });
        // The turn a finished task starts follows at once, announced by the CLI's `init`. When none does,
        // as after the user ended the last task, nothing is left to wait for.
        clearTimeout(settle);
        if (idle && !background)
          settle = setTimeout(() => {
            settled = true;
            run.input.close();
            running.close();
          }, 3000);
      } else if (
        (message.type === 'system' && message.subtype === 'init') ||
        (['user', 'assistant', 'stream_event'].includes(message.type) &&
          !('parent_tool_use_id' in message && message.parent_tool_use_id) &&
          !('agent_id' in message && message.agent_id))
      ) {
        if (told && !run.signal.aborted) run.waiting(false);
        told = false;
        idle = false;
        clearTimeout(settle);
      }
      // Which messages the CLI took and which it dropped is heard to the end, for the user to know.
      run.input.observe(message);
      if (!run.signal.aborted) mapper.accept(message);
      // Context grows with every model call; show it during a long turn, not only once the turn ends.
      if (
        message.type === 'assistant' &&
        !refresh &&
        !run.signal.aborted &&
        Date.now() - refreshedAt >= 5000
      ) {
        refreshedAt = Date.now();
        // The quota comes as the service holds it, which reads it anew only when due (see `Quotas`).
        refresh = nativeMetrics(session, undefined, {
          quota: quotaOf(login),
          previous: metrics?.usage,
        })
          .then(
            (payload) => {
              if (payload?.type !== 'native.metrics' || !payload.context || run.signal.aborted)
                return;
              metrics = payload;
              run.emit(payload);
            },
            () => {},
          )
          .finally(() => {
            refresh = undefined;
          });
      }
      if (message.type === 'result') {
        const endedAt = Date.now();
        const stopped = stopping;
        stopping = false;
        const done = run.input.endTurn(message, background > 0, stopped);
        await refresh;
        // Stopped, the run ends so, unless what the user sent meanwhile goes on: then the turn says where it stopped.
        if (stopped && !done && !run.signal.aborted)
          run.emit({ type: 'turn.stopped', reason: phrase('service:stopped.userNative') });
        if (stopped && done) stoppedRun = true;
        if (refusedUntil && message.is_error && errorStatus(message) === 429)
          run.limited?.(refusedUntil);
        const outputTotal = Object.values(message.modelUsage ?? {}).reduce(
          (sum, model) => sum + model.outputTokens,
          0,
        );
        const turnOutput =
          outputSoFar === undefined || outputTotal < outputSoFar
            ? (message.usage?.output_tokens ?? 0)
            : outputTotal - outputSoFar;
        outputSoFar = outputTotal;
        // Both are read every turn: the totals are counted from the turn before.
        const grown = written(message.modelUsage);
        const ttl = cacheTtl(message.usage) ?? grown;
        if (!run.signal.aborted) {
          // A turn that merged several messages answers them all; the last one is where the reply is shown.
          const answered = message.user_message_uuids ?? [message.user_message_uuid];
          const question = tally({
            messageId: answered.filter((id) => id).at(-1),
            startedAt: turnStartedAt,
            requests: mapper.requests,
            outputTokens: turnOutput,
            promptIds,
          });
          run.turnEnded({ ...question, endedAt, background: background > 0 });
        }
        turnStartedAt = endedAt;
        mapper.requests = 0;
        promptIds = [];
        if (!run.signal.aborted) {
          try {
            const payload = await nativeMetrics(session, message, { quota: quotaOf(login) });
            if (payload.type === 'native.metrics') {
              metrics = payload;
              run.emit(ttl ? { ...payload, cacheTtl: ttl } : payload);
            } else run.emit(payload);
          } catch {
            run.emit({ type: 'native.notice', text: phrase('service:notice.metricsFailed') });
          }
          const expiry = loginExpiry(message.credential_expires_at);
          if (expiry) run.emit({ type: 'native.notice', text: expiry });
        }
        if (run.signal.aborted) {
          // Leaving the loop closes the CLI, which has to be told first.
          await ending;
          break;
        }
        if (done) {
          // The CLI ends once its input does, and says on the way out what it could not save (`session_writes_lost`),
          // so it is heard out for a few seconds rather than stopped. The run's outcome is known already: how the
          // process ends does not change it.
          settled = true;
          run.input.close();
          exiting = setTimeout(() => running.close(), EXIT_MS);
          continue;
        }
        idle = true;
        if (background) {
          told = true;
          run.waiting(true);
        }
      }
    }
  } catch (error) {
    if (!settled)
      failure = error instanceof Error ? error : new Error('Native SDK process failed.');
  } finally {
    clearTimeout(settle);
    clearTimeout(exiting);
    run.controls.refresh = undefined;
    run.controls.stopTask = undefined;
    run.controls.backgroundTask = undefined;
    run.controls.interrupt = undefined;
    run.controls.setMcpServers = undefined;
    await ending;
    run.input.close();
    session?.close();
    run.signal.removeEventListener('abort', stop);
  }
  const context = await getSessionInfo(run.sessionId, { dir: cwd });
  run.emit(nativeContext(run.sessionId, context));
  const title = nativeTitle(context);
  if (title) run.emit(title);
  for (const tool of mapper.tools.values())
    if (!tool.finished) {
      const { message: output, phrase: note } = said(phrase('service:tool.endedUnknown'));
      run.emit({
        type: 'tool.result',
        toolId: tool.id,
        status: 'unknown',
        output,
        phrase: note,
        exitCode: null,
      });
    }
  if (run.signal.aborted || stoppedRun) return 'cancelled';
  if (failure || !mapper.result) {
    run.emit({
      type: 'run.error',
      code: 'cli_process_failed',
      message: failure?.message ?? (stderr.trim() || 'Claude Code exited without a result.'),
    });
    return 'failed';
  }
  return mapper.result.failed ? 'failed' : 'completed';
}

export async function readNativeStatus(
  options: ClaudeOptions,
  dataDir: string,
  nativeRoot: string,
  sessionId: string,
  signal: AbortSignal,
  // The user asked on the account page; `previous` is the session's last totals, kept if no new ones come. Without
  // `resume` the CLI does not take up the native session, which a terminal may hold.
  {
    asked = false,
    previous = null,
    resume = true,
  }: { asked?: boolean; previous?: NativeMetrics['usage']; resume?: boolean } = {},
) {
  const cwd = prepareNativeDirectory(options, dataDir, nativeRoot);
  const saved = resume && (await getSessionInfo(sessionId, { dir: cwd }));
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => {
    release = resolve;
  });
  async function* input(): AsyncGenerator<SDKUserMessage> {
    await waiting;
  }
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal.addEventListener('abort', abort, { once: true });
  if (signal.aborted) abort();
  const timer = setTimeout(abort, 15000);
  let process: Query | undefined;
  let drain: Promise<void> | undefined;
  try {
    process = query({
      prompt: input(),
      options: {
        cwd,
        pathToClaudeCodeExecutable: options.executable,
        ...(saved ? { resume: sessionId } : {}),
        abortController: controller,
        settings: cliSettings(
          options.settingsPath,
          undefined,
          undefined,
          undefined,
          options.settings,
        ),
        settingsDelivery: 'argv',
        settingSources: ['user', 'project', 'local'],
        env: { ...cliDefaults, ...globalThis.process.env, ...options.environment },
      },
    });
    // Keep draining while control requests are in flight; no model prompt is submitted.
    const session = process;
    drain = (async () => {
      for await (const _message of session) {
      }
    })().catch(() => {});
    const initialized = await process.initializationResult();
    const login = loginOf(initialized.account);
    const { metrics, unread } = await readMetrics(process, login, asked, previous);
    const capabilities = nativeCapabilities(
      initialized.models,
      initialized.account,
      initialized.commands,
      options.model ?? safeReadNativeSettings()?.model ?? undefined,
    );
    return { events: [capabilities, metrics], unread };
  } finally {
    clearTimeout(timer);
    release();
    process?.close();
    signal.removeEventListener('abort', abort);
    await drain;
  }
}
