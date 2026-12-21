import { useEffect, useLayoutEffect, useRef, useState, useMemo } from 'react';
import {
  ArrowLeft,
  Bot,
  Check,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  CircleHelp,
  CircleStop,
  LoaderCircle,
  LockKeyhole,
} from 'lucide-react';
import type { Session, SubagentSummary as Agent } from '@cc-desk-tunnel/protocol';
import type { ProxyClient } from './client.ts';
import type { Clock } from './RunStatus.tsx';
import Conversation from './Conversation.tsx';
import { useT } from './i18n.ts';
import { AgentCache, agentHistory, agentList, combine, visibleAgents } from './subagents.ts';
import type { AgentPage } from './subagents.ts';
import './subagents.css';

type Directory = Record<string, { agents: Agent[]; failed?: boolean }>;
const name = (agent: Agent) => agent.description || agent.agentType || agent.agentId;

export function useAgents(
  client: ProxyClient,
  selected: Session | undefined,
  show: (id: string) => void,
) {
  const approvalJump = useRef(false);
  const [directory, setDirectory] = useState<Directory>({});
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [choice, choose] = useState<{ sessionId: string; agent: Agent } | null>(null);
  const [retry, setRetry] = useState(0);
  const { status, connectionId, sessions, adapter } = client.state;
  const selectedId = selected?.id;
  // Detail pages belong to a single selected parent and connection. Leaving it
  // drops the cache, even if another session happens to reuse the same agent ID.
  const cache = useMemo(() => new AgentCache(), [client, selectedId, connectionId]);
  const previous = useRef(selectedId);
  const active =
    choice && choice.sessionId === selectedId
      ? (directory[choice.sessionId]?.agents.find((a) => a.agentId === choice.agent.agentId) ??
        choice.agent)
      : undefined;
  useEffect(() => {
    const left = previous.current;
    previous.current = selectedId;
    if (left && left !== selectedId)
      setExpanded((prev) => {
        if (!(left in prev)) return prev;
        const next = { ...prev };
        delete next[left];
        return next;
      });
    choose((prev) => (prev?.sessionId === selectedId ? prev : null));
  }, [selectedId]);

  // Keep one generation per expanded parent. Updates arriving during a directory request
  // take precedence over its snapshot, including those between two pages of that snapshot.
  const reads = useRef(new Map<string, { key: string; received?: Map<string, Agent> }>());
  useEffect(() => {
    const listen = (id: string, agent: Agent) => {
      reads.current.get(id)?.received?.set(agent.agentId, agent);
      setDirectory((prev) => {
        const agents = new Map(prev[id]?.agents.map((a) => [a.agentId, a]));
        agents.set(agent.agentId, agent);
        return { ...prev, [id]: { agents: [...agents.values()] } };
      });
    };
    client.agentListeners.add(listen);
    return () => {
      reads.current.clear();
      client.agentListeners.delete(listen);
    };
  }, [client]);
  useEffect(() => {
    if (status !== 'connected') {
      reads.current.clear();
      if (status === 'disconnected') {
        setDirectory({});
        setExpanded({});
        choose(null);
      }
      return;
    }
    const keep = new Set<string>();
    for (const session of sessions) {
      const id = session.id;
      const current = id === selectedId;
      if (
        current
          ? adapter !== 'claude-code' && !session.subagentCount
          : !expanded[id] || !session.subagentCount
      )
        continue;
      keep.add(id);
      // The selected parent has live updates. Other sessions expose only a revision
      // in the session list and are read only while their rows are expanded.
      const key = [
        connectionId,
        current ? 'live' : (session.subagentRevision ?? session.subagentCount),
      ].join(':');
      if (reads.current.get(id)?.key === key) continue;
      const received = new Map<string, Agent>();
      const read = { key, received };
      reads.current.set(id, read);
      const closed = () => reads.current.get(id) !== read;
      void agentList(client, id, closed).then(
        (agents) => {
          if (closed()) return;
          const combined = new Map(agents.map((a) => [a.agentId, a]));
          received.forEach((a, key) => combined.set(key, a));
          reads.current.set(id, { key });
          setDirectory((prev) => ({ ...prev, [id]: { agents: [...combined.values()] } }));
        },
        () => {
          if (!closed())
            setDirectory((prev) => ({
              ...prev,
              [id]: { failed: true, agents: prev[id]?.agents ?? [] },
            }));
        },
      );
    }
    for (const id of reads.current.keys()) if (!keep.has(id)) reads.current.delete(id);
    setDirectory((prev) => {
      const kept = Object.entries(prev).filter(([id]) => keep.has(id));
      return kept.length === Object.keys(prev).length ? prev : Object.fromEntries(kept);
    });
  }, [client, status, connectionId, selectedId, adapter, sessions, expanded, retry]);
  const open = (sessionId: string, agent: Agent) => {
    setExpanded((prev) => ({ ...prev, [sessionId]: true }));
    choose({ sessionId, agent });
    show(sessionId);
  };
  const agents = selectedId ? (directory[selectedId]?.agents ?? []) : [];
  // A terminal's start hook names the agent before the CLI has written its calling ID.
  // Look again once, when the first transcript entry should be available.
  const reload = (id: string) => {
    reads.current.delete(id);
    setRetry((n) => n + 1);
  };
  const pendingLink =
    selected?.activeRun?.surface === 'terminal' &&
    agents.find((a) => a.status === 'running' && !a.toolUseId)?.agentId;
  useEffect(() => {
    if (!pendingLink || !selectedId || status !== 'connected') return;
    const timer = setTimeout(() => reload(selectedId), 1800);
    return () => clearTimeout(timer);
  }, [pendingLink, status, selectedId]);
  // Manual folding wins over live events. An explicit jump to a child reveals it.
  const isOpen = (id: string) =>
    expanded[id] ??
    (id === selectedId &&
      (!!active || !!directory[id]?.failed || agents.some((a) => a.status === 'running')));
  return {
    cache,
    active,
    open,
    approvalJump,
    close: (approval = false) => {
      approvalJump.current = approval;
      choose(null);
    },
    directory,
    byTool: useMemo(
      () => new Map(agents.filter((a) => a.toolUseId).map((a) => [a.toolUseId, a])),
      [agents],
    ),
    byId: useMemo(() => new Map(agents.map((a) => [a.agentId, a])), [agents]),
    isOpen,
    toggle: (id: string) => setExpanded((prev) => ({ ...prev, [id]: !isOpen(id) })),
    retry: reload,
  };
}
export type Agents = ReturnType<typeof useAgents>;

