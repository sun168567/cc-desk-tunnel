// Claude Code puts a time limit on a safety check's prompt in the auto and bypassPermissions modes, so that an
// unattended session keeps working: two minutes, then the command is denied and Claude told what to do instead; and
// after three such prompts have run out in a session, the next are denied without asking. A person answering one, or
// stopping its countdown, or sending a new message starts the count over. The service does the same for the prompts
// it shows for the CLI (claude.ts says which are timed), one count to a run, which a new message starts.
export const COUNTDOWN_MS = 120_000;
export const MAX_EXPIRED = 3;

export class Countdowns {
  private expired = 0;
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly ms: number;
  constructor(ms = COUNTDOWN_MS) {
    this.ms = ms;
  }
  // How many have run out, once that many that the next is denied at once.
  capped() {
    return this.expired >= MAX_EXPIRED ? this.expired : undefined;
  }
  // Starts the countdown of an approval, `expire` told how many have run out with it; returns its deadline.
  start(approvalId: string, expire: (times: number) => void) {
    const timer = setTimeout(() => {
      this.timers.delete(approvalId);
      this.expired += 1;
      expire(this.expired);
    }, this.ms);
    timer.unref?.();
    this.timers.set(approvalId, timer);
    return Date.now() + this.ms;
  }
  // Whether the approval is counting down still.
  running(approvalId: string) {
    return this.timers.has(approvalId);
  }
  // A person is there: the countdown stops, the approval waits for them, and the count starts over. Answered, an
  // approval that had a countdown does the same.
  stop(approvalId: string) {
    const timer = this.timers.get(approvalId);
    if (!timer) return false;
    clearTimeout(timer);
    this.timers.delete(approvalId);
    this.expired = 0;
    return true;
  }
  // A new message.
  reset() {
    this.expired = 0;
  }
  // The run is over: no countdown goes on.
  clear() {
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
  }
}

// `CLAUDE_CODE_DISABLE_DANGEROUS_RM_TIMEOUT` takes the time limit off, in the service as in the CLI.
export function countdownOff(environment: Record<string, string | undefined>) {
  const value = environment.CLAUDE_CODE_DISABLE_DANGEROUS_RM_TIMEOUT?.trim().toLowerCase();
  return !!value && value !== '0' && value !== 'false';
}
