import { Fragment, useEffect, useRef, useState } from 'react';
import type { DragEvent, ReactNode } from 'react';
import {
  Archive,
  ArrowLeft,
  BellOff,
  ChevronDown,
  ChevronRight,
  Ellipsis,
  Folder,
  FolderOpen,
  Laptop,
  ListOrdered,
  Pin,
  Plus,
  Search,
  SquarePen,
  X,
  Terminal,
  Hand,
} from 'lucide-react';
import { projectOf } from '@cc-desk-tunnel/protocol';
import type { Project, Session } from '@cc-desk-tunnel/protocol';
import { localeOf, useT } from './i18n.ts';
import type { T } from './i18n.ts';
import type { ConnectedDevice } from './client.ts';
import { deviceName } from './device.ts';
import NoticeBell from './NoticeBell.tsx';
import type { Notifications } from './notifications.ts';
import { ago, pathKey, projectName } from './paths.ts';
import { setPrefs, setQuietDevice, toggled, usePrefs } from './prefs.ts';
import { setLayout, useLayout } from './layout.ts';
import { IconButton } from './ui.tsx';
import { terminalState } from './RunStatus.tsx';
import type { MenuPosition } from './ui.tsx';
import { AgentToggle, AgentRows, type Agents } from './Agents.tsx';
import HelpLink from './HelpLink.tsx';
import { useDragScroll } from './useDragScroll.ts';

function activity(t: T, session: Session) {
  if (!session.activeRun && session.usageLimit?.continues) return t('nav:activity.limit');
  if (!session.activeRun)
    return session.queued?.paused
      ? t('nav:activity.queuePaused')
      : ago(t, Date.parse(session.updatedAt));
  if (session.activeRun.surface === 'terminal')
    return session.activeRun.activity === 'idle'
      ? ago(t, Date.parse(session.updatedAt))
      : terminalState(t, session.activeRun.activity);
  if (session.activeRun.waiting === 'background') return t('nav:activity.background');
  if (session.activeRun.status !== 'awaiting_approval') return t('nav:activity.running');
  return session.activeRun.waiting === 'question'
    ? t('nav:activity.question')
    : t('nav:activity.approval');
}

// The most urgent first, which stands for a folded project.
const signs = ['waiting', 'working'] as const;
type Sign = (typeof signs)[number] | 'open';
// What a session's run is to the user: it waits for them, it is at work, or it only is open, a terminal at rest.
function signOf({ activeRun: run }: Session): Sign | undefined {
  if (!run) return undefined;
  if (run.status === 'awaiting_approval' || run.activity === 'waiting') return 'waiting';
  return run.activity === 'idle' ? 'open' : 'working';
}
function RunSign({ sign }: { sign: Sign }) {
  const t = useT();
  const open = terminalState(t, 'idle');
  if (sign === 'working') return <i className="running-dot breathing" />;
  if (sign === 'open')
    return (
      <span className="session-muted" role="img" aria-label={open} title={open}>
        <Terminal />
      </span>
    );
  return (
    <i className="waiting-sign">
      <Hand />
    </i>
  );
}

// A list of sessions shows its latest few until it is listed in full.
const PAGE = 5;

// Another computer's projects with their sessions, and its plain sessions.
type Elsewhere = {
  name: string;
  // The name it gives itself, where the user named it otherwise.
  hostname?: string;
  // Connected, and its commands reach it: its sessions can be worked on from here.
  online: boolean;
  projects: Map<string, { project: Project; sessions: Session[] }>;
  plain: Session[];
};

