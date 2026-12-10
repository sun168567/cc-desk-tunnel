import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent } from 'react';
import {
  ArrowDown,
  ArrowLeft,
  Check,
  CircleAlert,
  CircleCheck,
  Copy,
  Laptop,
  Maximize2,
  Minimize2,
  RotateCw,
  Search,
  Square,
  SquareTerminal,
  Trash2,
  WrapText,
  X,
} from 'lucide-react';
import type { BgServiceSummary, Session } from '@cc-desk-tunnel/protocol';
import { formatBgDuration, groupBgServices, parseAnsi, singleLineCommand } from './bgTasks.ts';
import type { BgDeviceGroup, BgServiceTarget } from './bgTasks.ts';
import type { ConnectedDevice, ProxyClient } from './client.ts';
import { copyText } from './copy.tsx';
import type { PanelLayout } from './FilePanel.tsx';
import HelpLink from './HelpLink.tsx';
import { useT } from './i18n.ts';
import { ago } from './paths.ts';
import { isMac } from './platform.ts';
import { IconButton, Menu } from './ui.tsx';
import type { MenuItem, MenuPosition } from './ui.tsx';

const CodeViewer = lazy(() => import('./CodeViewer.tsx'));

const LOG_TAIL_LINES = 500;
const LOG_POLL_MS = 2000;
const WRAP_STORAGE_KEY = 'files:wordWrap';

function serviceKeyOf(deviceId: string, name: string) {
  return `${deviceId}\n${name}`;
}

// A full command belongs to one run of a service: a new run under the same name may have another.
function commandKeyOf(deviceId: string, service: BgServiceSummary) {
  return `${serviceKeyOf(deviceId, service.name)}\n${service.startedAt}`;
}

function StatusMark({ service }: { service: BgServiceSummary }) {
  if (service.state === 'running') {
    return <span className="bg-status-dot running" aria-hidden="true" />;
  }
  if (service.state === 'stopped') {
    return <span className="bg-status-dot stopped" aria-hidden="true" />;
  }
  return service.exitCode === 0 ? (
    <CircleCheck className="bg-status-icon ok" />
  ) : (
    <CircleAlert className="bg-status-icon failed" />
  );
}

