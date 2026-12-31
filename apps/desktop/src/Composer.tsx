import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import type { DraftStore } from './drafts.ts';
import type { CSSProperties, ReactNode, RefObject } from 'react';
import {
  AppWindow,
  ArrowUp,
  Folder,
  Laptop,
  GitBranch,
  Play,
  Plus,
  RefreshCw,
  Shrink,
  FolderSync,
  Square,
  SquareSlash,
  SquareTerminal,
} from 'lucide-react';
import { isWindowsPath } from '@cc-desk-tunnel/protocol';
import type { SessionBgEntry } from './bgTasks.ts';
import type {
  Task,
  AccountQuota,
  Effort,
  NativeCapabilities,
  NativeMetrics,
  NativeSession,
  PermissionMode,
  Session,
} from '@cc-desk-tunnel/protocol';
import { useT } from './i18n.ts';
import { slashCommands } from './commands.ts';
import ComposerControls from './ComposerControls.tsx';
import TaskChecklist from './TaskChecklist.tsx';
import MessageInput, { messageLimit } from './MessageInput.tsx';
import type { MessageInputHandle } from './MessageInput.tsx';
import PermissionMenu from './PermissionMenu.tsx';
import { comboOf, show } from './shortcuts.ts';
import { IconButton } from './ui.tsx';
import type { MenuPosition } from './ui.tsx';

// A press shows as a hold only once held past a click, and counts once the ring round the send button is full; let go
// before that, it was thought better of.
const HELD_MS = 200;
const HOLD_MS = 700;

export type Scenario = 'chat' | 'tool' | 'question' | 'plan' | 'error';
// A draft that is only a slash and an optional command name opens the command menu.
const slashDraft = /^[/\\][^ \n]*$/;

// The branch the project's working tree is on, read from the project by the desktop; it is looked at again
// whenever the window comes back to the front or a run ends, the moments it may have changed.
function useBranch(path: string, running: boolean) {
  const [branch, setBranch] = useState<string | null>(null);
  useEffect(() => {
    if (!window.desktop) return;
    let current = true;
    const read = () =>
      void window.desktop!.gitBranch(path).then(
        (value) => current && setBranch(value),
        () => current && setBranch(null),
      );
    read();
    window.addEventListener('focus', read);
    return () => {
      current = false;
      window.removeEventListener('focus', read);
    };
  }, [path, running]);
  return branch;
}

