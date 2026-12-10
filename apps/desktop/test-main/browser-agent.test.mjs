import assert from 'node:assert/strict';
import { test } from 'node:test';
import { rememberRef } from '../electron/browser-agent.mjs';

// The references a session keeps, without a page: as many looks as a long session takes.

test('references are kept for the load the page is on, the latest of them up to a bound', () => {
  const kept = { refs: new Map(), ids: new Map() };
  let serial = 0;
  const next = () => `e${++serial}`;
  const node = (id, load) => ({
    backendNodeId: id,
    loaderId: `L${load}`,
    role: 'button',
    name: `b${id}`,
    elementHandle: async () => null,
    children: [{ role: 'StaticText' }],
  });
  // The same element keeps its reference from look to look.
  const first = rememberRef(kept, node(1, 1), 1, next, 50);
  assert.equal(rememberRef(kept, node(1, 1), 1, next, 50), first);
  // A page that draws itself anew, look after look: no more than the bound is kept, the latest given.
  for (let look = 0; look < 40; look += 1)
    for (let at = 0; at < 20; at += 1)
      rememberRef(kept, node(100 + look * 20 + at, 1), 1, next, 50);
  assert.equal(kept.refs.size, 50);
  assert.equal(kept.ids.size, 50);
  assert.ok(kept.refs.has(`e${serial}`));
  assert.ok(!kept.refs.has(first));
  // What is kept of a node is what is asked of it later, not the node and its tree.
  assert.deepEqual(Object.keys(kept.refs.get(`e${serial}`)).sort(), [
    'elementHandle',
    'key',
    'load',
    'name',
    'role',
  ]);
  // Another load of the page: those of the one before are let go.
  const other = rememberRef(kept, node(5, 2), 2, next, 50);
  assert.deepEqual([...kept.refs.keys()], [other]);
  assert.deepEqual([...kept.ids.values()], [other]);
});
