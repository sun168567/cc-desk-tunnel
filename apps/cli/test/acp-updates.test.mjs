import './zh.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Compactions, noticeOf } from '../src/acp-updates.mjs';

test('a notice is its first line and the rest; Claude Code’s own status is none', () => {
  const notice = (text) => noticeOf({ type: 'native.notice', text });
  assert.deepEqual(notice({ key: 'service:notice.backgroundOff' }), {
    sessionUpdate: 'notice',
    severity: 'info',
    title: '未能转到后台：这台电脑的 Claude Code 关闭了后台任务。',
  });
  assert.deepEqual(notice('标题 \r\n\n细节一\n细节二\n'), {
    sessionUpdate: 'notice',
    severity: 'info',
    title: '标题',
    description: '细节一\n细节二',
  });
  for (const text of ['compacting', 'null', 'status', 'requesting', 'idle', ' \n '])
    assert.equal(notice(text), undefined);
  assert.equal(noticeOf({ type: 'native.compact' }), undefined);
});

test('a compaction goes on from its first status to its boundary, or to the end of the turn without one', () => {
  const said = (...events) => {
    const compactions = new Compactions();
    return events
      .map(([sequence, payload, runId = 'run']) => compactions.apply({ sequence, runId, payload }))
      .filter(Boolean)
      .map(({ compactionId, status }) => [compactionId, status]);
  };
  const compacting = { type: 'native.notice', text: 'compacting' };
  const boundary = { type: 'native.compact', trigger: 'auto', previousTokens: null };
  const status = (value, more) => ({ type: 'run.status', status: value, ...more });
  const running = status('running');
  // Told several times over, then a second one in the same run.
  assert.deepEqual(
    said([3, compacting], [4, compacting], [5, running], [6, boundary], [7, status('completed')]),
    [
      ['compact-3', 'in_progress'],
      ['compact-3', 'completed'],
    ],
  );
  assert.deepEqual(said([3, compacting], [6, boundary], [8, compacting], [9, boundary]), [
    ['compact-3', 'in_progress'],
    ['compact-3', 'completed'],
    ['compact-8', 'in_progress'],
    ['compact-8', 'completed'],
  ]);
  assert.deepEqual(said([6, boundary]), [['compact-6', 'completed']]);
  for (const [end, outcome] of [
    [status('cancelled'), 'cancelled'],
    [{ type: 'turn.stopped', reason: '停了' }, 'cancelled'],
    [status('failed'), 'failed'],
    [status('completed'), 'failed'],
    [status('running', { waiting: 'background' }), 'failed'],
  ])
    assert.deepEqual(said([3, compacting], [5, end], [6, status('completed')]), [
      ['compact-3', 'in_progress'],
      ['compact-3', outcome],
    ]);
  // Another run's end is not this one's.
  assert.deepEqual(said([3, compacting], [5, status('failed'), 'other']), [
    ['compact-3', 'in_progress'],
  ]);
});
