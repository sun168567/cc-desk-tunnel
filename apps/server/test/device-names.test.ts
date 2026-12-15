import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ServerMessage } from '@cc-desk-tunnel/protocol';
import { devicesNamed, named, namedMessage } from '../src/device-names.ts';
import type { DeviceName } from '../src/device-names.ts';

const laptop = { id: 'a1b2c3d4-0000-4000-8000-000000000000', name: 'OLD-NAME' };

test('a computer goes out under the name the user gave it, its host name beside it, or else its host name now', () => {
  assert.deepEqual(named(laptop, { hostname: 'LAPTOP-7Q2', alias: '书房', host: 'device-x' }), {
    ...laptop,
    name: '书房',
    hostname: 'LAPTOP-7Q2',
  });
  assert.deepEqual(named(laptop, { hostname: 'LAPTOP-7Q2' }), { ...laptop, name: 'LAPTOP-7Q2' });
  // Not met since names were kept: as its record has it; a host name a record should not have is not passed on.
  assert.deepEqual(named({ ...laptop, hostname: 'stale' }, undefined), laptop);
});

test('the messages that name computers name them so; the service’s own is left as it is', () => {
  const names = new Map<string, DeviceName>([
    [laptop.id, { hostname: 'LAPTOP-7Q2', alias: '书房' }],
  ]);
  const devices = namedMessage(
    {
      type: 'devices',
      devices: [
        { ...laptop, ready: true },
        { id: 'b0000000-0000-4000-8000-000000000000', name: 'server', ready: true, server: true },
      ],
    },
    (id) => names.get(id),
  ) as Extract<ServerMessage, { type: 'devices' }>;
  assert.deepEqual(
    devices.devices.map(({ name, hostname }) => [name, hostname]),
    [
      ['书房', 'LAPTOP-7Q2'],
      ['server', undefined],
    ],
  );
  const projects = namedMessage(
    {
      type: 'projects',
      projects: [
        { device: laptop, path: 'E:\\work', root: 'r', createdAt: '2026-12-15T00:00:00.000Z' },
      ],
    },
    (id) => names.get(id),
  ) as Extract<ServerMessage, { type: 'projects' }>;
  assert.equal(projects.projects[0].device.name, '书房');
  // A session's history names its computer too, before it is cut into parts.
  const snapshot = namedMessage(
    {
      type: 'session.snapshot',
      requestId: laptop.id,
      mode: 'replace',
      firstSequence: 0,
      lastSequence: 0,
      hasEarlier: false,
      events: [],
      session: {
        id: laptop.id,
        title: 't',
        autoTitle: false,
        projectPath: 'E:\\work',
        device: laptop,
        permissionMode: 'auto',
        createdAt: '2026-12-15T00:00:00.000Z',
        updatedAt: '2026-12-15T00:00:00.000Z',
        activeRun: null,
      } as never,
    },
    (id) => names.get(id),
  ) as Extract<ServerMessage, { type: 'session.snapshot' }>;
  assert.equal(snapshot.session.device?.name, '书房');
  const other = { type: 'session.deleted', sessionId: laptop.id } as ServerMessage;
  assert.equal(
    namedMessage(other, (id) => names.get(id)),
    other,
  );
});

test('a word names a computer by its host name for sessions, its name, its own host name or the start of its ID', () => {
  const names = new Map<string, DeviceName>([
    [laptop.id, { hostname: 'LAPTOP-7Q2', alias: '书房', host: 'device-laptop-7q2' }],
    ['a1ffffff-0000-4000-8000-000000000000', { hostname: 'DESK', host: 'device-desk' }],
  ]);
  assert.deepEqual(devicesNamed(names, 'device-laptop-7q2'), [laptop.id]);
  assert.deepEqual(devicesNamed(names, '书房'), [laptop.id]);
  assert.deepEqual(devicesNamed(names, 'laptop-7q2'), [laptop.id]);
  assert.deepEqual(devicesNamed(names, 'Desk'), ['a1ffffff-0000-4000-8000-000000000000']);
  assert.deepEqual(devicesNamed(names, 'a1b2'), [laptop.id]);
  assert.deepEqual(devicesNamed(names, 'a1'), []);
  assert.deepEqual(devicesNamed(names, ''), []);
});
