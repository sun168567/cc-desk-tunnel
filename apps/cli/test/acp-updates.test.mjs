import './zh.mjs';
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { nativeSessionUpdate } from '../src/acp-updates.mjs';

test('ACP sends localized notices only live and after the client advertises support', () => {
  const payload = { type: 'native.notice', text: { key: 'service:notice.backgroundOff' } };
  const options = { sequence: 21, live: true, capabilities: { notices: {} } };
  assert.deepEqual(nativeSessionUpdate(payload, options), {
    sessionUpdate: 'notice',
    severity: 'info',
    title: '未能转到后台：这台电脑的 Claude Code 关闭了后台任务。',
  });
  assert.deepEqual(
    nativeSessionUpdate({ type: 'native.notice', text: 'Title\n\nDetail' }, options),
    { sessionUpdate: 'notice', severity: 'info', title: 'Title', description: 'Detail' },
  );
  assert.equal(nativeSessionUpdate(payload, { ...options, live: false }), undefined);
  assert.equal(nativeSessionUpdate(payload, { ...options, capabilities: undefined }), undefined);
  assert.equal(nativeSessionUpdate({ ...payload, text: 'compacting' }, options), undefined);
  assert.equal(nativeSessionUpdate({ ...payload, text: '    ' }, options), undefined);
});

test('ACP compaction updates report recorded boundaries with stable IDs after negotiation', () => {
  const payload = { type: 'native.compact', trigger: 'manual', previousTokens: 4000 };
  const options = { sequence: 21, live: false, capabilities: { compaction: {} } };
  assert.deepEqual(nativeSessionUpdate(payload, options), {
    sessionUpdate: 'compaction_update',
    compactionId: 'ccdt-compact-21',
    status: 'completed',
  });
  assert.equal(
    nativeSessionUpdate(payload, { ...options, capabilities: { compaction: null } }),
    undefined,
  );
  assert.equal(
    nativeSessionUpdate(payload, { ...options, capabilities: { compaction: true } }),
    undefined,
  );
});