function AgentStatus({ agent }: { agent: Agent }) {
  const t = useT();
  const Icon = {
    completed: Check,
    failed: CircleAlert,
    running: LoaderCircle,
    stopped: CircleStop,
    unknown: CircleHelp,
  }[agent.status];
  return (
    <span className="agent-status" data-status={agent.status}>
      <Icon className={agent.status === 'running' ? 'spinning' : undefined} />
      {t(`session:agent.${agent.status}`)}
    </span>
  );
}

export function AgentToggle({ session, agents }: { session: Session; agents: Agents }) {
  const t = useT();
  const count = Math.max(
    session.subagentCount ?? 0,
    agents.directory[session.id]?.agents.length ?? 0,
  );
  if (!count && !agents.directory[session.id]?.failed) return null;
  const open = agents.isOpen(session.id);
  const label = t('session:agent.toggle', { count });
  return (
    <button
      className="agent-toggle"
      type="button"
      aria-expanded={open}
      aria-label={label}
      title={label}
      onClick={() => agents.toggle(session.id)}
    >
      {open ? <ChevronDown /> : <ChevronRight />}
    </button>
  );
}
export function AgentRows({
  session,
  agents,
  selected,
}: {
  session: Session;
  agents: Agents;
  selected: boolean;
}) {
  const entry = agents.directory[session.id];
  if (
    !agents.isOpen(session.id) ||
    (!session.subagentCount && !entry?.agents.length && !entry?.failed)
  )
    return null;
  return <OpenRows session={session} agents={agents} selected={selected} />;
}

