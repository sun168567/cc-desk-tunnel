import assert from 'node:assert/strict';
import test from 'node:test';
import { AgentCache, agentList, agentHistory, combine, visibleAgents } from '../src/subagents.ts';
import { RequestInterruptedError } from '../src/client.ts';

const page = (agentId, ...values) => ({
  type: 'subagent.page',
  agentId,
  sessionId: 'parent',
  firstSequence: values[0] ?? 0,
  hasEarlier: values[0] > 1,
  events: values.map((sequence) => ({ sequence, sessionId: 'parent' })),
});

test('only the chosen child of the requested session can supply the page', async () => {
  const response = page('a', 3, 4);
  for (const wrong of [
    { agentId: 'b' },
    { sessionId: 'other' },
    { firstSequence: 1 },
    { events: [{ sessionId: 'other', sequence: 3 }] },
  ]) {
    await assert.rejects(
      agentHistory({ fetch: async () => ({ ...response, ...wrong }) }, 'parent', 'a'),
    );
  }
  await assert.rejects(agentHistory({ fetch: async () => response }, 'parent', 'a', 4));
  for (const request of ['subagent.history', 'subagent.list'])
    assert.ok(new RequestInterruptedError(request).readOnly);
});

test('a refreshed tail keeps earlier pages without duplicates, gaps or stale child data', () => {
  const combined = combine(page('a', 1, 2, 3), page('a', 3, 4));
  assert.deepEqual(
    combined.events.map((e) => e.sequence),
    [1, 2, 3, 4],
  );
  assert.equal(combined.hasEarlier, false);
  for (const tail of [page('a', 6), page('b', 3), page('a')])
    assert.equal(combine(combined, tail), tail);
});

test('directory offsets advance and stop on switch', async () => {
  const client = {
    fetch: async ({ offset }) => ({
      type: 'subagent.list',
      sessionId: 'parent',
      agents: [offset],
      nextOffset: offset < 4 ? offset + 2 : undefined,
    }),
  };
  assert.deepEqual(await agentList(client, 'parent', () => false), [0, 2, 4]);
  assert.deepEqual(await agentList(client, 'parent', () => true), [0]);
});

test('long directories keep the selected agent, running work, and recent history visible', () => {
  const agents = Array.from({ length: 500 }, (_, i) => ({
    agentId: String(i),
    status: i === 1 ? 'running' : 'completed',
  }));
  assert.deepEqual(
    visibleAgents(agents, '0').map((a) => a.agentId),
    ['0', '1', '497', '498', '499'],
  );
});

test('agent history keeps three recent snapshots, invalidates updates and bounds oversized pages', () => {
  const cache = new AgentCache();
  const agents = ['a', 'b', 'c', 'd'].map((agentId) => ({ agentId, status: 'completed' }));
  for (const agent of agents)
    cache.put(agent.agentId, { agent, page: page(agent.agentId, 1), until: 0 });
  assert.equal(cache.get(agents[0]).page, undefined);
  assert.equal(cache.get(agents[1]).page.agentId, 'b');
  assert.equal(cache.get({ ...agents[1], status: 'running' }).page, undefined);
  cache.put('c', {
    agent: agents[2],
    page: page('c', ...Array.from({ length: 2001 }, (_, i) => i + 1)),
  });
  assert.equal(cache.get(agents[2]).page, undefined);
});
