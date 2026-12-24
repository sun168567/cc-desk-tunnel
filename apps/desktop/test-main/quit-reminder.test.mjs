import assert from 'node:assert/strict';
import { test } from 'node:test';
import { endedByLeaving } from '../src/shared.ts';

test('quitting ends the sessions at work and those that wait for the quota, not one a terminal holds', () => {
  const run = { id: 'r', status: 'running', connectionId: 'c' };
  const usageLimit = { resetsAt: '2026-12-24T10:30:00.000Z', continues: true };
  const terminal = { ...run, surface: 'terminal' };
  assert.deepEqual(endedByLeaving([]), { working: 0, waiting: 0 });
  assert.deepEqual(
    endedByLeaving([
      { activeRun: null },
      { activeRun: run },
      { activeRun: { ...run, status: 'awaiting_approval' } },
      { activeRun: { ...run, waiting: 'background' } },
      { activeRun: null, usageLimit },
      { activeRun: terminal },
      // Waiting, and opened in a terminal; and refused there, where its own CLI waits.
      { activeRun: terminal, usageLimit },
      { activeRun: terminal, usageLimit: { resetsAt: usageLimit.resetsAt } },
    ]),
    { working: 3, waiting: 1 },
  );
});