export default function Sidebar({
  archiveView,
  changeView,
  localProjects = true,
  sessions,
  elsewhere,
  devices,
  serverDeviceId,
  selectedId,
  agents,
  projects,
  connected,
  busy,
  refreshing,
  notifications,
  select,
  openSettingsSection,
  openBgService,
  openMemory,
  newSession,
  addProject,
  createInProject,
  orderProjects,
  hereId,
  createElsewhere,
  sessionMenu,
  projectMenu,
  deviceMenu,
  footer,
}: {
  archiveView: boolean;
  changeView: (archived: boolean, first?: string) => void;
  localProjects?: boolean;
  sessions: Session[];
  // Sessions on the user's other computers: listed apart, by computer and under it by project, and not part of any
  // project here.
  elsewhere: Session[];
  devices: ConnectedDevice[];
  serverDeviceId: string | null;
  selectedId: string | undefined;
  agents: Agents;
  // The projects of all the user's computers, as the service keeps them. A session in none is a plain one.
  projects: Project[];
  // This computer, which the other computers listed are not.
  hereId?: string;
  // Starts a session in a project of another computer that is connected; none where that cannot be done.
  createElsewhere?: (deviceId: string, path: string) => void;
  connected: boolean;
  busy: boolean;
  refreshing: boolean;

  notifications: Notifications;
  select: (sessionId: string) => void;
  openSettingsSection?: (section: 'mcp') => void;
  openBgService?: (target: { deviceId?: string; name: string }) => void;
  openMemory?: (project: { deviceId: string; path: string }) => void;
  newSession: () => void;
  addProject: () => void;
  createInProject: (path: string) => void;
  // Puts a computer's projects in this order; absent where projects are not managed.
  orderProjects?: (deviceId: string, paths: string[]) => void;
  sessionMenu: (session: Session, position: MenuPosition) => void;
  // Absent where projects are not managed.
  projectMenu?: (project: Project, position: MenuPosition) => void;
  // Opens actions for another computer listed in the sidebar.
  deviceMenu?: (
    device: { id: string; name: string; hostname?: string },
    position: MenuPosition,
  ) => void;
  footer?: ReactNode;
}) {
  const t = useT();
  const prefs = usePrefs();
  const layout = useLayout();
  const [archiveScope, setArchiveScope] = useState<'all' | 'here' | 'elsewhere'>('all');
  const [search, setSearch] = useState('');
  const [searching, setSearching] = useState(false);
  // The lists listed in full rather than their latest few, for this window only.
  const [listed, setListed] = useState<string[]>([]);
  // The project a session is in; one from before computers were told apart that is listed here is this one's.
  const inProject = (session: Session) =>
    projectOf(projects, session.device?.id ?? hereId, session.projectPath);
  // A session is found by its title, and one in a project also by the project's folder and name.
  const found = (session: Session, project: Project | undefined, term: string) =>
    (project ? `${session.title} ${project.path} ${project.name ?? ''}` : session.title)
      .toLowerCase()
      .includes(term);
  const term = search.trim().toLowerCase();
  const archived = [...sessions, ...elsewhere].filter((s) => s.archivedAt);
  const archivedCount = archived.length;
  const matches =
    !archiveView && term ? archived.filter((s) => found(s, inProject(s), term)).length : 0;
  function visible(items: Session[], archive: boolean) {
    const result = items.filter(
      (s) => !!s.archivedAt === archive && (!term || found(s, inProject(s), term)),
    );
    return archive
      ? result.sort(
          (a, b) =>
            Date.parse(b.archivedAt ?? b.updatedAt) - Date.parse(a.archivedAt ?? a.updatedAt),
        )
      : result;
  }
  function local(items: Session[], remoteItems: Session[], archive: boolean) {
    const grouped = new Map<string, { project: Project; sessions: Session[] }>();
    const plain: Session[] = [];
    const pinned: Session[] = [];
    for (const project of projects)
      if (project.device.id === hereId)
        grouped.set(pathKey(project.path), { project, sessions: [] });
    for (const session of items) {
      const project = inProject(session);
      if (!archive && session.pinned) pinned.push(session);
      else if (project) grouped.get(pathKey(project.path))!.sessions.push(session);
      else plain.push(session);
    }
    // A pinned session stands on top wherever it is.
    if (!archive) for (const session of remoteItems) if (session.pinned) pinned.push(session);
    pinned.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    const first = (key: string) => (prefs.pinnedProjects.includes(key) ? 0 : 1);
    return {
      pinned,
      plain,
      groups: [...grouped.entries()]
        .map(([key, group]) => ({ key, ...group }))
        .filter(
          ({ project, sessions: members }) =>
            members.length ||
            (!archive &&
              (!term || `${project.path} ${project.name ?? ''}`.toLowerCase().includes(term))),
        )
        // Array.sort is stable: pinned projects come first, the rest keep their order.
        .sort((a, b) => first(a.key) - first(b.key)),
    };
  }

  function otherGroups(items: Session[], archive: boolean) {
    const groups = new Map<string, Elsewhere>();
    const entryOf = (device: { id: string; name: string; hostname?: string }) => {
      const entry: Elsewhere = groups.get(device.id) ?? {
        name: deviceName(t, device, serverDeviceId),
        ...(device.hostname ? { hostname: device.hostname } : {}),
        online: devices.some((item) => item.id === device.id && item.ready),
        projects: new Map(),
        plain: [],
      };
      groups.set(device.id, entry);
      return entry;
    };
    // The other computers' projects, sessions or not, whether those computers are connected or not.
    for (const project of projects)
      if (
        !archive &&
        project.device.id !== hereId &&
        (!term || `${project.path} ${project.name ?? ''}`.toLowerCase().includes(term))
      )
        entryOf(project.device).projects.set(pathKey(project.path), { project, sessions: [] });
    for (const session of items) {
      const project = inProject(session);
      // A session from before computers were told apart, whose folder is not on this one.
      const entry = entryOf(session.device ?? { id: '', name: t('nav:unknownDevice') });
      if (!archive && session.pinned) continue;
      if (!project) {
        entry.plain.push(session);
        continue;
      }
      const key = pathKey(project.path);
      const group = entry.projects.get(key) ?? { project, sessions: [] };
      group.sessions.push(session);
      entry.projects.set(key, group);
    }
    return [...groups.entries()];
  }
  function tree(archive: boolean, scope: typeof archiveScope) {
    const remote = archive && scope === 'here' ? [] : visible(elsewhere, archive);
    const here = local(
      archive && scope === 'elsewhere' ? [] : visible(sessions, archive),
      remote,
      archive,
    );
    return { ...here, remote, others: otherGroups(remote, archive) };
  }
  const { pinned, plain, groups, remote, others } = tree(archiveView, archiveScope);
  const [foldedArchive, setFoldedArchive] = useState<string[]>([]);
  const foldArchive = (key: string) => setFoldedArchive((keys) => toggled(keys, key));
  function toggleArchive() {
    setFoldedArchive([]);
    setArchiveScope('all');
    const next = tree(!archiveView, 'all');
    const firstOther = next.others.flatMap(([, device]) => [
      ...[...device.projects.values()].flatMap((group) => group.sessions),
      ...device.plain,
    ])[0];
    const first =
      next.pinned[0] ??
      next.groups.find((group) => group.sessions.length)?.sessions[0] ??
      next.plain[0] ??
      firstOther;
    changeView(!archiveView, first?.id);
  }

  // A search shows what it found, folded or not.
  const othersOpen =
    !!term || (archiveView ? !foldedArchive.includes('elsewhere') : layout.elsewhereOpen);

  // A project is dragged by its row to another place among its computer's projects, pinned or not as it is; a search
  // lists only part of them, so it cannot be.
  const [dragged, setDragged] = useState<{ device: string; key: string }>();
  const [dropAt, setDropAt] = useState<{ key: string; after: boolean }>();
  const list = useRef<HTMLElement>(null);
  const pinnedProject = (key: string) =>
    dragged?.device === hereId && prefs.pinnedProjects.includes(key);
  const order =
    dragged?.device === hereId
      ? groups
      : [...(others.find(([id]) => id === dragged?.device)?.[1].projects ?? [])].map(
          ([key, { project }]) => ({ key, project }),
        );
  const from = dragged ? order.findIndex((entry) => entry.key === dragged.key) : -1;
  // A scroll can move a different project under a stationary pointer. Use the
  // same hit test for the line and for the drop, never the previous dragover.
  function projectAt(x: number, y: number) {
    if (archiveView || !dragged || from < 0 || !orderProjects || search.trim()) return;
    const row = document.elementFromPoint(x, y)?.closest<HTMLElement>('[data-project]');
    if (!row || !list.current?.contains(row) || row.dataset.device !== dragged.device) return;
    const key = row.dataset.project!;
    const to = order.findIndex((entry) => entry.key === key);
    if (to < 0 || pinnedProject(dragged.key) !== pinnedProject(key)) return;
    const box = row.getBoundingClientRect();
    const after = y > box.top + box.height / 2;
    // Account for removing the source before inserting it at the new position.
    const index = to + Number(after) - Number(to > from);
    if (to !== from && index !== from) return { key, after, index };
  }
  function preview(x: number, y: number) {
    const next = projectAt(x, y);
    if (next?.key !== dropAt?.key || next?.after !== dropAt?.after) setDropAt(next);
    return next;
  }
  useDragScroll(list, !!dragged, preview);
  function dropProject(index: number) {
    const paths = order.map(({ project }) => project.path);
    const [path] = paths.splice(from, 1);
    paths.splice(index, 0, path);
    orderProjects?.(dragged!.device, paths);
  }
  // What makes a project one to drop beside, and its row one to drag.
  const dropTarget = (device: string, key: string, className: string) => {
    const at = dragged?.device === device && dropAt?.key === key ? dropAt : undefined;
    return {
      className: [
        className,
        dragged?.device === device && dragged.key === key && 'dragging',
        at && (at.after ? 'drop-after' : 'drop-before'),
      ]
        .filter(Boolean)
        .join(' '),
      'data-device': device,
      'data-project': key,
    };
  };
  const dragSource = (device: string, key: string) => ({
    draggable: !archiveView && !!orderProjects && !search.trim(),
    onDragStart: (event: DragEvent<HTMLElement>) => {
      event.dataTransfer.effectAllowed = 'move';
      event.dataTransfer.setData('application/x-cc-desk-project', key);
      // What follows the pointer is the folder and the name, on a chip of their own.
      const toggle = event.currentTarget.querySelector<HTMLElement>('.project-toggle');
      if (toggle) {
        toggle.classList.add('drag-image');
        event.dataTransfer.setDragImage(toggle, 16, 14);
        requestAnimationFrame(() => toggle.classList.remove('drag-image'));
      }
      setDragged({ device, key });
    },
    onDragEnd: () => {
      setDragged(undefined);
      setDropAt(undefined);
    },
  });

  // A card beside the row tells what the short line cannot: the whole title, the project and the time.
  const [card, setCard] = useState<{ session: Session; top: number; left: number } | null>(null);
  const hover = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const aside = useRef<HTMLElement>(null);
  const leave = () => {
    clearTimeout(hover.current);
    setCard(null);
  };
  useEffect(() => leave, []);

  // Folds a list away and opens it again; folded, it tells how many sessions the list holds and whether one runs.
  function foldToggle({
    open,
    label,
    icon,
    name,
    members,
    toggle,
  }: {
    open: boolean;
    label: string;
    icon: ReactNode;
    name: string;
    members: Session[];
    toggle: () => void;
  }) {
    // Folded, the most urgent of what its sessions are at.
    const sum = signs.find((sign) => members.some((session) => signOf(session) === sign));
    return (
      <button
        type="button"
        className="project-toggle"
        aria-expanded={open}
        aria-label={`${open ? t('common:collapse') : t('common:expand')}${label}`}
        onClick={toggle}
      >
        {icon}
        <span>{name}</span>
        {!open && sum && <RunSign sign={sum} />}
        {!open && members.length > 0 && <small>{members.length}</small>}
      </button>
    );
  }
  const foldElsewhere = (key: string) => () =>
    archiveView
      ? foldArchive(key)
      : setPrefs((value) => ({
          ...value,
          collapsedElsewhere: toggled(value.collapsedElsewhere, key),
        }));

  // A list shows its latest few sessions, and also the open one and those at work wherever they are, until it is
  // listed in full. A search lists all it found.
  function renderSessions(key: string, members: Session[]) {
    const kept = members.filter(
      (session, index) => index < PAGE || session.id === selectedId || session.activeRun,
    );
    if (search.trim() || kept.length === members.length) return members.map(renderSession);
    const full = listed.includes(key);
    return (
      <>
        {(full ? members : kept).map(renderSession)}
        <button
          type="button"
          className="project-more"
          onClick={() => setListed((value) => toggled(value, key))}
        >
          {full ? t('common:collapse') : t('nav:showMore', { count: members.length - kept.length })}
        </button>
      </>
    );
  }

  // The other computer a session is on.
  const computerOf = (session: Session) =>
    elsewhere.includes(session)
      ? session.device
        ? deviceName(t, session.device, serverDeviceId)
        : t('nav:unknownDevice')
      : undefined;

  function renderSession(session: Session) {
    // Among the pinned no heading names it.
    const computer = !archiveView && session.pinned ? computerOf(session) : undefined;
    const sign = signOf(session);
    return (
      <Fragment key={session.id}>
        <div
          className={`session-row ${selectedId === session.id && !agents.active ? 'selected' : ''}`}
          onContextMenu={(event) => {
            event.preventDefault();
            leave();
            sessionMenu(session, { x: event.clientX, y: event.clientY });
          }}
          onMouseEnter={(event) => {
            const row = event.currentTarget.getBoundingClientRect();
            clearTimeout(hover.current);
            hover.current = setTimeout(
              () =>
                setCard({
                  session,
                  top: row.top,
                  left: aside.current!.getBoundingClientRect().right + 8,
                }),
              600,
            );
          }}
          onMouseLeave={leave}
        >
          <AgentToggle session={session} agents={agents} />
          <button type="button" className="session-select" onClick={() => select(session.id)}>
            <strong>{session.title}</strong>
            {computer && (
              <span
                className="session-muted"
                role="img"
                aria-label={t('nav:deviceLabel', { name: computer })}
                title={t('nav:deviceLabel', { name: computer })}
              >
                <Laptop />
              </span>
            )}
            {session.muted && (
              <span
                className="session-muted"
                role="img"
                aria-label={t('nav:muted')}
                title={t('nav:muted')}
              >
                <BellOff />
              </span>
            )}
            {session.queued && (
              <span
                className={`session-queued${session.queued.paused ? ' paused' : ''}`}
                role="img"
                aria-label={t(session.queued.paused ? 'nav:queuedPaused' : 'nav:queued', {
                  count: session.queued.count,
                })}
                title={t(session.queued.paused ? 'nav:queuedPaused' : 'nav:queued', {
                  count: session.queued.count,
                })}
              >
                <ListOrdered />
                {session.queued.count}
              </span>
            )}
            {sign && <RunSign sign={sign} />}
            <small className={sign === 'waiting' ? 'waiting' : undefined}>
              {activity(t, session)}
            </small>
          </button>
          <IconButton
            title={t('nav:sessionActions')}
            className="session-more"
            onClick={(event) => {
              const box = event.currentTarget.getBoundingClientRect();
              leave();
              sessionMenu(session, { x: box.left, y: box.bottom + 4 });
            }}
          >
            <Ellipsis />
          </IconButton>
        </div>
        <AgentRows agents={agents} session={session} selected={selectedId === session.id} />
      </Fragment>
    );
  }
  return (
    <aside className="sidebar" ref={aside}>
      <div className="sidebar-brand">
        <span className="brand">CC Desk Tunnel</span>
        <NoticeBell
          notifications={notifications}
          open={select}
          openSettings={openSettingsSection}
          openBgService={openBgService}
          openMemory={openMemory}
        />
        <IconButton
          title={t('nav:archive.title')}
          className="archive-toggle"
          aria-pressed={archiveView}
          onClick={toggleArchive}
        >
          <Archive />
        </IconButton>
        <IconButton
          title={searching ? t('nav:closeSearch') : t('nav:search')}
          onClick={() => {
            setSearching((value) => !value);
            setSearch('');
          }}
        >
          {searching ? <X /> : <Search />}
        </IconButton>
      </div>
      {searching && (
        <label className="session-search">
          <Search />
          <input
            autoFocus
            aria-label={t('nav:searchSessions')}
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                setSearching(false);
                setSearch('');
              }
            }}
            placeholder={t('nav:searchPlaceholder')}
          />
        </label>
      )}
      {archiveView ? (
        <>
          <div className="archive-mode-bar">
            <button type="button" onClick={toggleArchive}>
              <ArrowLeft />
              {t('nav:archive.back')}
            </button>
            <span>{t('nav:archive.count', { count: archivedCount })}</span>
          </div>
          {localProjects && (
            <div className="archive-scope-pills">
              {(['all', 'here', 'elsewhere'] as const).map((scope) => (
                <button
                  type="button"
                  key={scope}
                  aria-pressed={archiveScope === scope}
                  onClick={() => setArchiveScope(scope)}
                >
                  {t(
                    scope === 'all'
                      ? 'nav:archive.all'
                      : scope === 'here'
                        ? 'nav:archive.here'
                        : 'nav:archive.elsewhere',
                  )}
                </button>
              ))}
            </div>
          )}
        </>
      ) : (
        <button
          type="button"
          className="side-action new-session"
          disabled={!connected || busy || refreshing}
          onClick={newSession}
        >
          <SquarePen />
          {t('nav:newSession')}
        </button>
      )}
      <nav
        ref={list}
        className="session-list"
        aria-label={t('nav:sessionList')}
        // Scrolling can change the element under the pointer just before release.
        // Accept the drag on entry too, even if no further dragover arrives.
        onDragEnter={(event) => {
          if (!dragged) return;
          event.preventDefault();
          preview(event.clientX, event.clientY);
        }}
        onDragOver={(event) => {
          if (dragged && preview(event.clientX, event.clientY)) event.preventDefault();
        }}
        onDrop={(event) => {
          if (!dragged) return;
          event.preventDefault();
          const target = projectAt(event.clientX, event.clientY);
          if (target) dropProject(target.index);
        }}
        onDragLeave={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget as Node | null))
            setDropAt(undefined);
        }}
      >
        {pinned.length > 0 && <div className="list-heading">{t('nav:pinned')}</div>}
        {pinned.map(renderSession)}
        {localProjects && (!archiveView || groups.length > 0) && (
          <div className="list-heading">
            <span className="list-heading-name">
              {t('nav:projects')}
              <HelpLink article="sessions" title={t('nav:projectsHelp')} />
            </span>
            {!archiveView && (
              <IconButton
                title={t('nav:addProject')}
                disabled={!connected || busy}
                onClick={addProject}
              >
                <Plus />
              </IconButton>
            )}
          </div>
        )}
        {groups.map(({ key, project, sessions: members }) => {
          const { path } = project;
          // A search shows what it found, folded or not.
          const collapsed =
            !term && (archiveView ? foldedArchive : prefs.collapsedProjects).includes(key);
          const name = projectName(project);
          return (
            <section {...dropTarget(project.device.id, key, 'project-group')} key={key}>
              <h2
                title={path}
                {...dragSource(project.device.id, key)}
                onContextMenu={(event) => {
                  event.preventDefault();
                  projectMenu?.(project, { x: event.clientX, y: event.clientY });
                }}
              >
                {foldToggle({
                  open: !collapsed,
                  label: t('nav:projectLabel', { name }),
                  icon: collapsed ? <Folder /> : <FolderOpen />,
                  name,
                  members,
                  toggle: () =>
                    archiveView
                      ? foldArchive(key)
                      : setPrefs((value) => ({
                          ...value,
                          collapsedProjects: toggled(value.collapsedProjects, key),
                        })),
                })}
                {prefs.pinnedProjects.includes(key) && <Pin className="pin-mark" />}
                {projectMenu && (
                  <IconButton
                    title={t('nav:projectActions', { path })}
                    className="row-action"
                    onClick={(event) => {
                      const box = event.currentTarget.getBoundingClientRect();
                      projectMenu(project, { x: box.left, y: box.bottom + 4 });
                    }}
                  >
                    <Ellipsis />
                  </IconButton>
                )}
                <IconButton
                  title={t('nav:newSessionIn', { path })}
                  className="row-action"
                  disabled={!connected || busy || refreshing}
                  onClick={() => createInProject(path)}
                >
                  <Plus />
                </IconButton>
              </h2>
              {!collapsed && renderSessions(key, members)}
              {!collapsed && !members.length && (
                <p className="project-empty">{t('nav:noSessions')}</p>
              )}
            </section>
          );
        })}
        {!archiveView && localProjects && groups.length === 0 && (
          <p className="project-empty">
            {search ? t('nav:noMatchingProjects') : t('nav:noProjects')}
          </p>
        )}
        {plain.length > 0 && (
          <div className="list-heading">{t(archiveView ? 'nav:plainSessions' : 'nav:recent')}</div>
        )}
        {plain.map(renderSession)}
        {others.length > 0 && (
          <section className="project-group">
            <h2 title={t('nav:elsewhereHint')}>
              {foldToggle({
                open: othersOpen,
                label: t(archiveView ? 'nav:archive.elsewhere' : 'nav:elsewhereSessions'),
                icon: <Laptop />,
                name: t(archiveView ? 'nav:archive.elsewhere' : 'nav:elsewhere'),
                members: archiveView ? remote : remote.filter((session) => !session.pinned),
                toggle: () =>
                  archiveView
                    ? foldArchive('elsewhere')
                    : setLayout((value) => ({ ...value, elsewhereOpen: !value.elsewhereOpen })),
              })}
              <HelpLink article="devices" title={t('nav:elsewhereHelp')} className="row-help" />
            </h2>
            {othersOpen &&
              others.map(([id, device]) => {
                // Each computer, and each folder on it, folds the same way a project does; a search opens them.
                const open = (key: string) =>
                  !!term || !(archiveView ? foldedArchive : prefs.collapsedElsewhere).includes(key);
                const projects = [...device.projects.entries()];
                const plainKey = `${id}\n`;
                const quiet = !!id && prefs.notify.quietDevices.includes(id);
                return (
                  <Fragment key={id}>
                    <div
                      className="list-heading elsewhere-device"
                      title={
                        device.hostname
                          ? t('settings:devices.hostname', { name: device.hostname })
                          : undefined
                      }
                      onContextMenu={(event) => {
                        if (!id || !deviceMenu) return;
                        event.preventDefault();
                        deviceMenu(
                          { id, name: device.name, hostname: device.hostname },
                          { x: event.clientX, y: event.clientY },
                        );
                      }}
                    >
                      {foldToggle({
                        open: open(id),
                        label: t('nav:deviceLabel', { name: device.name }),
                        icon: open(id) ? <ChevronDown /> : <ChevronRight />,
                        name: device.name,
                        members: [
                          ...projects.flatMap(([, group]) => group.sessions),
                          ...device.plain,
                        ],
                        toggle: foldElsewhere(id),
                      })}
                      {quiet && (
                        <button
                          type="button"
                          className="session-muted device-quiet-mark"
                          title={t('nav:deviceQuiet', { name: device.name })}
                          aria-label={t('nav:deviceQuiet', { name: device.name })}
                          onClick={() => setQuietDevice(id, false)}
                        >
                          <BellOff />
                        </button>
                      )}
                      <span className={`device-state${device.online ? ' online' : ''}`}>
                        {device.online ? t('nav:online') : t('nav:offline')}
                      </span>
                      {id && deviceMenu && (
                        <IconButton
                          title={t('nav:deviceActions', { name: device.name })}
                          className="row-action"
                          onClick={(event) => {
                            const box = event.currentTarget.getBoundingClientRect();
                            deviceMenu(
                              { id, name: device.name, hostname: device.hostname },
                              { x: box.left, y: box.bottom + 4 },
                            );
                          }}
                        >
                          <Ellipsis />
                        </IconButton>
                      )}
                    </div>
                    {open(id) &&
                      projects.map(([path, { project, sessions: members }]) => {
                        const key = `${id}\n${path}`;
                        const name = projectName(project);
                        return (
                          <section {...dropTarget(id, path, 'elsewhere-group')} key={path}>
                            <div
                              className="elsewhere-project"
                              title={project.path}
                              {...dragSource(id, path)}
                              onContextMenu={(event) => {
                                if (!projectMenu) return;
                                event.preventDefault();
                                projectMenu(project, { x: event.clientX, y: event.clientY });
                              }}
                            >
                              {foldToggle({
                                open: open(key),
                                label: t('nav:deviceProjectLabel', { device: device.name, name }),
                                icon: open(key) ? <FolderOpen /> : <Folder />,
                                name,
                                members,
                                toggle: foldElsewhere(key),
                              })}
                              {projectMenu && (
                                <IconButton
                                  title={t('nav:deviceProjectActions', {
                                    device: device.name,
                                    path: project.path,
                                  })}
                                  className="row-action"
                                  onClick={(event) => {
                                    const box = event.currentTarget.getBoundingClientRect();
                                    projectMenu(project, { x: box.left, y: box.bottom + 4 });
                                  }}
                                >
                                  <Ellipsis />
                                </IconButton>
                              )}
                              {createElsewhere && device.online && (
                                <IconButton
                                  title={t('nav:deviceNewSessionIn', {
                                    device: device.name,
                                    path: project.path,
                                  })}
                                  className="row-action"
                                  disabled={!connected || busy || refreshing}
                                  onClick={() => createElsewhere(id, project.path)}
                                >
                                  <Plus />
                                </IconButton>
                              )}
                            </div>
                            {open(key) && renderSessions(key, members)}
                          </section>
                        );
                      })}
                    {open(id) && device.plain.length > 0 && projects.length > 0 && (
                      <div className="elsewhere-project">
                        {foldToggle({
                          open: open(plainKey),
                          label: t('nav:devicePlainLabel', { device: device.name }),
                          icon: open(plainKey) ? <FolderOpen /> : <Folder />,
                          name: t('nav:plainSessions'),
                          members: device.plain,
                          toggle: foldElsewhere(plainKey),
                        })}
                      </div>
                    )}
                    {open(id) &&
                      (open(plainKey) || !projects.length) &&
                      renderSessions(plainKey, device.plain)}
                  </Fragment>
                );
              })}
          </section>
        )}
        {matches > 0 && (
          <button className="search-archived-hint" type="button" onClick={toggleArchive}>
            <Archive />
            {t('nav:archive.matches', { count: matches })}
          </button>
        )}
        {(archiveView || (search && !matches)) &&
          groups.length === 0 &&
          plain.length === 0 &&
          pinned.length === 0 &&
          remote.length === 0 && (
            <p className="list-empty">
              {t(archiveView && !archivedCount ? 'nav:archive.empty' : 'nav:noMatchingSessions')}
            </p>
          )}
      </nav>
      {footer}
      {card && (
        <div
          className="session-card"
          role="tooltip"
          style={{ left: card.left }}
          // Level with its row, or higher where it would run out of the window.
          ref={(element) => {
            if (element)
              element.style.top = `${Math.min(card.top, innerHeight - element.offsetHeight - 8)}px`;
          }}
        >
          <strong>{card.session.title}</strong>
          <span>
            {computerOf(card.session) ? <Laptop /> : <Folder />}
            {computerOf(card.session) && `${computerOf(card.session)} · `}
            {inProject(card.session) ? card.session.projectPath : t('nav:plainSessions')}
          </span>
          <small>
            {activity(t, card.session)} ·{' '}
            {new Date(card.session.updatedAt).toLocaleString(localeOf(t))}
          </small>
          {card.session.archivedAt && (
            <small>
              {t('session:archive.time', {
                at: new Date(card.session.archivedAt),
                formatParams: { at: { dateStyle: 'medium', timeStyle: 'short' } },
              })}
            </small>
          )}
        </div>
      )}
    </aside>
  );
}
