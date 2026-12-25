import type { SessionStore } from './store.ts';

// A little after the reset, so that the account is sure to be let through. What cannot be taken up then (its computer
// is away, no room for another run, a prompt in use) is tried again until long after, and then left to the user. One
// session at a time: they all wait for the same reset.
export const LIMIT_TIMES = {
  afterMs: 30_000,
  againMs: 30_000,
  lapsesMs: 30 * 60_000,
  apartMs: 5_000,
};
// A weekly limit days away is no wait the user still has in mind.
const FARTHEST_MS = 24 * 3_600_000;
// How often in a row a session is taken up, only to be refused again, before that too is left to the user.
const TIMES = 3;
// A suspended machine's timers stand still, so the clock is looked at at least this often.
const LOOK_MS = 60_000;

type Wait = { resetsAt: number; times: number; next: number };
type Hooks = {
  // Whether the user has Claude Code wait for the reset at all (`autoContinueAtUsageLimit`).
  wanted: () => boolean;
  // Takes the session up; false while it cannot be. `due`: whether it is still to be, asked after anything awaited.
  resume: (sessionId: string, due: () => boolean) => boolean | Promise<boolean>;
  // What the session shows of it changed.
  changed: (sessionId: string) => void;
  // The wait ended and the session was not taken up.
  dropped: (sessionId: string) => void;
};

// The sessions whose last turn the plan quota ended, which the service takes up again once it resets. A wait is the
// session's, whoever sent the message, and ends with anything else that starts there. It is kept with the session and
// outlives a restart of the service. The CLI of a terminal waits by itself: of that, only the reset is shown.
export class UsageLimits {
  private waits = new Map<string, Wait>();
  // How many times in a row a session was taken up, while its turn goes on.
  private times = new Map<string, number>();
  private timer?: ReturnType<typeof setTimeout>;
  // Until then no other session is taken up.
  private clear = 0;
  private taking?: string;
  // The resets shown for terminals.
  private shown = new Map<string, number>();
  private closed = false;
  private store: SessionStore;
  private hooks: Hooks;
  private ms: typeof LIMIT_TIMES;
  constructor(store: SessionStore, hooks: Hooks, ms: Partial<typeof LIMIT_TIMES> = {}) {
    this.store = store;
    this.hooks = hooks;
    this.ms = { ...LIMIT_TIMES, ...ms };
  }
  // Goes on with the waits kept from before the service started.
  start() {
    for (const { sessionId, resetsAt, times } of this.store.waits())
      this.waits.set(sessionId, { resetsAt, times, next: resetsAt + this.ms.afterMs });
    for (const [sessionId, wait] of this.waits) if (this.lapsed(wait)) this.cancel(sessionId);
    this.arm();
  }
  waiting(sessionId: string) {
    return this.waits.has(sessionId);
  }
  // Whether the session shows a reset at all, its own or that of its terminal.
  limited(sessionId: string) {
    return this.waits.has(sessionId) || this.shown.has(sessionId);
  }
  // A turn was refused until `resetsAt`. Whether the session waits for it.
  refused(sessionId: string, resetsAt: number) {
    const now = Date.now();
    const times = this.times.get(sessionId) ?? 0;
    this.times.delete(sessionId);
    const wait = {
      resetsAt,
      times,
      // Refused past the reset already, as by a clock that differs: not again at once.
      next: Math.max(resetsAt + this.ms.afterMs, now + this.ms.againMs),
    };
    if (times >= TIMES || resetsAt - now > FARTHEST_MS || this.lapsed(wait) || !this.hooks.wanted())
      return false;
    this.waits.set(sessionId, wait);
    this.store.saveLimit(sessionId, resetsAt, times);
    this.hooks.changed(sessionId);
    this.arm();
    return true;
  }
  // A turn ended otherwise: the next refusal is the first again.
  settled(sessionId: string) {
    this.times.delete(sessionId);
  }
  // Ends the wait, if there is one: the user stopped it, or something else began in the session.
  cancel(sessionId: string) {
    // What being taken up records is no such thing.
    if (this.taking === sessionId) return;
    this.times.delete(sessionId);
    if (!this.waits.delete(sessionId)) return;
    this.forget(sessionId);
    this.hooks.dropped(sessionId);
    this.arm();
  }
  cancelAll(of: (sessionId: string) => boolean = () => true) {
    for (const sessionId of [...this.waits.keys()]) if (of(sessionId)) this.cancel(sessionId);
  }
  // A turn began in the session's terminal, or the terminal ended.
  begun(sessionId: string) {
    this.cancel(sessionId);
    this.show(sessionId);
  }
  // The reset a terminal's own CLI waits for, until it passed or there is none any more.
  show(sessionId: string, resetsAt?: number) {
    const at = resetsAt !== undefined && resetsAt > Date.now() ? resetsAt : undefined;
    if (this.waits.has(sessionId) || this.shown.get(sessionId) === at) return;
    if (at === undefined) this.shown.delete(sessionId);
    else {
      this.shown.set(sessionId, at);
      const over = () => {
        if (!this.closed && this.shown.get(sessionId) === at) this.show(sessionId);
      };
      setTimeout(over, Math.min(at - Date.now(), 2 ** 31 - 1)).unref?.();
    }
    this.store.saveLimit(sessionId, at);
    this.hooks.changed(sessionId);
  }
  // The waits stay kept, for the service to go on with once it is back.
  close() {
    this.closed = true;
    clearTimeout(this.timer);
  }
  private forget(sessionId: string) {
    this.store.saveLimit(sessionId);
    this.hooks.changed(sessionId);
  }
  private lapsed(wait: Pick<Wait, 'resetsAt'>) {
    return Date.now() >= wait.resetsAt + this.ms.lapsesMs;
  }
  private arm() {
    clearTimeout(this.timer);
    if (!this.waits.size || this.closed) return;
    const next = Math.max(this.clear, Math.min(...[...this.waits.values()].map((w) => w.next)));
    this.timer = setTimeout(
      () => void this.take(),
      Math.min(Math.max(0, next - Date.now()), LOOK_MS),
    );
    this.timer.unref?.();
  }
  private async take() {
    const now = Date.now();
    const due = [...this.waits].filter(([, wait]) => wait.next <= now);
    const [sessionId, wait] = due.sort(([, a], [, b]) => a.next - b.next)[0] ?? [];
    if (!sessionId || !wait || this.clear > now) return this.arm();
    if (this.lapsed(wait) || !this.hooks.wanted()) return this.cancel(sessionId);
    this.clear = now + this.ms.apartMs;
    const waits = () => this.waits.get(sessionId) === wait;
    let taken = false;
    try {
      this.taking = sessionId;
      const attempt = this.hooks.resume(sessionId, waits);
      this.taking = undefined;
      taken = await attempt;
    } catch (error) {
      console.error(
        `Continuing after the usage limit: ${error instanceof Error ? error.message : String(error)}`,
      );
    } finally {
      this.taking = undefined;
    }
    if (waits()) {
      if (taken) {
        this.waits.delete(sessionId);
        this.times.set(sessionId, wait.times + 1);
        this.forget(sessionId);
      } else wait.next = Date.now() + this.ms.againMs;
    }
    this.arm();
  }
}
