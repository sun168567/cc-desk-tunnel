import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { totalmem, tmpdir } from 'node:os';
import { join } from 'node:path';
import { memoryFree, memoryTotal } from '../src/memory.ts';

const MB = 2 ** 20;

function machine(files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), 'memory-'));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(root, path, '..'), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  return root;
}

test('free memory is what the machine has available with its free swap, or less where a cgroup up the line allows less', () => {
  const meminfo = `MemTotal:       16000000 kB\nMemAvailable:    ${2048 * 1024} kB\nSwapFree:        ${512 * 1024} kB\n`;
  const bare = machine({ 'proc/meminfo': meminfo });
  const limited = machine({
    'proc/meminfo': meminfo,
    'proc/self/cgroup': '0::/system.slice/ccdesk.service\n',
    // The unit itself is not limited; its slice is, and dropping cache gives 100 MB back.
    'sys/fs/cgroup/system.slice/ccdesk.service/memory.max': 'max\n',
    'sys/fs/cgroup/system.slice/ccdesk.service/memory.current': `${600 * MB}\n`,
    'sys/fs/cgroup/system.slice/memory.max': `${1024 * MB}\n`,
    'sys/fs/cgroup/system.slice/memory.current': `${900 * MB}\n`,
    'sys/fs/cgroup/system.slice/memory.stat': `anon 1\ninactive_file ${100 * MB}\nactive_file 5\n`,
    // It may still swap 64 MB.
    'sys/fs/cgroup/system.slice/memory.swap.max': `${96 * MB}\n`,
    'sys/fs/cgroup/system.slice/memory.swap.current': `${32 * MB}\n`,
  });
  const container = machine({
    'proc/meminfo': meminfo,
    'proc/self/cgroup': '0::/\n',
    'sys/fs/cgroup/memory.max': `${4096 * MB}\n`,
    'sys/fs/cgroup/memory.current': `${1024 * MB}\n`,
  });
  try {
    assert.equal(memoryFree(bare), 2560 * MB);
    assert.equal(memoryFree(limited), 288 * MB);
    assert.equal(memoryFree(container), 2560 * MB);
    assert.equal(memoryTotal(bare), totalmem());
    assert.equal(memoryTotal(limited), Math.min(totalmem(), 1024 * MB));
    assert.equal(memoryTotal(container), Math.min(totalmem(), 4096 * MB));
    // Where the system does not say, nothing is held back.
    assert.equal(memoryFree(join(bare, 'nothing')), undefined);
  } finally {
    for (const root of [bare, limited, container]) rmSync(root, { recursive: true, force: true });
  }
});
