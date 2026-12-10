import assert from 'node:assert/strict';
import { test } from 'node:test';
import { queueHold } from '../src/queue.ts';

test('a queue says why it sends nothing yet only where that is not plain to see', () => {
  const items = [{ id: '1', text: 'next', scenario: 'chat' }];
  const session = (activeRun) => ({ id: 's', activeRun });
  const running = { id: 'r', status: 'running', connectionId: 'c' };
  assert.equal(queueHold({ paused: false, items }, session(running)), undefined);
  assert.equal(queueHold({ paused: false, items }, session(null)), undefined);
  assert.equal(queueHold({ paused: true, items }, session(running)), 'paused');
  assert.equal(
    queueHold({ paused: false, items }, session({ ...running, waiting: 'background' })),
    'background',
  );
  assert.equal(
    queueHold({ paused: false, items }, session({ ...running, surface: 'terminal' })),
    'terminal',
  );
});
