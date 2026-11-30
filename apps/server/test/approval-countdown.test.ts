import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { Countdowns, MAX_EXPIRED, countdownOff } from '../src/approval-countdown.ts';

test('an approval nobody answers runs out, and after three in a row the next is denied at once', async () => {
  const countdowns = new Countdowns(20);
  const expired: number[] = [];
  for (let index = 0; index < MAX_EXPIRED; index++) {
    assert.equal(countdowns.capped(), undefined);
    const deadline = countdowns.start(`a${index}`, (times) => expired.push(times));
    assert.ok(deadline > Date.now());
    assert.ok(countdowns.running(`a${index}`));
    await sleep(60);
    assert.ok(!countdowns.running(`a${index}`));
  }
  assert.deepEqual(expired, [1, 2, 3]);
  assert.equal(countdowns.capped(), 3);
  // A new message starts the count over.
  countdowns.reset();
  assert.equal(countdowns.capped(), undefined);
});

test('an answer, or a countdown stopped, starts the count over and denies nothing', async () => {
  const countdowns = new Countdowns(20);
  const expired: number[] = [];
  countdowns.start('a', (times) => expired.push(times));
  await sleep(60);
  countdowns.start('b', (times) => expired.push(times));
  // Answered: the countdown that ran stops, and so does the count.
  assert.equal(countdowns.stop('b'), true);
  countdowns.start('c', (times) => expired.push(times));
  await sleep(60);
  assert.deepEqual(expired, [1, 1]);
  // Stopped by someone there: it waits as long as it takes.
  countdowns.start('d', (times) => expired.push(times));
  assert.equal(countdowns.stop('d'), true);
  assert.equal(countdowns.stop('d'), false);
  await sleep(60);
  assert.deepEqual(expired, [1, 1]);
  assert.equal(countdowns.capped(), undefined);
  // The run over, no countdown goes on.
  countdowns.start('e', (times) => expired.push(times));
  countdowns.clear();
  await sleep(60);
  assert.deepEqual(expired, [1, 1]);
});

test('the same variable as the CLI takes the time limit off', () => {
  assert.equal(countdownOff({}), false);
  assert.equal(countdownOff({ CLAUDE_CODE_DISABLE_DANGEROUS_RM_TIMEOUT: '1' }), true);
  assert.equal(countdownOff({ CLAUDE_CODE_DISABLE_DANGEROUS_RM_TIMEOUT: 'true' }), true);
  assert.equal(countdownOff({ CLAUDE_CODE_DISABLE_DANGEROUS_RM_TIMEOUT: '0' }), false);
  assert.equal(countdownOff({ CLAUDE_CODE_DISABLE_DANGEROUS_RM_TIMEOUT: '' }), false);
});
