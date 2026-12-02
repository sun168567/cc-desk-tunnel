import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createI18n } from '@cc-desk-tunnel/i18n';
import {
  QUIET_DEVICES_MAX,
  getPrefs,
  readPrefs,
  sanitizeQuietDevices,
  setQuietDevice,
} from '../src/prefs.ts';
import { decideNotice, markQuietDeviceNoticesRead } from '../src/notifications.ts';
import { knownDevices } from '../src/device.ts';

const baseNotify = () => readPrefs({}).notify;
const session = (id, overrides = {}) => ({
  id,
  title: `Session ${id}`,
  autoTitle: false,
  projectPath: 'D:\\work\\app',
  permissionMode: 'auto',
  model: null,
  effort: null,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
  activeRun: null,
  ...overrides,
});

test('quietDevices sanitizes non-strings, empty strings, duplicates and caps at 200', () => {
  assert.deepEqual(sanitizeQuietDevices(undefined), []);
  assert.deepEqual(sanitizeQuietDevices(null), []);
  assert.deepEqual(sanitizeQuietDevices('dev-1'), []);
  assert.deepEqual(sanitizeQuietDevices({ a: 1 }), []);
  assert.deepEqual(
    sanitizeQuietDevices(['dev-1', 42, null, '', 'dev-2', 'dev-1', {}, true, 'dev-3', 'dev-2']),
    ['dev-1', 'dev-2', 'dev-3'],
  );

  const many = Array.from({ length: 260 }, (_, index) => `dev-${index}`);
  const capped = sanitizeQuietDevices([...many, 'dev-0', 'dev-1']);
  assert.equal(capped.length, QUIET_DEVICES_MAX);
  assert.equal(capped[0], 'dev-0');
  assert.equal(capped.at(-1), `dev-${QUIET_DEVICES_MAX - 1}`);
});

test('readPrefs defaults quietDevices and handles malformed notify shapes safely', () => {
  assert.deepEqual(readPrefs({}).notify.quietDevices, []);
  assert.deepEqual(readPrefs({ notify: null }).notify.quietDevices, []);
  assert.deepEqual(readPrefs({ notify: ['bad'] }).notify.quietDevices, []);
  assert.deepEqual(
    readPrefs({
      notify: {
        enabled: true,
        quietDevices: ['d1', 123, 'd1', 'd2', ''],
      },
    }).notify.quietDevices,
    ['d1', 'd2'],
  );
});

test('setQuietDevice toggles device ids and preserves the latest entry at the cap', () => {
  for (const id of [...getPrefs().notify.quietDevices]) setQuietDevice(id, false);
  setQuietDevice('', true);
  assert.deepEqual(getPrefs().notify.quietDevices, []);

  setQuietDevice('dev-a', true);
  setQuietDevice('dev-b', true);
  setQuietDevice('dev-a', true);
  assert.deepEqual(getPrefs().notify.quietDevices, ['dev-b', 'dev-a']);

  setQuietDevice('dev-a', false);
  assert.deepEqual(getPrefs().notify.quietDevices, ['dev-b']);

  for (let index = 0; index < QUIET_DEVICES_MAX + 5; index++) setQuietDevice(`bulk-${index}`, true);
  assert.equal(getPrefs().notify.quietDevices.length, QUIET_DEVICES_MAX);
  assert.equal(getPrefs().notify.quietDevices.at(-1), `bulk-${QUIET_DEVICES_MAX + 4}`);

  for (const id of [...getPrefs().notify.quietDevices]) setQuietDevice(id, false);
  assert.deepEqual(getPrefs().notify.quietDevices, []);
});

test('decideNotice quiets silenced computers without mixing with session mute or dropping unattached notices', () => {
  const pcA = { id: 'dev-a', name: 'PC-A' };
  const pcB = { id: 'dev-b', name: 'PC-B' };
  const sessions = [
    session('s-a', { device: pcA }),
    session('s-b', { device: pcB }),
    session('s-b-muted', { device: pcB, muted: true }),
    session('s-legacy'),
  ];
  const quietB = { ...baseNotify(), quietDevices: ['dev-b'] };

  // Silenced computer: recorded as read, no system notification.
  assert.equal(
    decideNotice({ kind: 'done', sessionId: 's-b' }, quietB, sessions, {
      away: true,
      viewing: null,
    }),
    'quiet',
  );
  assert.equal(
    decideNotice({ kind: 'approval', sessionId: 's-b' }, quietB, sessions, {
      away: false,
      viewing: 's-a',
    }),
    'quiet',
  );
  // Currently viewing that session in a focused window still drops it.
  assert.equal(
    decideNotice({ kind: 'done', sessionId: 's-b' }, quietB, sessions, {
      away: false,
      viewing: 's-b',
    }),
    'drop',
  );
  // Session mute takes precedence and drops the whole notice.
  assert.equal(
    decideNotice({ kind: 'approval', sessionId: 's-b-muted' }, quietB, sessions, {
      away: true,
      viewing: null,
    }),
    'drop',
  );
  // Other computers notify normally.
  assert.equal(
    decideNotice({ kind: 'done', sessionId: 's-a' }, quietB, sessions, {
      away: true,
      viewing: null,
    }),
    'notify',
  );
  // Legacy session without device is never filtered.
  assert.equal(
    decideNotice({ kind: 'approval', sessionId: 's-legacy' }, quietB, sessions, {
      away: true,
      viewing: null,
    }),
    'notify',
  );
  // Notices without sessionId are unaffected.
  assert.equal(
    decideNotice({ kind: 'connection' }, quietB, sessions, { away: true, viewing: null }),
    'notify',
  );
  assert.equal(
    decideNotice({ kind: 'schedule' }, quietB, sessions, { away: true, viewing: null }),
    'notify',
  );
  // Removing the computer from quietDevices restores normal alerts.
  assert.equal(
    decideNotice({ kind: 'done', sessionId: 's-b' }, baseNotify(), sessions, {
      away: true,
      viewing: null,
    }),
    'notify',
  );
  // Master switch or kind off still drops everything.
  assert.equal(
    decideNotice({ kind: 'done', sessionId: 's-b' }, { ...quietB, enabled: false }, sessions, {
      away: true,
      viewing: null,
    }),
    'drop',
  );
  assert.equal(
    decideNotice({ kind: 'done', sessionId: 's-b' }, { ...quietB, done: false }, sessions, {
      away: true,
      viewing: null,
    }),
    'drop',
  );
});