export default function Composer({
  input,
  session,
  projectName,
  chooseProject,
  elsewhere,
  drafts,
  native,
  connected,
  busy,
  refreshing,
  canRefreshModels,
  ownsRun,
  notice,
  sendingOff,
  controlsDisabled,
  slashOpen,
  setSlashOpen,
  canCompact,
  scenario,
  setScenario,
  defaultModel,
  defaultEffort,
  capabilities,
  nativeSession,
  metrics,
  quota,
  apiKey,
  tasks,
  openAccount,
  send,
  enqueue,
  queueKey,
  enterQueues,
  terminalControl,
  queuePanel,
  pending,
  takeBack,
  resume,
  compact,
  refresh,
  configure,
  stop,
  syncInstructions,
  here,
  runningBg,
  onOpenBg,
}: {
  // The box the message is written in, which other parts of the window put things in too.
  input: RefObject<MessageInputHandle | null>;
  session: Session;
  // This computer, as the service knows it.
  here?: { id: string; name: string };
  runningBg?: readonly SessionBgEntry[];
  onOpenBg?: (entries: readonly SessionBgEntry[], anchor: MenuPosition) => void;
  // Absent for a session that belongs to no project.
  projectName: string | null;
  // Opens the list of projects the session can be moved to; absent while it cannot be moved.
  chooseProject?: (position: MenuPosition) => void;
  // The other computer the session is on, named where the bar that says so was closed; pressed, it comes back.
  elsewhere?: { name: string; show: () => void };
  drafts: DraftStore;
  // Messages sent while Claude works wait for it to take them; ↑ in an empty box takes them back to be changed.
  pending?: boolean;
  takeBack?: () => void;
  native: boolean;
  connected: boolean;
  busy: boolean;
  refreshing: boolean;
  canRefreshModels: boolean;
  ownsRun: boolean;
  // Stands in the place of what the session is on, above the box: that the connection is gone.
  notice?: ReactNode;
  // Why nothing can be sent now, if so; the box takes text all the same.
  sendingOff: string | null;
  controlsDisabled: boolean;
  slashOpen: boolean;
  setSlashOpen: (open: boolean) => void;
  canCompact: boolean;
  scenario: Scenario;
  setScenario: (scenario: Scenario) => void;
  defaultModel: string | null;
  defaultEffort: Effort | null;
  capabilities: NativeCapabilities | null;
  nativeSession: NativeSession | null;
  metrics: NativeMetrics | null;
  quota: AccountQuota | null;
  // The service uses an API key, billed by usage, instead of the subscription.
  apiKey: boolean;
  // Claude Code's task list as the session's events leave it.
  tasks: Task[];
  openAccount: () => void;
  // Sends the draft, or the text given instead of it.
  send: (text: string) => void;
  enqueue: (text: string) => void;
  queueKey: string;
  // While a run goes on, Enter and the send button queue the draft, and the queue key and a hold send it at once.
  enterQueues: boolean;
  terminalControl?: ReactNode;
  queuePanel: ReactNode;
  // Continues an interrupted turn or a paused queue when the draft is empty.
  resume?: () => void;
  compact: () => void;
  refresh: () => void;
  configure: (values: {
    model?: string | null;
    effort?: Effort | null;
    permissionMode?: PermissionMode;
  }) => Promise<void>;
  stop: () => void;
  // Opens the sync of the project's instructions and skills with the service, where it can be done.
  syncInstructions?: () => void;
}) {
  const t = useT();
  const draft = useSyncExternalStore(drafts.subscribe, () => drafts.get(session.id));
  const setDraft = (text: string) => drafts.set(session.id, text);
  const running = !!session.activeRun && session.activeRun.surface !== 'terminal';
  // While a run goes on, Enter and a click send one way and the queue key and a hold the other.
  const first = () =>
    !sendingOff && (running && enterQueues ? enqueue : send)(drafts.get(session.id));
  const second = () =>
    !sendingOff && (running && enterQueues ? send : enqueue)(drafts.get(session.id));
  const [holding, setHolding] = useState(false);
  const holdTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  // A press that was held is no click, whether it counted or not.
  const held = useRef(false);
  useEffect(
    () => () => {
      clearTimeout(holdTimer.current);
      setHolding(false);
    },
    [running],
  );
  function press() {
    held.current = false;
    clearTimeout(holdTimer.current);
    holdTimer.current = setTimeout(() => {
      held.current = true;
      setHolding(true);
      holdTimer.current = setTimeout(() => {
        setHolding(false);
        second();
      }, HOLD_MS - HELD_MS);
    }, HELD_MS);
  }
  function release() {
    clearTimeout(holdTimer.current);
    setHolding(false);
  }
  const tooLong = draft.length > messageLimit;
  const toolbar = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const bar = toolbar.current!;
    const fit = () => {
      bar.classList.remove('compact-permission');
      bar.classList.add('measuring');
      bar.classList.toggle(
        'compact-permission',
        bar.lastElementChild!.getBoundingClientRect().right +
          parseFloat(getComputedStyle(bar).paddingRight) >
          bar.getBoundingClientRect().right,
      );
      bar.classList.remove('measuring');
    };
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(bar);
    for (const child of bar.children) observer.observe(child);
    return () => observer.disconnect();
  }, [session, native, capabilities, nativeSession, !!resume, !!draft.trim()]);
  // The message box takes no more than half of the height it shares with the conversation, whatever stands between
  // them: this is that half, and the stylesheet fits whole lines into it. Their sum stays as the box grows.
  const area = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const conversation = area.current!.parentElement!.querySelector<HTMLElement>(
      ':scope > .conversation-frame > .conversation',
    );
    const box = area.current!.querySelector<HTMLElement>('.message-input');
    if (!conversation || !box) return;
    const share = () =>
      box.style.setProperty(
        '--half',
        `${Math.floor((conversation.offsetHeight + box.offsetHeight) / 2)}px`,
      );
    share();
    const observer = new ResizeObserver(share);
    observer.observe(conversation);
    return () => observer.disconnect();
  }, []);
  const branch = useBranch(session.projectPath, !!session.activeRun);
  const [dropping, setDropping] = useState(false);
  // The command menu: this window's own actions, then Claude Code's commands that fit what follows the slash. Enter
  // runs the one picked; Tab or a click puts a command in the box, to be given its arguments.
  // Until the keys pick one, the first that can be used is picked.
  const [pick, setPick] = useState<number | null>(null);
  const menu = useRef<HTMLDivElement>(null);
  const typed = slashOpen ? draft.slice(1).toLowerCase() : '';
  const items: {
    key: string;
    icon: ReactNode;
    title: ReactNode;
    detail: ReactNode;
    disabled: boolean;
    run: () => void;
    fill?: string;
  }[] = [
    ...('compact'.startsWith(typed)
      ? [
          {
            key: 'compact',
            icon: <Shrink />,
            title: t('session:composer.compact'),
            detail: running
              ? t('session:queue.compactAfter')
              : metrics?.context
                ? t('session:composer.contextUsed', { percent: metrics.context.percentage })
                : '/compact',
            disabled: running ? !!sendingOff : !canCompact,
            run: compact,
          },
        ]
      : []),
    ...(syncInstructions && 'sync'.startsWith(typed)
      ? [
          {
            key: 'sync',
            icon: <FolderSync />,
            title: t('session:composer.sync'),
            detail: t('session:composer.syncDetail'),
            disabled: false,
            run: () => {
              setSlashOpen(false);
              setDraft('');
              syncInstructions();
            },
          },
        ]
      : []),
    ...('refresh'.startsWith(typed)
      ? [
          {
            key: 'refresh',
            icon: <RefreshCw />,
            title: t('session:composer.refresh'),
            detail: t('session:composer.refreshDetail'),
            disabled: !connected || refreshing,
            run: () => {
              setSlashOpen(false);
              setDraft('');
              refresh();
            },
          },
        ]
      : []),
    ...(slashOpen ? slashCommands(t, capabilities, typed) : []).map((command) => ({
      key: `/${command.name}`,
      icon: <SquareSlash />,
      title: (
        <>
          /{command.name}
          {command.argumentHint && <em>{command.argumentHint}</em>}
        </>
      ),
      detail: command.description,
      disabled: !!sendingOff,
      run: () => send(`/${command.name}`),
      fill: `/${command.name} `,
    })),
  ];
  const menuShown = native && slashOpen && items.length > 0;
  const at =
    pick === null
      ? Math.max(
          0,
          items.findIndex((item) => !item.disabled),
        )
      : Math.min(pick, items.length - 1);
  useEffect(() => {
    menu.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [at, menuShown]);
  function fill(text: string) {
    setDraft(text);
    setSlashOpen(false);
    input.current?.focus();
  }
  // A file reaches Claude as its Windows path in the message, where it was put: Claude reads it through the
  // execution channel, the same way it reads the project. The box shows it as the file (see MessageInput). For a
  // session on another computer, or on the service, the path says which computer it is on: Claude reaches it there
  // by its name, as it reaches any of the user's computers that is online.
  function attach(paths: string[]) {
    if (!paths.length) return;
    const away = here && session.device && session.device.id !== here.id;
    input.current?.insert(paths, away ? t('session:composer.fileOn', { name: here.name }) : '');
  }
  const shown = useRef(session.id);
  shown.current = session.id;
  // Files copied in Explorer have a path. A picture that is only on the clipboard (a screenshot, an image
  // copied from a page) has none: the client saves it on this computer and its path is attached like any other.
  async function paste(files: File[]) {
    const pasted = session.id;
    const found: string[] = [];
    for (const file of files) {
      const path = window.desktop!.pathForFile(file);
      if (path) found.push(path);
      else if (file.type.startsWith('image/'))
        try {
          found.push(
            await window.desktop!.saveImage(file.type, new Uint8Array(await file.arrayBuffer())),
          );
        } catch {
          // A picture that could not be saved is left out; the rest is still attached.
        }
    }
    if (shown.current === pasted) attach(found);
  }
  return (
    <div className="composer-area" ref={area}>
      <TaskChecklist tasks={tasks} working={busy} />
      {menuShown && (
        <div
          className="slash-menu"
          role="listbox"
          aria-label={t('session:composer.commands')}
          ref={menu}
        >
          {items.map((item, index) => (
            <button
              key={item.key}
              type="button"
              role="option"
              aria-selected={index === at}
              disabled={item.disabled}
              // The message box keeps the focus, and with it the keys.
              onMouseDown={(event) => event.preventDefault()}
              onMouseEnter={() => setPick(index)}
              onClick={() => (item.fill ? fill(item.fill) : item.run())}
            >
              {item.icon}
              <span>
                {item.title}
                <small>{item.detail}</small>
              </span>
            </button>
          ))}
        </div>
      )}
      {notice || (
        <div className="composer-context">
          {elsewhere && (
            <button
              type="button"
              className="chip quiet"
              title={t('session:elsewhere.show')}
              onClick={elsewhere.show}
            >
              <Laptop />
              <span>{elsewhere.name}</span>
            </button>
          )}
          <button
            type="button"
            className="chip quiet"
            aria-label={t('session:composer.project')}
            aria-haspopup="menu"
            title={session.projectPath}
            disabled={!chooseProject}
            onClick={(event) => {
              const box = event.currentTarget.getBoundingClientRect();
              chooseProject!({ x: box.left, y: box.top - 6, above: true });
            }}
          >
            <Folder />
            <span>{projectName ?? t('session:composer.plain')}</span>
          </button>
          {branch && (
            <span className="chip quiet" title={t('session:composer.branch')}>
              <GitBranch />
              <span>{branch}</span>
            </span>
          )}
          {native &&
            (terminalControl || (
              <span className="chip surface-chip sdk" title={t('session:composer.surfaceSdk')}>
                <AppWindow />
                <span>SDK</span>
              </span>
            ))}
          {runningBg && runningBg.length > 0 && onOpenBg && (
            <button
              type="button"
              className="chip quiet bg-session-chip"
              aria-label={t('session:composer.bgRunning', { count: runningBg.length })}
              aria-haspopup={runningBg.length > 1 ? 'menu' : undefined}
              title={runningBg.map((entry) => entry.service.name).join(', ')}
              onClick={(event) => {
                const box = event.currentTarget.getBoundingClientRect();
                onOpenBg(runningBg, { x: box.left, y: box.top - 6, above: true });
              }}
            >
              <span className="bg-status-dot running" aria-hidden="true" />
              <SquareTerminal />
              <span>{runningBg.length === 1 ? runningBg[0]!.service.name : runningBg.length}</span>
            </button>
          )}
        </div>
      )}
      {queuePanel}
      <form
        className={`composer ${dropping ? 'dropping' : ''}`}
        onSubmit={(event) => {
          event.preventDefault();
          first();
        }}
        onDragOver={(event) => {
          if (!window.desktop || sendingOff || !event.dataTransfer.types.includes('Files')) return;
          event.preventDefault();
          setDropping(true);
        }}
        onDragLeave={() => setDropping(false)}
        onDrop={(event) => {
          setDropping(false);
          if (!window.desktop || sendingOff || !event.dataTransfer.files.length) return;
          event.preventDefault();
          void paste([...event.dataTransfer.files]);
        }}
      >
        <MessageInput
          ref={input}
          windows={isWindowsPath(session.projectPath)}
          placeholder={
            pending && takeBack
              ? t('session:composer.pendingHint')
              : session.activeRun?.surface !== 'terminal'
                ? t('session:composer.placeholder')
                : session.activeRun.activity === 'waiting'
                  ? t('session:composer.terminalWaiting')
                  : t('session:composer.toTerminal')
          }
          value={draft}
          onChange={(text) => {
            setDraft(text);
            setSlashOpen(native && slashDraft.test(text));
            setPick(null);
          }}
          onPaste={(event) => {
            // Pasted text is left to the browser, also when a program put a picture of it beside the text.
            if (!window.desktop || !event.clipboardData.files.length) return;
            const files = [...event.clipboardData.files];
            const text = event.clipboardData.getData('text/plain');
            const usable = files.filter(
              (file) =>
                window.desktop!.pathForFile(file) || (!text && file.type.startsWith('image/')),
            );
            if (!usable.length) return;
            event.preventDefault();
            void paste(usable);
          }}
          onKeyDown={(event) => {
            if (queueKey && comboOf(event) === queueKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              if (!tooLong && !event.repeat) second();
              return;
            }
            if (event.key === 'Escape') {
              setSlashOpen(false);
              return;
            }
            if (menuShown && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
              event.preventDefault();
              setPick((at + (event.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length);
              return;
            }
            if (event.key === 'ArrowUp' && !draft && pending && takeBack && !menuShown) {
              event.preventDefault();
              takeBack();
              return;
            }
            if (menuShown && event.key === 'Tab' && !event.shiftKey) {
              event.preventDefault();
              const command = items[at].fill;
              if (command) fill(command);
              return;
            }
            if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
              // A touch keyboard has no Shift+Enter: there Enter starts a new line and the send button sends.
              if (!menuShown && matchMedia('(pointer: coarse)').matches) return;
              event.preventDefault();
              if (!menuShown) {
                if (!tooLong) first();
              } else if (!items[at].disabled) items[at].run();
            }
          }}
        />
        <div className="composer-toolbar" ref={toolbar}>
          {window.desktop && (
            <IconButton
              title={t('session:composer.addFiles')}
              className="attach-button"
              disabled={!!sendingOff}
              onClick={() => void window.desktop!.chooseFiles().then(attach)}
            >
              <Plus />
            </IconButton>
          )}
          {!native ? (
            <label className="scenario-label">
              {t('session:simulation.scenario')}
              <select
                aria-label={t('session:simulation.label')}
                value={scenario}
                onChange={(event) => setScenario(event.target.value as Scenario)}
                disabled={!!sendingOff}
              >
                <option value="chat">{t('session:simulation.chat')}</option>
                <option value="tool">{t('session:simulation.approval')}</option>
                <option value="question">{t('session:simulation.question')}</option>
                <option value="plan">{t('session:simulation.plan')}</option>
                <option value="error">{t('session:simulation.upstreamError')}</option>
              </select>
            </label>
          ) : (
            <PermissionMenu
              mode={session.permissionMode}
              disabled={controlsDisabled}
              change={(permissionMode) => void configure({ permissionMode })}
            />
          )}
          <span className="toolbar-space" />
          {/* Coming and going, it moves neither the model nor the button that sends. */}
          {session.activeRun &&
            session.activeRun.waiting !== 'background' &&
            session.activeRun.surface !== 'terminal' && (
              <IconButton
                title={t('session:composer.stop')}
                className="stop-button"
                disabled={!connected || !ownsRun || busy}
                onClick={stop}
              >
                <Square />
              </IconButton>
            )}
          {native && (
            <ComposerControls
              key={session.id}
              model={session.model}
              effort={session.effort}
              defaultModel={defaultModel}
              defaultEffort={defaultEffort}
              capabilities={capabilities}
              nativeSession={nativeSession}
              metrics={metrics}
              quota={quota}
              apiKey={apiKey}
              openAccount={openAccount}
              disabled={controlsDisabled}
              configure={configure}
              refresh={refresh}
              refreshing={refreshing}
              canRefreshModels={canRefreshModels}
            />
          )}
          {resume && !draft.trim() ? (
            <IconButton
              title={t('session:composer.continue')}
              className="send-button"
              onClick={resume}
            >
              <Play />
            </IconButton>
          ) : (
            (!session.activeRun || native || running) && (
              <button
                type="submit"
                className="icon-button send-button"
                aria-label={t('session:composer.send')}
                aria-description={sendingOff ?? undefined}
                title={
                  sendingOff ??
                  (tooLong
                    ? t('session:composer.tooLong', { limit: messageLimit })
                    : running
                      ? t(queueKey ? 'session:queue.sendHint' : 'session:queue.holdHint', {
                          key: show(t, queueKey),
                          first: t(enterQueues ? 'session:queue.queue' : 'session:queue.now'),
                          second: t(enterQueues ? 'session:queue.now' : 'session:queue.queue'),
                        })
                      : t('session:composer.send'))
                }
                disabled={!draft.trim() || tooLong || !!sendingOff}
                {...(running && {
                  onPointerDown: (event) => event.button === 0 && press(),
                  onPointerUp: release,
                  onPointerLeave: release,
                  onPointerCancel: release,
                  onContextMenu: (event) => event.preventDefault(),
                  onClick: (event) => {
                    if (!held.current) return;
                    held.current = false;
                    event.preventDefault();
                  },
                })}
              >
                <ArrowUp />
                {holding && (
                  <svg
                    className="send-ring"
                    viewBox="0 0 36 36"
                    aria-hidden="true"
                    style={{ '--press': `${HOLD_MS - HELD_MS}ms` } as CSSProperties}
                  >
                    <circle cx="18" cy="18" r="16.5" pathLength="1" />
                  </svg>
                )}
              </button>
            )
          )}
        </div>
      </form>
    </div>
  );
}
