import assert from 'node:assert/strict';
import { test } from 'node:test';
import { sharedByRemote, sharers, toldKey } from '../src/shared-memory.ts';

const here = 'here-id';
const project = (device, path, extra = {}) => ({
  device: { id: device, name: device },
  path,
  root: `${device}-${path}`.replace(/\W/g, ''),
  createdAt: '2026-12-01T00:00:00.000Z',
  ...extra,
});
const remote = 'github.com/me/app';

test('a project of this computer that its remote put with another is news, with whom', () => {
  const mine = project(here, 'D:\\work\\app', { remote, memory: { group: 'g1' } });
  const laptop = project('laptop', '/home/me/app', { remote, memory: { group: 'g1' } });
  const news = sharedByRemote([mine, laptop], here, new Set());
  assert.equal(news.length, 1);
  assert.equal(news[0].project, mine);
  assert.deepEqual(news[0].others, [laptop]);
  // The other computer's project is that computer's news, not this one's.
  assert.deepEqual(sharedByRemote([mine, laptop], 'laptop', new Set([toldKey(laptop)])), []);
});

test('told once per project and group, not when the group only grows', () => {
  const mine = project(here, 'D:\\work\\app', { remote, memory: { group: 'g1' } });
  const laptop = project('laptop', '/home/me/app', { remote, memory: { group: 'g1' } });
  const told = new Set([toldKey(mine)]);
  assert.deepEqual(sharedByRemote([mine, laptop], here, told), []);
  const third = project('nas', '/srv/app', { remote, memory: { group: 'g1' } });
  assert.deepEqual(sharedByRemote([mine, laptop, third], here, told), []);
  // The folder's case and separators do not make it another project.
  const same = { ...mine, path: 'd:/work/app/' };
  assert.deepEqual(sharedByRemote([same, laptop], here, told), []);
  // Put in another group by the same remote: news again.
  const moved = { ...mine, memory: { group: 'g2' } };
  assert.equal(
    sharedByRemote([moved, { ...laptop, memory: { group: 'g2' } }], here, told).length,
    1,
  );
});

test('a link of the user’s own, a group of one, or no remote is no news', () => {
  const linked = project(here, 'D:\\work\\notes', {
    remote: 'github.com/me/notes',
    memory: { group: 'g3', manual: true },
  });
  const target = project('laptop', '/home/me/notes2', {
    remote: 'github.com/me/other',
    memory: { group: 'g3' },
  });
  // The project linked by hand is marked manual; the one it was linked to shares by a link, not by its remote.
  const mineTarget = { ...target, device: { id: here, name: here } };
  assert.deepEqual(sharedByRemote([linked, mineTarget], here, new Set()), []);
  // Taken out of the group and linked back by hand: the project it went back to is not told either.
  const back = project('laptop', '/home/me/app', { remote, memory: { group: 'g6', manual: true } });
  const stayed = project(here, 'D:\\work\\app', { remote, memory: { group: 'g6' } });
  assert.deepEqual(sharedByRemote([back, stayed], here, new Set()), []);
  const alone = project(here, 'D:\\work\\solo', { remote, memory: { group: 'g4' } });
  assert.deepEqual(sharedByRemote([alone], here, new Set()), []);
  const bare = project(here, 'D:\\work\\bare', { memory: { group: 'g5' } });
  const other = project('laptop', '/x', { memory: { group: 'g5' } });
  assert.deepEqual(sharedByRemote([bare, other], here, new Set()), []);
  assert.deepEqual(sharedByRemote([alone], null, new Set()), []);
});

test('those a project shares its memory with, by the same remote or by a link', () => {
  const mine = project(here, 'D:\\work\\app', { remote, memory: { group: 'g1' } });
  const laptop = project('laptop', '/home/me/app', { remote, memory: { group: 'g1' } });
  const linked = project('nas', '/srv/notes', { memory: { group: 'g1', manual: true } });
  const apart = project('nas', '/srv/app', { remote, memory: { group: 'g2' } });
  assert.deepEqual(sharers(mine, [mine, laptop, linked, apart]), [
    { project: laptop, reason: 'remote' },
    { project: linked, reason: 'manual' },
  ]);
  assert.deepEqual(sharers(project(here, 'D:\\x'), [mine]), []);
});
