import type { ServerMessage, SubagentSummary } from '@cc-desk-tunnel/protocol';
import type { ProxyClient } from './client.ts';
type Source = Pick<ProxyClient, 'fetch'>;
export type AgentPage = Extract<ServerMessage, { type: 'subagent.page' }>;

export async function agentList(client: Source, sessionId: string, closed: () => boolean) {
  const agents: SubagentSummary[] = [];
  let offset = 0;
  do {
    const page = await client.fetch<'subagent.list'>({ type: 'subagent.list', sessionId, offset });
    if (
      page.type !== 'subagent.list' ||
      page.sessionId !== sessionId ||
      (page.nextOffset && page.nextOffset <= offset)
    )
      throw new Error();
    agents.push(...page.agents);
    offset = page.nextOffset ?? 0;
  } while (offset && !closed());
  return agents;
}
export async function agentHistory(
  client: Source,
  sessionId: string,
  agentId: string,
  beforeSequence?: number,
) {
  const page = await client.fetch<'subagent.history'>({
    type: 'subagent.history',
    sessionId,
    agentId,
    beforeSequence,
  });
  if (
    page.type !== 'subagent.page' ||
    page.sessionId !== sessionId ||
    page.agentId !== agentId ||
    page.firstSequence !== (page.events[0]?.sequence ?? 0) ||
    (page.hasEarlier && page.firstSequence <= 1) ||
    (beforeSequence !== undefined && page.events.at(-1)?.sequence !== beforeSequence - 1) ||
    page.events.some(
      (e, i) =>
        e.sessionId !== sessionId ||
        e.sequence >= (beforeSequence ?? Infinity) ||
        (i > 0 && e.sequence <= page.events[i - 1].sequence),
    )
  )
    throw new Error();
  return page;
}

// Keep pages already read when the tail refreshes, unless it has advanced beyond them.
// Do not present a gap as contiguous history, or a parent page as a child page.
export function combine(older: AgentPage | undefined, latest: AgentPage): AgentPage {
  if (
    !older ||
    older.agentId !== latest.agentId ||
    older.sessionId !== latest.sessionId ||
    !latest.hasEarlier ||
    older.firstSequence >= latest.firstSequence ||
    (older.events.at(-1)?.sequence ?? 0) + 1 < latest.firstSequence
  )
    return latest;
  return {
    ...latest,
    firstSequence: older.firstSequence,
    hasEarlier: older.hasEarlier,
    truncated: latest.truncated || older.truncated,
    events: [...older.events.filter((e) => e.sequence < latest.firstSequence), ...latest.events],
  };
}

// Prefer the selected agent, then live work, then recent entries, in their original order.
export function visibleAgents(agents: SubagentSummary[], active?: string) {
  if (agents.length <= 5) return agents;
  const keep = new Set<string>();
  if (active && agents.some((a) => a.agentId === active)) keep.add(active);
  for (const running of [true, false]) {
    for (let i = agents.length - 1; i >= 0 && keep.size < 5; i--) {
      const agent = agents[i];
      if ((agent.status === 'running') === running) keep.add(agent.agentId);
    }
  }
  return agents.filter((a) => keep.has(a.agentId));
}