export function BgTasksPane({
  client,
  devices,
  sessions,
  hereId,
  connected,
  canManage,
  layout,
  wordWrap,
  onToggleWordWrap,
  request,
}: {
  client: ProxyClient;
  devices: readonly ConnectedDevice[];
  sessions: readonly Session[];
  hereId?: string | null;
  connected: boolean;
  canManage: boolean;
  layout: PanelLayout;
  wordWrap: boolean;
  onToggleWordWrap: () => void;
  request?: (BgServiceTarget & { at: number }) | null;
}) {
  const t = useT();
  const narrow = layout === 'narrow';
  const groups = useMemo(
    () => groupBgServices(devices, hereId, t('files:place.local')),
    [devices, hereId, t],
  );

  const [selected, setSelected] = useState<BgServiceTarget | null>(null);
  const [narrowViewing, setNarrowViewing] = useState(false);
  const [findOpen, setFindOpen] = useState(false);
  const [findFocusAt, setFindFocusAt] = useState(0);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [actingKey, setActingKey] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [menu, setMenu] = useState<(MenuPosition & { items: MenuItem[] }) | null>(null);
  const [logs, setLogs] = useState<Record<string, { text: string; loaded: boolean }>>({});
  // Full commands of services whose summary carries only a preview, fetched once with their output.
  const [commands, setCommands] = useState<Record<string, string>>({});
  const commandsRef = useRef(commands);
  commandsRef.current = commands;
  // While the reader has scrolled up or selected text, the output shown stays as it was.
  const [frozen, setFrozen] = useState<string | null>(null);
  const [followSignal, setFollowSignal] = useState(0);
  const shownLogRef = useRef('');
  const [pageVisible, setPageVisible] = useState(() => document.visibilityState === 'visible');
  const [now, setNow] = useState(() => Date.now());

  const copyTimerRef = useRef<ReturnType<typeof setTimeout>>(undefined);
  const handledRequestAtRef = useRef<number | null>(null);

  useEffect(() => () => clearTimeout(copyTimerRef.current), []);

  useEffect(() => {
    const onVisibility = () => setPageVisible(document.visibilityState === 'visible');
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, []);

  const hasAnyRunning = useMemo(
    () => groups.some((group) => group.services.some((svc) => svc.state === 'running')),
    [groups],
  );

  // Ticks elapsed duration once per second only while visible and at least one service is running.
  useEffect(() => {
    if (!pageVisible || !hasAnyRunning) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [pageVisible, hasAnyRunning]);

  // Selects a requested service (from in-session chip or crash notification) and opens its output in narrow mode.
  useEffect(() => {
    if (!request || handledRequestAtRef.current === request.at) return;
    let targetDeviceId = request.deviceId;
    if (!targetDeviceId) {
      const matched = groups.find((group) =>
        group.services.some((svc) => svc.name === request.name),
      );
      if (matched) targetDeviceId = matched.deviceId;
    }
    if (!targetDeviceId) return;
    handledRequestAtRef.current = request.at;
    setSelected({ deviceId: targetDeviceId, name: request.name });
    setNarrowViewing(true);
    setMessage(null);
  }, [groups, request]);

  // Resolves the active group + service, falling back to the first running (or first available) service in wide/page layouts.
  const activeEntry = useMemo((): { group: BgDeviceGroup; service: BgServiceSummary } | null => {
    if (selected) {
      const group = groups.find((entry) => entry.deviceId === selected.deviceId);
      const service = group?.services.find((svc) => svc.name === selected.name);
      if (group && service) return { group, service };
    }
    if (narrow) return null;
    for (const group of groups) {
      const running = group.services.find((svc) => svc.state === 'running');
      if (running) return { group, service: running };
    }
    const firstGroup = groups[0];
    const firstService = firstGroup?.services[0];
    return firstGroup && firstService ? { group: firstGroup, service: firstService } : null;
  }, [groups, narrow, selected]);

  // Drops narrow output mode if the selected service disappears (e.g. removed or computer went offline).
  useEffect(() => {
    if (narrow && narrowViewing && !activeEntry) {
      setNarrowViewing(false);
    }
  }, [activeEntry, narrow, narrowViewing]);

  const activeGroup = activeEntry?.group ?? null;
  const activeService = activeEntry?.service ?? null;
  const activeKey =
    activeGroup && activeService ? serviceKeyOf(activeGroup.deviceId, activeService.name) : null;
  const viewerVisible = Boolean(activeEntry && (!narrow || narrowViewing));
  const activeLog = activeKey ? logs[activeKey] : undefined;
  const latestLog = activeLog?.text ?? '';
  const displayLog = frozen ?? latestLog;
  const shownLog = useMemo(() => parseAnsi(displayLog), [displayLog]);

  // Fetches tail output immediately on selection or state/restart change, and polls while running & page visible.
  useEffect(() => {
    if (
      !viewerVisible ||
      !pageVisible ||
      !connected ||
      !activeGroup?.ready ||
      !activeService ||
      !activeKey
    ) {
      return;
    }
    let cancelled = false;
    let inFlight = false;
    const deviceId = activeGroup.deviceId;
    const name = activeService.name;
    const commandKey = commandKeyOf(deviceId, activeService);
    const truncatedCommand = activeService.commandTruncated === true;

    const pull = async () => {
      if (cancelled || inFlight || document.visibilityState !== 'visible') return;
      inFlight = true;
      try {
        const reply = await client.fetch({
          type: 'bg.log',
          deviceId,
          name,
          tail: LOG_TAIL_LINES,
          ...(truncatedCommand && !commandsRef.current[commandKey] ? { command: true } : {}),
        });
        if (cancelled) return;
        const full = reply.command;
        if (full) setCommands((prev) => ({ ...prev, [commandKey]: full }));
        const content = reply.content;
        setLogs((prev) => {
          const existing = prev[activeKey];
          if (existing?.loaded && existing.text === content) return prev;
          return { ...prev, [activeKey]: { text: content, loaded: true } };
        });
      } catch {
        // Transient disconnects or rapid removals resolve via devices snapshot; avoid noisy polling banners.
      } finally {
        inFlight = false;
      }
    };

    void pull();
    if (activeService.state !== 'running') {
      return () => {
        cancelled = true;
      };
    }
    const timer = setInterval(() => {
      void pull();
    }, LOG_POLL_MS);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [
    activeGroup?.deviceId,
    activeGroup?.ready,
    activeKey,
    activeService?.endedAt,
    activeService?.name,
    activeService?.startedAt,
    activeService?.state,
    activeService?.commandTruncated,
    client,
    connected,
    pageVisible,
    viewerVisible,
  ]);

  const sessionTitleMap = useMemo(
    () => new Map(sessions.map((session) => [session.id, session.title])),
    [sessions],
  );

  const runAction = useCallback(
    async (deviceId: string, name: string, type: 'bg.stop' | 'bg.restart' | 'bg.rm') => {
      const key = serviceKeyOf(deviceId, name);
      setMessage(null);
      setActingKey(key);
      try {
        await client.request({ type, deviceId, name });
        if (type === 'bg.rm') {
          setLogs((prev) => {
            if (!(key in prev)) return prev;
            const { [key]: _removed, ...rest } = prev;
            return rest;
          });
          if (selected?.deviceId === deviceId && selected.name === name) {
            setSelected(null);
            setNarrowViewing(false);
          }
        }
      } catch (error) {
        setMessage(error instanceof Error ? error.message : t('common:failed'));
      } finally {
        setActingKey((current) => (current === key ? null : current));
      }
    },
    [client, selected, t],
  );

  // The command to copy: the summary's when it is whole, otherwise the full one from that computer.
  const fullCommandOf = useCallback(
    async (deviceId: string, service: BgServiceSummary) => {
      if (!service.commandTruncated) return service.command;
      const commandKey = commandKeyOf(deviceId, service);
      const known = commandsRef.current[commandKey];
      if (known) return known;
      const reply = await client.fetch({
        type: 'bg.log',
        deviceId,
        name: service.name,
        tail: 1,
        command: true,
      });
      const full = reply.command ?? service.command;
      setCommands((prev) => ({ ...prev, [commandKey]: full }));
      return full;
    },
    [client],
  );

  const copyCommand = useCallback(
    (key: string, deviceId: string, service: BgServiceSummary) => {
      void fullCommandOf(deviceId, service)
        .then(copyText)
        .then(
          () => {
            setCopiedKey(key);
            clearTimeout(copyTimerRef.current);
            copyTimerRef.current = setTimeout(() => {
              setCopiedKey((current) => (current === key ? null : current));
            }, 1600);
          },
          (error: unknown) =>
            setMessage(error instanceof Error ? error.message : t('common:failed')),
        );
    },
    [fullCommandOf, t],
  );

  const triggerFind = useCallback(() => {
    setFindOpen(true);
    setFindFocusAt((seq) => seq + 1);
  }, []);

  function handleKeyDownCapture(event: ReactKeyboardEvent<HTMLDivElement>) {
    const primary = isMac ? event.metaKey : event.ctrlKey;
    if (primary && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'f') {
      if (viewerVisible) {
        event.preventDefault();
        event.stopPropagation();
        triggerFind();
      }
    }
  }

  function serviceTooltip(service: BgServiceSummary): string {
    const stateLabel =
      service.state === 'running'
        ? t('files:bg.state.running')
        : service.state === 'stopped'
          ? t('files:bg.state.stopped')
          : t('files:bg.state.exitCode', { code: service.exitCode ?? 1 });
    const originTitle = service.session
      ? (sessionTitleMap.get(service.session.id) ?? service.session.title)
      : '';
    return [
      `${service.name} · ${stateLabel}`,
      originTitle ? t('files:bg.fromSession', { title: originTitle }) : '',
      service.cwd,
    ]
      .filter(Boolean)
      .join('\n');
  }

  function openServiceMenu(
    event: ReactMouseEvent,
    group: BgDeviceGroup,
    service: BgServiceSummary,
  ) {
    event.preventDefault();
    event.stopPropagation();
    const key = serviceKeyOf(group.deviceId, service.name);
    const disabled = !connected || !group.ready || actingKey === key;
    const items: MenuItem[] = [];
    if (service.state === 'running') {
      items.push({
        label: t('files:bg.stop'),
        icon: <Square />,
        disabled,
        run: () => void runAction(group.deviceId, service.name, 'bg.stop'),
      });
    }
    if (canManage) {
      items.push({
        label: t('files:bg.restart'),
        icon: <RotateCw />,
        disabled,
        run: () => void runAction(group.deviceId, service.name, 'bg.restart'),
      });
    }
    items.push({
      label: t('files:bg.copyCommand'),
      icon: <Copy />,
      separated: items.length > 0,
      run: () => copyCommand(key, group.deviceId, service),
    });
    if (canManage && service.state !== 'running') {
      items.push({
        label: t('files:bg.remove'),
        icon: <Trash2 />,
        danger: true,
        separated: true,
        disabled,
        run: () => void runAction(group.deviceId, service.name, 'bg.rm'),
      });
    }
    setMenu({ x: event.clientX, y: event.clientY, items });
  }

  if (groups.length === 0) {
    return (
      <div className="file-panel-body bg-panel-body is-empty">
        <div className="file-state bg-empty-state">
          <span className="file-state-badge">
            <SquareTerminal />
          </span>
          <div className="bg-empty-title">
            <b>{t('files:bg.empty')}</b>
            <HelpLink article="bg-services" title={t('files:bg.help')} />
          </div>
        </div>
      </div>
    );
  }

  shownLogRef.current = displayLog;
  const hasNewOutput = frozen !== null && frozen !== latestLog;
  const isActing = Boolean(activeKey && actingKey === activeKey);
  const actionsDisabled = !connected || !activeGroup?.ready || isActing;
  const shownCommand =
    activeGroup && activeService
      ? (commands[commandKeyOf(activeGroup.deviceId, activeService)] ??
        `${activeService.command}${activeService.commandTruncated ? '…' : ''}`)
      : '';

  return (
    <div
      className={`file-panel-body bg-panel-body ${viewerVisible ? 'is-previewing' : ''}`}
      onKeyDownCapture={handleKeyDownCapture}
    >
      <div className="file-tree-pane bg-list-pane">
        <div className="bg-groups" role="list" aria-label={t('files:bg.title')}>
          {groups.map((group) => (
            <section className="bg-group" key={group.deviceId}>
              <header className="bg-group-head" title={group.here ? group.deviceName : undefined}>
                <Laptop />
                <span>{group.label}</span>
              </header>
              {group.services.map((service) => {
                const key = serviceKeyOf(group.deviceId, service.name);
                const isSelected =
                  (!narrow || narrowViewing) &&
                  activeGroup?.deviceId === group.deviceId &&
                  activeService?.name === service.name;
                const timeText =
                  service.state === 'running'
                    ? formatBgDuration(t, service.startedAt, now)
                    : service.endedAt
                      ? ago(t, Date.parse(service.endedAt))
                      : '';
                return (
                  <button
                    key={key}
                    type="button"
                    role="listitem"
                    className={`file-row bg-row ${isSelected ? 'selected' : ''}`}
                    title={serviceTooltip(service)}
                    onClick={() => {
                      setSelected({ deviceId: group.deviceId, name: service.name });
                      setNarrowViewing(true);
                      setMessage(null);
                    }}
                    onContextMenu={(event) => openServiceMenu(event, group, service)}
                  >
                    <StatusMark service={service} />
                    <span className="file-name bg-row-name">{service.name}</span>
                    {timeText && <span className="bg-row-time">{timeText}</span>}
                  </button>
                );
              })}
            </section>
          ))}
        </div>
      </div>

      {(!narrow || narrowViewing) &&
        (activeGroup && activeService && activeKey ? (
          <section className="file-preview bg-preview" aria-label={activeService.name}>
            <div className="file-preview-head bg-preview-head">
              <div className="bg-preview-title" title={serviceTooltip(activeService)}>
                {narrow && (
                  <IconButton
                    className="bg-back-btn"
                    title={t('files:bg.backToList')}
                    onClick={() => setNarrowViewing(false)}
                  >
                    <ArrowLeft />
                  </IconButton>
                )}
                <StatusMark service={activeService} />
                <strong className="bg-detail-name">{activeService.name}</strong>
                {activeService.state === 'exited' && (
                  <span
                    className={`bg-exit-pill ${activeService.exitCode === 0 ? 'ok' : 'failed'}`}
                  >
                    {t('files:bg.state.exitCode', { code: activeService.exitCode ?? 1 })}
                  </span>
                )}
                {activeService.state === 'stopped' && (
                  <span className="bg-exit-pill stopped">{t('files:bg.state.stopped')}</span>
                )}
                {activeService.state === 'running' && (
                  <span className="bg-detail-duration">
                    {formatBgDuration(t, activeService.startedAt, now)}
                  </span>
                )}
              </div>
              <div className="file-viewer-actions">
                <IconButton
                  className={wordWrap ? 'active' : ''}
                  title={t('files:wordWrap')}
                  aria-pressed={wordWrap}
                  onClick={onToggleWordWrap}
                >
                  <WrapText />
                </IconButton>
                <IconButton
                  className={findOpen ? 'active' : ''}
                  title={t('files:find.open')}
                  aria-pressed={findOpen}
                  onClick={() => {
                    if (findOpen) setFindOpen(false);
                    else triggerFind();
                  }}
                >
                  <Search />
                </IconButton>
                {activeService.state === 'running' && (
                  <IconButton
                    title={t('files:bg.stop')}
                    disabled={actionsDisabled}
                    onClick={() =>
                      void runAction(activeGroup.deviceId, activeService.name, 'bg.stop')
                    }
                  >
                    <Square />
                  </IconButton>
                )}
                {canManage && (
                  <IconButton
                    title={t('files:bg.restart')}
                    disabled={actionsDisabled}
                    onClick={() =>
                      void runAction(activeGroup.deviceId, activeService.name, 'bg.restart')
                    }
                  >
                    <RotateCw />
                  </IconButton>
                )}
                {canManage && activeService.state !== 'running' && (
                  <IconButton
                    title={t('files:bg.remove')}
                    disabled={actionsDisabled}
                    onClick={() =>
                      void runAction(activeGroup.deviceId, activeService.name, 'bg.rm')
                    }
                  >
                    <Trash2 />
                  </IconButton>
                )}
              </div>
            </div>

            <div
              className="bg-command-bar"
              title={`${activeService.command}${activeService.commandTruncated ? '…' : ''}\n${activeService.cwd}`}
            >
              <span className="bg-shell-tag">{activeService.shell}</span>
              <code className="bg-command-text">{singleLineCommand(shownCommand)}</code>
              <IconButton
                className="bg-copy-btn"
                title={copiedKey === activeKey ? t('files:bg.copied') : t('files:bg.copyCommand')}
                onClick={() => copyCommand(activeKey, activeGroup.deviceId, activeService)}
              >
                {copiedKey === activeKey ? <Check /> : <Copy />}
              </IconButton>
            </div>

            {message && (
              <div className="file-message" role="alert">
                <span>{message}</span>
                <IconButton title={t('files:closeNotice')} onClick={() => setMessage(null)}>
                  <X />
                </IconButton>
              </div>
            )}

            <div className="file-preview-body is-code bg-output-body">
              <Suspense fallback={null}>
                <CodeViewer
                  cacheKey={`bg:${activeKey}:${activeService.startedAt}`}
                  path={`${activeService.name}.log`}
                  text={shownLog.text}
                  marks={shownLog.marks}
                  wordWrap={wordWrap}
                  findOpen={findOpen}
                  findFocusAt={findFocusAt}
                  gotoSignal={0}
                  follow={{
                    signal: followSignal,
                    onChange: (following) =>
                      setFrozen(following ? null : (prev) => prev ?? shownLogRef.current),
                  }}
                  onFindOpenChange={setFindOpen}
                />
              </Suspense>
              {hasNewOutput && (
                <button
                  type="button"
                  className="bg-new-output"
                  onClick={() => setFollowSignal((signal) => signal + 1)}
                >
                  <ArrowDown />
                  {t('files:bg.newOutput')}
                </button>
              )}
              {activeLog?.loaded && shownLog.text.length === 0 && (
                <span className="bg-output-empty" aria-hidden="true">
                  {t('files:bg.noOutput')}
                </span>
              )}
            </div>
          </section>
        ) : (
          <section className="file-preview empty" aria-label={t('files:bg.title')}>
            <span className="file-state-badge">
              <SquareTerminal />
            </span>
            <b>{t('files:bg.choose')}</b>
          </section>
        ))}

      {menu && <Menu label={t('files:bg.title')} {...menu} onClose={() => setMenu(null)} />}
    </div>
  );
}

// Standalone side-panel shell for browser & mobile where local/SFTP file browsing (`window.desktop.files`) is absent.
export function BgTasksSidePanel({
  client,
  devices,
  sessions,
  hereId,
  connected,
  canManage,
  layout,
  setPage,
  close,
  request,
}: {
  client: ProxyClient;
  devices: readonly ConnectedDevice[];
  sessions: readonly Session[];
  hereId?: string | null;
  connected: boolean;
  canManage: boolean;
  layout: PanelLayout;
  setPage: (page: boolean) => void;
  close: () => void;
  request?: (BgServiceTarget & { at: number }) | null;
}) {
  const t = useT();
  const [wordWrap, setWordWrap] = useState(() => localStorage.getItem(WRAP_STORAGE_KEY) !== 'off');
  const toggleWordWrap = useCallback(() => {
    setWordWrap((prev) => {
      const next = !prev;
      localStorage.setItem(WRAP_STORAGE_KEY, next ? 'on' : 'off');
      return next;
    });
  }, []);

  return (
    <div className={`file-panel layout-${layout}`}>
      <header className="file-panel-head">
        <span className="file-place-only">
          <SquareTerminal />
          {t('files:bg.title')}
        </span>
        <span className="grow" />
        <HelpLink article="bg-services" title={t('files:bg.help')} />
        <IconButton
          title={layout === 'page' ? t('files:toSide') : t('files:toPage')}
          onClick={() => setPage(layout !== 'page')}
        >
          {layout === 'page' ? <Minimize2 /> : <Maximize2 />}
        </IconButton>
        <IconButton title={t('nav:bg.close')} onClick={close}>
          <X />
        </IconButton>
      </header>
      <BgTasksPane
        client={client}
        devices={devices}
        sessions={sessions}
        hereId={hereId}
        connected={connected}
        canManage={canManage}
        layout={layout}
        wordWrap={wordWrap}
        onToggleWordWrap={toggleWordWrap}
        request={request}
      />
    </div>
  );
}
