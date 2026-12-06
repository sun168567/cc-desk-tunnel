import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { idleCompactionSchema } from '@cc-desk-tunnel/protocol';
import type { EventPayload, IdleCompaction } from '@cc-desk-tunnel/protocol';

type Metrics = Extract<EventPayload, { type: 'native.metrics' }>;

export const IDLE_COMPACTION: IdleCompaction = {
  enabled: false,
  afterMinutes: 50,
  minTokens: 100_000,
};
// The one-hour cache lasts from the turn's last request. A compaction is sent with a minute to spare, as after the
// service restarted late in the hour; past that it would read the whole context anew, and is left out.
const LASTS_MS = 3_600_000;
const SPARE_MS = 60_000;
// A terminal's CLI compacts its session by itself at nine tenths of the hour (see `terminalSettings`), but not every
// time: under 100,000 tokens, whatever the setting, and not when its own checks fail. What it left is compacted at
// this point, past the CLI's time and its compaction's, with three minutes to go; once compacted the session has no
// turn left to compact (see `lastCachedTurn`), so it is not compacted twice. Until the CLI's prompt is free it is
// tried again every half minute.
const TERMINAL_MS = 56 * 60_000;
const AGAIN_MS = 30_000;

const file = (directory: string) => join(directory, 'idle-compaction.json');

// The service's own setting, kept with its sessions. A file it cannot read is the defaults.
export function readIdleCompaction(directory: string): IdleCompaction {
  try {
    return idleCompactionSchema.parse({
      ...IDLE_COMPACTION,
      ...JSON.parse(readFileSync(file(directory), 'utf8')),
    });
  } catch {
    return { ...IDLE_COMPACTION };
  }
}

export function writeIdleCompaction(directory: string, values: Partial<IdleCompaction>) {
  const next = idleCompactionSchema.parse({ ...readIdleCompaction(directory), ...values });
  writeFileSync(`${file(directory)}.new`, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
  renameSync(`${file(directory)}.new`, file(directory));
  return next;
}

// How long the prompt cache a turn wrote lasts, as its requests were billed (the API's usage says how much of what it
// wrote is kept for an hour and how much for five minutes); nothing when it wrote none.
export function cacheTtl(usage: unknown): '5m' | '1h' | undefined {
  const written = (
    usage as
      | {
          cache_creation?: {
            ephemeral_1h_input_tokens?: number;
            ephemeral_5m_input_tokens?: number;
          } | null;
        }
      | undefined
  )?.cache_creation;
  if ((written?.ephemeral_1h_input_tokens ?? 0) > 0) return '1h';
  if ((written?.ephemeral_5m_input_tokens ?? 0) > 0) return '5m';
  return undefined;
}

// The same for a result whose usage does not break its cache writes down, from the session's running totals by
// lifetime (CLI 2.1.311 and later): what they grew by since the turn before. The first turn a run hears of compares
// with nothing, so a resumed session's earlier writes count for it.
export function cacheWrites() {
  let before = { hour: 0, minutes: 0 };
  return (
    modelUsage:
      | Record<
          string,
          {
            cacheCreationEphemeral1hInputTokens?: number;
            cacheCreationEphemeral5mInputTokens?: number;
          }
        >
      | undefined,
  ): '5m' | '1h' | undefined => {
    const values = Object.values(modelUsage ?? {});
    const now = {
      hour: values.reduce(
        (sum, value) => sum + (value.cacheCreationEphemeral1hInputTokens ?? 0),
        0,
      ),
      minutes: values.reduce(
        (sum, value) => sum + (value.cacheCreationEphemeral5mInputTokens ?? 0),
        0,
      ),
    };
    const grew = { hour: now.hour > before.hour, minutes: now.minutes > before.minutes };
    before = now;
    return grew.hour ? '1h' : grew.minutes ? '5m' : undefined;
  };
}

// When a session whose turn ended at `endedAt` is to be compacted: `afterMinutes` later, if that turn wrote a one-hour
// cache and the context holds `minTokens` or more; otherwise never (null).
export function compactionDue(settings: IdleCompaction, endedAt: number, metrics: Metrics) {
  const tokens = metrics.context?.usedTokens;
  if (!settings.enabled || metrics.cacheTtl !== '1h' || tokens === undefined) return null;
  if (tokens < settings.minTokens) return null;
  return endedAt + settings.afterMinutes * 60_000;
}

// One timer per session, set when a turn ends and cleared by whatever comes first: another message, a terminal, the
// setting changed. `fire` compacts the session as the compact button does, or says it cannot yet (false); `held`
// is a session a terminal holds.
export class IdleCompactions {
  settings: IdleCompaction;
  // A session's timer, kept while it fires too, so that one cancelled meanwhile is not tried again.
  private timers = new Map<string, { timer?: ReturnType<typeof setTimeout> }>();
  private directory: string;
  private fire: (sessionId: string) => boolean | void | Promise<boolean | void>;
  constructor(
    directory: string,
    fire: (sessionId: string) => boolean | void | Promise<boolean | void>,
  ) {
    this.directory = directory;
    this.fire = fire;
    this.settings = readIdleCompaction(directory);
  }
  update(values: Partial<IdleCompaction>) {
    this.settings = writeIdleCompaction(this.directory, values);
    this.clear();
    return this.settings;
  }
  arm(sessionId: string, endedAt: number, metrics: Metrics, now = Date.now(), held = false) {
    this.cancel(sessionId);
    const due = compactionDue(this.settings, endedAt, metrics);
    const lapses = endedAt + LASTS_MS - SPARE_MS;
    if (due === null || now >= lapses) return;
    const armed = {};
    this.timers.set(sessionId, armed);
    this.wait(sessionId, armed, (held ? Math.max(due, endedAt + TERMINAL_MS) : due) - now, lapses);
  }
  private wait(
    sessionId: string,
    armed: { timer?: ReturnType<typeof setTimeout> },
    ms: number,
    lapses: number,
  ) {
    const then = (done: boolean | void) => {
      if (this.timers.get(sessionId) !== armed) return;
      if (done === false && Date.now() + AGAIN_MS < lapses)
        this.wait(sessionId, armed, AGAIN_MS, lapses);
      else this.timers.delete(sessionId);
    };
    armed.timer = setTimeout(
      () => {
        armed.timer = undefined;
        const done = Date.now() < lapses ? this.fire(sessionId) : true;
        if (done instanceof Promise) void done.then(then, () => then(true));
        else then(done);
      },
      Math.max(0, ms),
    );
    armed.timer.unref?.();
  }
  armed(sessionId: string) {
    return this.timers.has(sessionId);
  }
  cancel(sessionId: string) {
    clearTimeout(this.timers.get(sessionId)?.timer);
    this.timers.delete(sessionId);
  }
  clear() {
    for (const { timer } of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }
}
