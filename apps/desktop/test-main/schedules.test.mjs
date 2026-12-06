import assert from 'node:assert/strict';
import { test } from 'node:test';
import { typeIntoTerminal } from '../src/schedules.ts';

// A scheduled message to a session open in a terminal of ccdt is typed there once the CLI is at rest at its prompt;
// until then it waits for the next tick, and only another failure is one.
test('a due message is typed into the terminal holding its session, once that is at rest', async () => {
  const sent = [];
  const answer = (code) => async (command) => {
    sent.push(command);
    if (code) throw Object.assign(new Error(code), { code });
  };
  const run = { id: 'run-1', activity: 'idle' };
  assert.equal(await typeIntoTerminal(answer(), 'session-1', run, '定时任务'), true);
  assert.deepEqual(sent, [
    { type: 'terminal.send', sessionId: 'session-1', terminalId: 'run-1', text: '定时任务' },
  ]);
  // At work or asking the user: not tried at all.
  for (const activity of ['working', 'waiting'])
    assert.equal(await typeIntoTerminal(answer(), 's', { id: 'r', activity }, 'x'), false);
  assert.equal(sent.length, 1);
  // Something typed, a menu up, a question just come, or the terminal gone: again on the next tick.
  for (const code of ['terminal_unready', 'terminal_waiting', 'terminal_inactive'])
    assert.equal(await typeIntoTerminal(answer(code), 's', run, 'x'), false, code);
  await assert.rejects(typeIntoTerminal(answer('forbidden'), 's', run, 'x'), /forbidden/);
});
