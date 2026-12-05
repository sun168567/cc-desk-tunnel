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
// or a service unit's limit. Page cache it could drop counts as free, as MemAvailable counts it.
function groupsLeft(root: string) {
  const own = read(`${root}/proc/self/cgroup`)
    ?.split('\n')
    .find((line) => line.startsWith('0::'))
    ?.slice(3)
    .trim();
  if (own === undefined) return [];
  const left: { max: number; left: number }[] = [];
  for (let path = own; ; path = path.slice(0, path.lastIndexOf('/'))) {
    const dir = `${root}/sys/fs/cgroup${path === '/' ? '' : path}`;
    const max = Number(read(`${dir}/memory.max`));
    const current = Number(read(`${dir}/memory.current`));
    if (Number.isFinite(max) && Number.isFinite(current)) {
      const cache = Number(read(`${dir}/memory.stat`)?.match(/^inactive_file (\d+)$/m)?.[1] ?? 0);
      left.push({ max, left: max - current + cache });
    }
    if (path === '/' || !path) return left;
  }
}

/** The memory the service has: the machine's, or its container's limit when that is lower. */
export function memoryTotal(root = '') {
  return Math.min(totalmem(), ...groupsLeft(root).map((group) => group.max));
}

/** The memory a new process can still take without pushing others out; undefined where the system does not say (outside Linux). */
export function memoryFree(root = '') {
  const available = read(`${root}/proc/meminfo`)?.match(/^MemAvailable:\s+(\d+) kB$/m)?.[1];
  if (available === undefined) return undefined;
  return Math.min(Number(available) * 1024, ...groupsLeft(root).map((group) => group.left));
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