test('markQuietDeviceNoticesRead marks only silenced computer unread notices as read without deleting them', () => {
  const pcA = { id: 'dev-a', name: 'PC-A' };
  const pcB = { id: 'dev-b', name: 'PC-B' };
  const sessions = [
    session('s-a', { device: pcA }),
    session('s-b', { device: pcB }),
    session('s-legacy'),
  ];
  const initial = [
    {
      id: 'n1',
      kind: 'approval',
      title: '等待审批',
      body: 'B1',
      sessionId: 's-b',
      at: 1,
      read: false,
    },
    { id: 'n2', kind: 'done', title: '任务完成', body: 'B2', sessionId: 's-b', at: 2, read: true },
    { id: 'n3', kind: 'done', title: '任务完成', body: 'A1', sessionId: 's-a', at: 3, read: false },
    {
      id: 'n4',
      kind: 'done',
      title: '任务完成',
      body: 'L1',
      sessionId: 's-legacy',
      at: 4,
      read: false,
    },
    { id: 'n5', kind: 'connection', title: '连接中断', body: 'err', at: 5, read: false },
  ];

  // Silencing dev-b marks n1 as read while keeping all 5 entries intact and leaving other notices unread.
  const afterQuiet = markQuietDeviceNoticesRead(initial, sessions, ['dev-b']);
  assert.equal(afterQuiet.length, 5);
  assert.deepEqual(
    afterQuiet.map((item) => [item.id, item.read]),
    [
      ['n1', true],
      ['n2', true],
      ['n3', false],
      ['n4', false],
      ['n5', false],
    ],
  );
  // Running again with no matching unread entries returns the same reference (no-op).
  assert.equal(markQuietDeviceNoticesRead(afterQuiet, sessions, ['dev-b']), afterQuiet);
  // Restoring notifications (removing dev-b) leaves existing read entries untouched.
  assert.equal(markQuietDeviceNoticesRead(afterQuiet, sessions, []), afterQuiet);
});

test('knownDevices merges connected, session and project devices with this computer first', () => {
  const t = createI18n('zh-CN').t;
  const serverId = 'dev-server';
  const list = knownDevices(t, {
    here: { id: 'dev-here', name: 'Office' },
    devices: [
      { id: 'dev-online', name: 'TestBench', ready: true },
      { id: serverId, name: 'server', ready: true, server: true },
      { id: 'dev-here', name: 'Office', ready: true },
    ],
    sessions: [
      session('s1', { device: { id: 'dev-offline', name: 'HomePC' } }),
      session('s2', { device: { id: 'dev-online', name: 'OldName' } }),
      session('s3'),
    ],
    projects: [{ device: { id: 'dev-proj-only', name: 'LabPC' }, path: '/repo', root: 'r1' }],
    serverDeviceId: serverId,
    browser: false,
  });

  assert.deepEqual(list, [
    { id: 'dev-here', name: 'Office', here: true, online: true },
    { id: 'dev-online', name: 'TestBench', here: false, online: true },
    { id: serverId, name: '服务端', here: false, online: true },
    { id: 'dev-offline', name: 'HomePC', here: false, online: false },
    { id: 'dev-proj-only', name: 'LabPC', here: false, online: false },
  ]);

  const browserList = knownDevices(t, {
    here: null,
    devices: [{ id: 'dev-online', name: 'TestBench', ready: true }],
    sessions: [session('s1', { device: { id: 'dev-offline', name: 'HomePC' } })],
    projects: [],
    serverDeviceId: serverId,
    browser: true,
  });
  assert.deepEqual(browserList, [
    { id: 'dev-online', name: 'TestBench', here: false, online: true },
    { id: 'dev-offline', name: 'HomePC', here: false, online: false },
  ]);
});