// Closing a branch also resets its history disclosure.
function OpenRows({
  session,
  agents,
  selected,
}: {
  session: Session;
  agents: Agents;
  selected: boolean;
}) {
  const t = useT();
  const entry = agents.directory[session.id];
  const [history, setHistory] = useState(false);
  const [full, setFull] = useState(false);
  const members = entry?.agents ?? [];
  const active = selected ? agents.active : undefined;
  const running = members.some((a) => a.status === 'running');
  const live = members.filter((a) => a.status === 'running' || a.agentId === active?.agentId);
  const past = members.filter((a) => a.status !== 'running' && a.agentId !== active?.agentId);
  const items = running && !history ? live : members;
  // Opening history must reveal past work even when five or more agents are live.
  const visible = full
    ? items
    : running && history
      ? [...visibleAgents(live, active?.agentId), ...past.slice(-5)]
      : visibleAgents(items, active?.agentId);
  return (
    <div className="agent-rows">
      {visible.map((agent) => {
        const current = selected && agent.agentId === agents.active?.agentId;
        return (
          <button
            key={agent.agentId}
            type="button"
            className={'agent-row' + (current ? ' active' : '')}
            data-agent-id={agent.agentId}
            data-status={agent.status}
            aria-current={current || undefined}
            title={name(agent)}
            onClick={() => agents.open(session.id, agent)}
          >
            <span>{name(agent)}</span>
            <AgentStatus agent={agent} />
          </button>
        );
      })}
      {(full || items.length > visible.length) && (
        <button type="button" className="project-more" onClick={() => setFull(!full)}>
          {full
            ? t('common:collapse')
            : t('nav:showMore', { count: items.length - visible.length })}
        </button>
      )}
      {running && past.length > 0 && (
        <button
          type="button"
          className="project-more agent-history"
          aria-expanded={history}
          onClick={() => {
            setHistory(!history);
            setFull(false);
          }}
        >
          {history
            ? t('session:agent.hideHistory')
            : t('session:agent.history', { count: past.length })}
        </button>
      )}
      {entry?.failed ? (
        <button type="button" className="agent-retry" onClick={() => agents.retry(session.id)}>
          {t('session:agent.request')} · {t('session:agent.retry')}
        </button>
      ) : (
        !entry?.agents.length && (
          <small>{t(entry ? 'session:agent.empty' : 'session:history.loading')}</small>
        )
      )}
    </div>
  );
}

