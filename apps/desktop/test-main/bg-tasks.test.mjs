import assert from 'node:assert/strict';
import test from 'node:test';
import {
  countRunningBgServices,
  formatBgDuration,
  groupBgServices,
  sessionRunningBgServices,
  parseAnsi,
  singleLineCommand,
} from '../src/bgTasks.ts';

test('bgTasks helpers group by computer with local first, filter session running services, format duration, and read ANSI colours', () => {
  const devices = [
    {
      id: 'dev-b',
      name: 'Workstation-2',
      ready: true,
      bg: [
        {
          name: 'worker',
          command: 'node worker.js\n--watch',
          shell: 'bash',
          cwd: '/srv/app',
          session: { id: 's-2', title: '后端' },
          state: 'running',
          pid: 201,
          startedAt: '2026-12-06T10:00:00.000Z',
          endedAt: null,
          exitCode: null,
        },
        {
          name: 'migrate',
          command: 'npm run migrate',
          shell: 'bash',
          cwd: '/srv/app',
          session: { id: 's-1', title: '前端' },
          state: 'exited',
          pid: null,
          startedAt: '2026-12-06T09:50:00.000Z',
          endedAt: '2026-12-06T09:51:00.000Z',
          exitCode: 0,
        },
      ],
    },
    {
      id: 'dev-here',
      name: 'MyPC',
      ready: true,
      bg: [
        {
          name: 'vite',
          command: 'npx vite',
          shell: 'pwsh',
          cwd: 'D:\\web',
          session: { id: 's-1', title: '前端' },
          state: 'running',
          pid: 101,
          startedAt: '2026-12-06T10:05:00.000Z',
          endedAt: null,
          exitCode: null,
        },
      ],
    },
    {
      id: 'dev-empty',
      name: 'Laptop',
      ready: true,
      bg: [],
    },
  ];

  const groups = groupBgServices(devices, 'dev-here', '本机');
  assert.equal(groups.length, 2);
  assert.equal(groups[0].deviceId, 'dev-here');
  assert.equal(groups[0].label, '本机');
  assert.equal(groups[0].here, true);
  assert.equal(groups[1].deviceId, 'dev-b');
  assert.equal(groups[1].label, 'Workstation-2');
  assert.equal(groups[1].here, false);

  assert.equal(countRunningBgServices(devices), 2);

  // Only still-running services started by `s-1` appear in `sessionRunningBgServices` (exited `migrate` is excluded).
  const s1Running = sessionRunningBgServices(devices, 's-1');
  assert.equal(s1Running.length, 1);
  assert.equal(s1Running[0].service.name, 'vite');
  assert.deepEqual(sessionRunningBgServices(devices, null), []);

  const base = Date.parse('2026-12-06T10:00:00.000Z');
  const say = (key, values) => `${key} ${JSON.stringify(values)}`;
  const since = '2026-12-06T10:00:00.000Z';
  assert.equal(formatBgDuration(say, since, base + 9_400), 'common:span.seconds {"s":9}');
  assert.equal(formatBgDuration(say, since, base + 245_000), 'common:span.minutes {"m":4,"s":5}');
  assert.equal(formatBgDuration(say, since, base + 5_100_000), 'common:span.hours {"h":1,"m":25}');
  assert.equal(formatBgDuration(say, since, base + 93_600_000), 'common:span.hours {"h":26,"m":0}');
  assert.equal(formatBgDuration(say, 'not a date', base), '');

  assert.deepEqual(
    parseAnsi(
      '\x1b]0;vite\x07\x1b[32mVITE v6.0\x1b[0m ready in \x1b[1;38;5;208m120 ms\x1b[22;39m\x1b[K\n',
    ),
    {
      text: 'VITE v6.0 ready in 120 ms\n',
      marks: [
        { from: 0, to: 9, style: 'color: var(--ansi-green)' },
        { from: 19, to: 25, style: 'color: rgb(255, 135, 0); font-weight: 600' },
      ],
    },
  );
  assert.deepEqual(parseAnsi('build 10%\rbuild 60%\rbuild 100%\r\ndone\r\n'), {
    text: 'build 100%\ndone\n',
    marks: [],
  });
  assert.equal(
    singleLineCommand('node worker.js\n  --watch\r\n  --port 3000'),
    'node worker.js --watch --port 3000',
  );
});
