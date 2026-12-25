// The service's side of the `sql` command: each query in a process of its own (sql-process.ts), so that one which
// reads everything keeps the service itself from nothing, one at a time. The database is never opened a second time
// in the service's own process.
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { expendable } from './memory.ts';
import type { SqlOutcome } from './sql-process.ts';

const PROCESS = fileURLToPath(new URL('sql-process.ts', import.meta.url));
export const QUERY_MS = 10_000;
export const MAX_WAITING = 8;

export type SqlAnswer = SqlOutcome | { outcome: 'timeout' | 'busy' | 'died' | 'withdrawn' };
type Job = {
  sql: string;
  resolve: (answer: SqlAnswer) => void;
  // Of a query under way: its process, and what ending it comes to.
  child?: ChildProcess;
  ended?: SqlAnswer;
};

export class SqlQueries {
  private path: string;
  private limitMs: number;
  // The first one runs, the others wait.
  private jobs: Job[] = [];
  private closed = false;
  private idle: (() => void)[] = [];
  constructor(path: string, limitMs = QUERY_MS) {
    this.path = path;
    this.limitMs = limitMs;
  }
  // The outcome of a query, `''` for the list of tables. Aborted, it is ended or not begun.
  run(sql: string, signal: AbortSignal) {
    if (this.closed || signal.aborted) return Promise.resolve<SqlAnswer>({ outcome: 'withdrawn' });
    if (this.jobs.length > MAX_WAITING) return Promise.resolve<SqlAnswer>({ outcome: 'busy' });
    return new Promise<SqlAnswer>((resolve) => {
      const job: Job = { sql, resolve };
      signal.addEventListener('abort', () => this.end(job, { outcome: 'withdrawn' }), {
        once: true,
      });
      this.jobs.push(job);
      if (this.jobs[0] === job) this.start(job);
    });
  }
  // Ends the query under way and those waiting; done once no process is left.
  async close() {
    this.closed = true;
    for (const job of this.jobs.slice()) this.end(job, { outcome: 'withdrawn' });
    if (this.jobs.length) await new Promise<void>((resolve) => this.idle.push(resolve));
  }
  private end(job: Job, answer: SqlAnswer) {
    if (!this.jobs.includes(job)) return;
    job.ended ??= answer;
    // The answer to one under way comes once its process is gone.
    if (job.child) job.child.kill('SIGKILL');
    else this.finish(job, answer);
  }
  private finish(job: Job, answer: SqlAnswer) {
    const at = this.jobs.indexOf(job);
    if (at < 0) return;
    this.jobs.splice(at, 1);
    job.resolve(answer);
    if (at === 0 && this.jobs[0]) this.start(this.jobs[0]);
    if (!this.jobs.length) for (const resolve of this.idle.splice(0)) resolve();
  }
  private start(job: Job) {
    // The process gets none of the service's environment, which holds what the service and the CLIs sign in with, nor
    // the options Node was started with. Without the signal's debugger, nothing that may send it a signal can have it
    // run code of its own.
    const child = spawn(
      process.execPath,
      ['--disable-sigusr1', '--no-warnings', '--max-old-space-size=128', PROCESS, this.path],
      {
        env: process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {},
        stdio: ['pipe', 'pipe', 'ignore'],
        windowsHide: true,
      },
    );
    job.child = child;
    expendable(child.pid);
    const timer = setTimeout(() => this.end(job, { outcome: 'timeout' }), this.limitMs);
    let output = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => (output += chunk));
    // Its input stays open for as long as the service wants the answer: the process ends when it closes.
    child.stdin.on('error', () => {});
    child.stdin.write(`${JSON.stringify(job.sql)}\n`);
    const done = () => {
      clearTimeout(timer);
      let answer = job.ended;
      if (!answer)
        try {
          answer = JSON.parse(output) as SqlOutcome;
        } catch {
          answer = { outcome: 'died' };
        }
      this.finish(job, answer);
    };
    child.once('error', done);
    child.once('close', done);
  }
}