const noop = () => {};
export function AgentView({
  cache,
  client,
  session,
  agent,
  back,
  findRequest,
  clock,
}: {
  cache: AgentCache;
  client: ProxyClient;
  session: Session;
  agent: Agent;
  back: (approval?: boolean) => void;
  findRequest: number;
  clock: Clock;
}) {
  const t = useT();
  const connected = client.state.status === 'connected';
  const [saved] = useState(() => cache.get(agent));
  const [page, setPage] = useState<AgentPage | undefined>(saved.page);
  useLayoutEffect(() => {
    saved.page = page;
  }, [page, saved]);
  useLayoutEffect(() => () => cache.put(agent.agentId, saved), [cache, agent.agentId, saved]);
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const [earlier, loadingEarlier] = useState(false);
  const active = useRef(0);
  const { agentId, status } = agent;
  const sessionId = session.id;
  const wasRunning = useRef(saved.agent.status === 'running');
  const backButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    backButton.current?.focus({ preventScroll: true });
  }, []);
  // Just the visible running agent refreshes. Reconnect and task completion trigger an
  // immediate read; the CLI may flush its final block a moment after the notification.
  useEffect(() => {
    if (!connected) {
      saved.until = 0;
      return;
    }
    const epoch = ++active.current;
    let timer: ReturnType<typeof setTimeout>;
    const finished = wasRunning.current && status !== 'running';
    // Only reuse a settled response for the exact same task snapshot. A resumed
    // task, reconnect, or a completion still awaiting a final flush always reads.
    if (!retry && !finished && saved.agent === agent && saved.until > Date.now() && saved.page)
      return;
    saved.agent = agent;
    saved.until = 0;
    wasRunning.current = status === 'running';
    let settled = false;
    let delay = 2000;
    let last = 0;
    async function refresh() {
      try {
        if (document.hidden && status === 'running') {
          timer = setTimeout(refresh, 4000);
          return;
        }
        const latest = await agentHistory(client, sessionId, agentId);
        if (epoch !== active.current) return;
        setPage((old) => combine(old, latest));
        setFailed(false);
        const answered =
          status === 'completed' &&
          latest.events.findLast((e) => e.payload.type !== 'run.status')?.payload.type ===
            'text.delta';
        if (status === 'running') {
          // An idle tool can take minutes. Back off when the transcript hasn't grown.
          const next = latest.events.at(-1)?.sequence ?? 0;
          delay = last && last === next ? Math.min(delay * 2, 10000) : 2000;
          last = next;
          timer = setTimeout(refresh, delay);
        } else if (
          !settled &&
          (finished ||
            latest.preparing ||
            !latest.events.length ||
            (status === 'completed' && !answered))
        ) {
          settled = true;
          timer = setTimeout(refresh, 1500);
        } else if (answered) {
          saved.until = Date.now() + 30000;
        }
      } catch {
        if (epoch === active.current) setFailed(true);
      }
    }
    setFailed(false);
    void refresh();
    return () => {
      active.current++;
      clearTimeout(timer);
    };
  }, [client, sessionId, agentId, status, connected, client.state.connectionId, retry]);
  async function loadEarlier() {
    if (!page || earlier) return;
    const epoch = active.current;
    loadingEarlier(true);
    try {
      const older = await agentHistory(client, sessionId, agentId, page.firstSequence);
      if (epoch === active.current)
        setPage((current) => (current ? combine(older, current) : current));
    } catch (error) {
      // Conversation catches this rejection to present its retryable earlier-page error.
      if (epoch === active.current) {
        if ((error as { code?: string })?.code === 'invalid_cursor') {
          setPage(undefined);
          setRetry((n) => n + 1);
        }
        throw error;
      }
    } finally {
      loadingEarlier(false);
    }
  }
  const approval =
    session.activeRun?.status === 'awaiting_approval' || session.activeRun?.activity === 'waiting';
  return (
    <section className="agent-view" data-agent-id={agentId} aria-label={t('session:agent.title')}>
      <header className="agent-header">
        <button
          type="button"
          className="agent-back"
          ref={backButton}
          onClick={() => back()}
          title={session.title}
        >
          <ArrowLeft />
          {t('session:agent.back')}
        </button>
        <div className="agent-info">
          <Bot />
          <div>
            <strong title={name(agent)}>{name(agent)}</strong>
            <small>
              <span>{agent.agentType || t('session:agent.title')}</span> · <LockKeyhole />
              {t('session:agent.readOnly')}
            </small>
          </div>
        </div>
        <AgentStatus agent={agent} />
      </header>
      {approval && (
        <button type="button" className="agent-approval" onClick={() => back(true)}>
          <CircleAlert />
          {t('session:agent.approval')} · {t('session:agent.back')}
        </button>
      )}
      {!connected ? (
        <div role="status" className="history-status">
          {t('session:agent.offline')}
        </div>
      ) : failed ? (
        <div role="alert" className="history-status">
          {t('session:agent.request')}{' '}
          <button className="agent-retry" type="button" onClick={() => setRetry((n) => n + 1)}>
            {t('session:agent.retry')}
          </button>
        </div>
      ) : null}
      {page?.truncated && (
        <div role="status" className="history-status">
          {t('session:agent.truncated')}
        </div>
      )}
      {page?.events.length ? (
        <Conversation
          readOnly
          reading={saved}
          session={{ ...session, activeRun: null }}
          here={false}
          events={page.events}
          history={{
            firstSequence: page.firstSequence,
            lastSequence: page.events.at(-1)!.sequence,
            hasEarlier: page.hasEarlier,
            loading: false,
            loadingEarlier: earlier,
          }}
          connected={connected}
          native
          ownsRun={false}
          busy={false}
          clock={clock}
          progress={undefined}
          findRequest={findRequest}
          loadEarlier={loadEarlier}
          newSession={noop}
          stopTask={noop}
          backgroundTask={noop}
          stop={noop}
          replyApproval={async () => false}
          holdApproval={noop}
        />
      ) : (
        !failed &&
        connected && (
          <div className="empty-state" role="status">
            <Bot />
            {t(
              !page
                ? 'session:history.loading'
                : page.preparing || status === 'running'
                  ? 'session:agent.preparing'
                  : 'session:agent.empty',
            )}
            {page && (
              <button type="button" className="agent-retry" onClick={() => setRetry((n) => n + 1)}>
                {t('session:agent.retry')}
              </button>
            )}
          </div>
        )
      )}
    </section>
  );
}
