import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { totalmem } from 'node:os';

// What one Claude Code process comes to once it has worked a while: some 250 MB, and a little room.
export const CLI_MEMORY = 300 * 2 ** 20;

function read(path: string) {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
}

// The memory each cgroup v2 group the service runs in still allows, from its own up to the root: a container's
// or a service unit's limit. Page cache it could drop counts as free, as MemAvailable counts it; `swap` is the swap
// the group may still use (unlimited where it sets none).
function groupsLeft(root: string) {
  const own = read(`${root}/proc/self/cgroup`)
    ?.split('\n')
    .find((line) => line.startsWith('0::'))
    ?.slice(3)
    .trim();
  if (own === undefined) return [];
  const left: { max: number; left: number; swap: number }[] = [];
  for (let path = own; ; path = path.slice(0, path.lastIndexOf('/'))) {
    const dir = `${root}/sys/fs/cgroup${path === '/' ? '' : path}`;
    const max = Number(read(`${dir}/memory.max`));
    const current = Number(read(`${dir}/memory.current`));
    if (Number.isFinite(max) && Number.isFinite(current)) {
      const cache = Number(read(`${dir}/memory.stat`)?.match(/^inactive_file (\d+)$/m)?.[1] ?? 0);
      const swap =
        Number(read(`${dir}/memory.swap.max`)) - Number(read(`${dir}/memory.swap.current`));
      left.push({
        max,
        left: max - current + cache,
        swap: Number.isFinite(swap) ? swap : Infinity,
      });
    }
    if (path === '/' || !path) return left;
  }
}

/** The memory the service has: the machine's, or its container's limit when that is lower. */
export function memoryTotal(root = '') {
  return Math.min(totalmem(), ...groupsLeft(root).map((group) => group.max));
}

/**
 * The memory a new process can still take: what is available, and the free swap the idle pages of other processes
 * can go to, as they do on a small server with swap; undefined where the system does not say (outside Linux).
 */
export function memoryFree(root = '') {
  const meminfo = read(`${root}/proc/meminfo`);
  const kB = (field: string) => meminfo?.match(new RegExp(`^${field}:\\s+(\\d+) kB$`, 'm'))?.[1];
  const available = kB('MemAvailable');
  if (available === undefined) return undefined;
  const swap = Number(kB('SwapFree') ?? 0) * 1024;
  return Math.min(
    Number(available) * 1024 + swap,
    ...groupsLeft(root).map((group) => group.left + Math.min(swap, Math.max(0, group.swap))),
  );
}

/** Has the kernel end this process before others when memory runs out, so the service and the rest stay up. */
export function expendable(pid: number | undefined) {
  if (process.platform !== 'linux' || !pid) return;
  try {
    writeFileSync(`/proc/${pid}/oom_score_adj`, '500');
  } catch {}
}

/** The processes this one started and that still run, on Linux. */
export function children() {
  const own = new Set<number>();
  if (process.platform !== 'linux') return own;
  let entries: string[];
  try {
    entries = readdirSync('/proc');
  } catch {
    return own;
  }
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) continue;
    // `pid (name) state ppid …`; the name may hold spaces and parentheses, so read after the last one.
    const stat = read(`/proc/${entry}/stat`);
    const ppid = stat?.slice(stat.lastIndexOf(')') + 2).split(' ')[1];
    if (Number(ppid) === process.pid) own.add(Number(entry));
  }
  return own;
}
