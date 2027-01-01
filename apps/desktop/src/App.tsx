import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useEffectEvent,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import type { CSSProperties, PointerEvent as ReactPointerEvent } from 'react';
import { flushSync } from 'react-dom';
import { wordsText } from '@cc-desk-tunnel/i18n';
import {
  Archive,
  ArchiveRestore,
  Lock,
  Bell,
  BellOff,
  Brain,
  CircleHelp,
  Download,
  FileDown,
  FolderInput,
  FolderMinus,
  Folder,
  FolderOpen,
  FolderSymlink,
  FolderSync,
  GitFork,
  Laptop,
  LogOut,
  Pencil,
  Pin,
  PinOff,
  Plus,
  RefreshCw,
  ScrollText,
  Settings,
  SquareTerminal,
  Tag,
  Trash2,
  Unplug,
  UserRound,
  X,
} from 'lucide-react';
import { GithubMark, openProject, project } from './project.tsx';
import type {
  Device,
  Effort,
  EventPayload,
  PermissionMode,
  Project,
  Session,
  SessionEvent,
} from '@cc-desk-tunnel/protocol';
import {
  FORCED_UPGRADE_SINCE,
  accountReady,
  isWindowsPath,
  platformOf,
  projectOf,
  runWorking,
  tasksOf,
} from '@cc-desk-tunnel/protocol';
import { browserSession, browserSocket, watchActivity } from './browser-api.ts';
import { CertificateWarning } from './WebGate.tsx';
import { hostCapabilities } from './host-capabilities.ts';
import AccountPanel from './AccountPanel.tsx';
import { QuotaSummary } from './QuotaSummary.tsx';
import { ProxyClient, RequestInterruptedError } from './client.ts';
import { Trans } from 'react-i18next';
import { say, useT } from './i18n.ts';
import Composer from './Composer.tsx';
import TerminalControl from './TerminalControl.tsx';
import SessionBar from './SessionBar.tsx';
import { deviceName, isHere, thisDevice } from './device.ts';
import { clientInstallers, updatePolicy } from './client-update-policy.ts';
import { useClientUpgrade } from './client-upgrade.ts';
import QueuePanel from './QueuePanel.tsx';
import UsageLimitNotice from './UsageLimitNotice.tsx';
import { queueHold } from './queue.ts';
import { useDrafts } from './drafts.ts';
import { useDrawerSwipe } from './useDrawerSwipe.ts';
import { useWebNavigation } from './useWebNavigation.ts';
import type { Place } from './useWebNavigation.ts';
import SchedulePanel from './SchedulePanel.tsx';
import { outcomeText, taskMessage, typeIntoTerminal, useSchedules } from './schedules.ts';
import type { Scenario } from './Composer.tsx';
import { useAgents, AgentView } from './Agents.tsx';
import Conversation from './Conversation.tsx';
import { pendingMessages } from './transcript.ts';
import { BgTasksSidePanel } from './BgTasksPane.tsx';
import { countRunningBgServices, sessionRunningBgServices, singleLineCommand } from './bgTasks.ts';
import type { BgServiceTarget, SessionBgEntry } from './bgTasks.ts';
import FilePanel from './FilePanel.tsx';
import BrowserPanel from './BrowserPanel.tsx';
import NewTabPage from './NewTabPage.tsx';
import SideTabs from './SideTabs.tsx';
import type { SideView } from './SideTabs.tsx';
import { browserCall, browserCalls, browserState, onBrowserState, useBrowser } from './browser.ts';
import type { BrowserPick } from './browser.ts';
import { quote, quotePassage } from './attachments.ts';
import {
  filePlaces,
  nativeLabels,
  nativePath,
  serverFolders,
  sessionFolder,
  sftpPath,
} from './files.ts';
import type { MessageInputHandle } from './MessageInput.tsx';
import type { FilePlace } from './files.ts';
import type { FilePassage } from './fileViewer.ts';
import type { ConnectionForm } from './LoginPage.tsx';
import type { SignInReport } from './Launcher.tsx';
import { exportSession } from './exportSession.ts';
import ExportDialog from './ExportDialog.tsx';
import { endedByLeaving, useShared } from './shared.ts';
import type { Account } from './shared.ts';
import { IdentityMark } from './identity.tsx';
import { useNotifications } from './notifications.ts';
import SyncDialog from './SyncDialog.tsx';
import { ProjectMemoryDialog, SessionMemoryDialog, memoryMembers } from './MemoryDialog.tsx';
import { readTold, saveTold, sharedByRemote, toldKey } from './shared-memory.ts';
import { sidesOf } from './instructionsSync.ts';
import { isInside, isNewer, pathKey, projectName } from './paths.ts';
import { getPrefs, setPrefs, setQuietDevice, toggled, usePrefs } from './prefs.ts';
import { openPanel, setLayout, useLayout } from './layout.ts';
import { UPDATE_TICK_MS, lookDue } from './update-check.ts';
import { actions, comboOf, keyFor, show as comboText } from './shortcuts.ts';
import type { Action } from './shortcuts.ts';
import { nextMode } from './modes.ts';
import Rail from './Rail.tsx';
import { setHelpOpener } from './help-nav.ts';
import { suggestions } from './help-content.ts';
import type { Target } from './help-content.ts';
import type { Page } from './Rail.tsx';
import {
  AddProjectDialog,
  DeleteSessionDialog,
  RenameProjectDialog,
  RenameSessionDialog,
} from './SessionDialogs.tsx';
import { RenameDeviceDialog } from './DeviceNames.tsx';
import SettingsPage, { sectionName } from './SettingsPage.tsx';
import type { Section } from './SettingsPage.tsx';
import Sidebar from './Sidebar.tsx';
import TitleBar from './TitleBar.tsx';
import type { BarMenu } from './TitleBar.tsx';
import IdleReminder from './IdleReminder.tsx';
import { CcdtDialog } from './CcdtDialog.tsx';
import { SetupTokenDialog } from './SetupTokenDialog.tsx';
import { ForwardRequestDialog } from './ForwardSettings.tsx';
import { IconButton, Menu, Modal } from './ui.tsx';
import type { MenuItem, MenuPosition } from './ui.tsx';
import { hostTargets } from './links.ts';
import type { FilesWhere } from './links.ts';

// The notes of every version so far are read only when asked for, and stay out of what the window starts with.
const ReleaseNotes = lazy(() => import('./ReleaseNotes.tsx'));
const HelpCenter = lazy(() => import('./HelpCenter.tsx'));

// The newest event of a kind is the session's current native state.
function latest<T extends EventPayload['type']>(events: SessionEvent[], type: T) {
  return (events.findLast((event) => event.payload.type === type)?.payload ?? null) as Extract<
    EventPayload,
    { type: T }
  > | null;
}
// Which menu is open. Its items are built while rendering, so they follow the state as it changes.
type OpenMenu = MenuPosition &
  (
    | { kind: 'session'; sessionId: string }
    | { kind: 'project'; deviceId: string; path: string }
    | { kind: 'device'; deviceId: string; name: string; hostname?: string }
    | { kind: 'move'; sessionId: string }
    | { kind: 'bgSession'; entries: readonly SessionBgEntry[] }
    | { kind: 'settings' }
    | { kind: 'identity'; accounts: Account[] }
    | { kind: 'update' }
    | { kind: 'bar'; label: string }
  );
const narrow = () => matchMedia('(max-width: 700px)').matches;
// How long a computer is given to say whether a path a reply named is there, before it counts as not.
const LOOK_MS = 4000;

// Owns the connection, the selection and every request; the components below render and report user intent.
// On the desktop the window is a connection's: it signs in with what its sign-in window handed over, tells that
// window how it goes until it has connected, and gives way to a sign-in window when the connection ends for good
// (see Launcher.tsx). Run in a browser from the source tree, the page that signs in passes the same as `signIn`,
// `report` and `leave` (see main.tsx). `browser`: the service's own page, signed in already.
// A folder of a computer, the service's directory for it, and what to call it (see instructionsSync.ts).
type SyncPlace = { device: Device; path: string; root: string; name: string };

// The service is tried again a second after a connection ended; what that mends is not worth a word.
const LOST_MS = 2000;

export function App({
  browser,
  signIn,
  report,
  leave,
}: {
  browser?: { selfSigned: boolean; expired: () => void; logout: () => Promise<void> };
  signIn?: ConnectionForm;
  report?: (report: SignInReport) => void;
  leave?: (error: string | null) => void;
} = {}) {
  const t = useT();
  const host = hostCapabilities(!!browser);
  const [client] = useState(() => new ProxyClient());
  useEffect(() => {
    if (!browser) return;
    client.connectBrowser(
      browserSocket(),
      browser.expired,
      async () => (await browserSession()).authenticated,
    );
    return () => client.disconnect();
  }, [client, browser?.expired]);
  const inBrowser = !!browser;
  useEffect(
    () => (inBrowser ? watchActivity(() => client.markActive()) : undefined),
    [client, inBrowser],
  );
  const [clock] = useState(() => ({ now: client.serviceNow, activityAt: client.activityAt }));
  // The version whose notes are shown, over whichever page is up.
  const [notes, setNotes] = useState<string | null>(null);
  // The session whose export is being chosen.
  const [exporting, setExporting] = useState<Session | null>(null);
  const notesDialog = notes && (
    <Suspense fallback={null}>
      <ReleaseNotes version={notes} onClose={() => setNotes(null)} />
    </Suspense>
  );
  const state = useSyncExternalStore(client.subscribe, client.getSnapshot);
  const [form, setForm] = useState<ConnectionForm>(() => ({
    url: localStorage.getItem('proxy-url') ?? 'ws://127.0.0.1:8787/ws',
    token: '',
    fingerprint: '',
    mode: window.desktop ? 'remote' : 'local',
    remember: false,
    autoLogin: false,
  }));
  const changeForm = useCallback(
    (values: Partial<ConnectionForm>) => setForm((current) => ({ ...current, ...values })),
    [],
  );
  const [error, setError] = useState<string | RequestInterruptedError | null>(null);
  // One request at a time from this window; `refreshing` is the slower native status read.
  const [busy, setBusy] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const statusPending = useRef(false);
  const [quotaError, setQuotaError] = useState<string | null>(null);
  // The folder whose instructions and skills are being synced with the service.
  const [syncing, setSyncing] = useState<SyncPlace | null>(null);
  const quotaPrimed = useRef<string | null>(null);
  const [findRequest, setFindRequest] = useState(0);
  const refreshed = useRef(new Set<string>());
  // The folders that hold plain sessions; new ones are made in the first.
  const [workspaceRoots, setWorkspaceRoots] = useState<string[]>([]);
  const drafts = useDrafts();
  const setDraft = drafts.set;
  const [scenario, setScenario] = useState<Scenario>('chat');
  const [slashOpen, setSlashOpen] = useState(false);
  // The side column is shown beside the page on a wide window and laid over it on a narrow one.
  const [sideOpen, setSideOpen] = useState(() => !narrow());
  const [place, setPlace] = useState<Place>({
    page: 'chat',
    section: browser ? 'general' : 'account',
    sessionId: null,
  });
  const pendingPlace = useRef(place);
  const webNavigation = useWebNavigation(inBrowser, place, (next, drawer, direction) => {
    if (
      direction &&
      client.state.status === 'connected' &&
      next.sessionId &&
      !client.state.sessions.some((session) => session.id === next.sessionId)
    ) {
      webNavigation.step(webNavigation.canStep(direction) ? direction : -direction);
      return;
    }
    changePlace(next);
    if (narrow()) setSideOpen(drawer);
  });
  function changePlace(next: Place) {
    pendingPlace.current = next;
    const apply = () => {
      if (pendingPlace.current === next) setPlace(next);
    };
    if (
      narrow() &&
      document.startViewTransition &&
      (place.page === 'settings' || next.page === 'settings') &&
      (place.page !== next.page ||
        place.section !== next.section ||
        place.settingsIndex !== next.settingsIndex)
    ) {
      document.documentElement.style.setProperty(
        '--settings-shift',
        next.page !== 'settings' ||
          (place.page === 'settings' && next.settingsIndex && !place.settingsIndex)
          ? '-24px'
          : '24px',
      );
      document.startViewTransition(() => flushSync(apply));
    } else apply();
  }
  const changeSide = (open: boolean) => {
    if (inBrowser && narrow()) webNavigation.drawer(open);
    else setSideOpen(open);
  };
  const closeSide = () => {
    if (narrow()) changeSide(false);
  };
  // Crossing between the layouts also removes a narrow drawer's temporary history entry.
  useEffect(() => {
    const query = matchMedia('(max-width: 700px)');
    const follow = () => {
      if (inBrowser) webNavigation.drawer(false);
      setSideOpen(!query.matches);
    };
    query.addEventListener('change', follow);
    return () => query.removeEventListener('change', follow);
  }, [inBrowser]);
  useEffect(() => {
    if (!inBrowser || state.status !== 'connected') return;
    const id = place.sessionId;
    const target = client.state.sessions.find((session) => session.id === id);
    if (id && target) {
      setArchiveView(!!target.archivedAt);
      if (client.state.selectedId !== id) client.select(id);
    } else if (client.state.selectedId) client.update({ selectedId: null });
  }, [client, inBrowser, place.sessionId, state.status]);
  const drawerSwipe = useDrawerSwipe(narrow() && place.page !== 'settings', sideOpen, changeSide);
  // Places visited, for the title bar's way back and forward.
  const trail = useRef<{ places: Place[]; at: number }>({ places: [place], at: 0 });
  const [, setTrailAt] = useState(0);
  const accountOpen = place.page === 'settings' && place.section === 'account';
  const prefs = usePrefs();
  const layout = useLayout();
  const [version, setVersion] = useState('');
  useEffect(() => {
    void window.desktop?.version().then(setVersion);
  }, []);
  // Opening a session in ccdt found it not installed (`{}`), or of another release (`installed`).
  const [ccdtNeeded, setCcdtNeeded] = useState<{ installed?: string } | null>(null);
  const [menu, setMenu] = useState<OpenMenu | null>(null);
  // For each session, the sessions of other connections that the note about them was closed on.
  const [besideClosed, setBesideClosed] = useState<Record<string, string[]>>({});
  const closeMenu = useCallback(() => setMenu(null), []);
  const [createOpen, setCreateOpen] = useState(false);
  const [deleteSession, setDeleteSession] = useState<Session | null>(null);
  const [renameSession, setRenameSession] = useState<Session | null>(null);
  const [renameProject, setRenameProject] = useState<Project | null>(null);
  const [renameDevice, setRenameDevice] = useState<{
    id: string;
    name: string;
    hostname?: string;
  } | null>(null);
  const [repointProject, setRepointProject] = useState<string | null>(null);
  // The project whose memory is shown, and the session whose memory is chosen (MemoryDialog.tsx).
  const [memoryProject, setMemoryProject] = useState<{ deviceId: string; path: string } | null>(
    null,
  );
  const [memorySession, setMemorySession] = useState<string | null>(null);

  const nativeMode = state.adapter === 'claude-code';
  const connected = state.status === 'connected';
  const selfSigned = !!browser && (state.browser?.selfSigned ?? browser.selfSigned);
  const othersBusy = useShared('busy');
  const connectionList = useShared('connections');
  // The service's identity goes with the connection, for the other windows' lists and this window's title.
  useEffect(() => {
    if (state.status === 'connected')
      void window.desktop?.setIdentity?.(state.identity).catch(() => {});
  }, [state.identity, state.status]);
  const selected = state.sessions.find((session) => session.id === state.selectedId);
  const isArchived = !!selected?.archivedAt;
  const [archiveView, setArchiveView] = useState(false);
  const beforeArchive = useRef<string | null>(null);
  const agents = useAgents(client, selected, (id) => show(id));
  // What is listed and managed here is what is on this computer. Sessions on the user's other computers are
  // shown apart: they can be read, worked on from here while their computer is connected, and taken over or
  // forked into a directory here.
  // Sessions from before computers were told apart name none, and would be listed on every one of the user's
  // computers. Their folders are looked for here; a session whose folder is not here goes with the other
  // computers' sessions, from where it can be taken over like any of them.
  const [absent, setAbsent] = useState<ReadonlySet<string>>(new Set());
  const unplaced = JSON.stringify(
    [
      ...new Set(
        state.sessions.filter((session) => !session.device).map((session) => session.projectPath),
      ),
    ].sort(),
  );
  useEffect(() => {
    const folders: string[] = JSON.parse(unplaced);
    if (!window.desktop || !folders.length) return;
    let current = true;
    void window.desktop.foldersExist(folders).then((found) => {
      if (current) setAbsent(new Set(folders.filter((_, index) => !found[index]).map(pathKey)));
    });
    return () => {
      current = false;
    };
  }, [unplaced]);
  const onThis = (session: Session) => !browser && isHere(session, state.device, absent);
  const sessions = state.sessions.filter((session) => onThis(session));
  const elsewhere = state.sessions.filter((session) => !onThis(session));
  // The user's other computers that are online, by name, for the help's examples.
  const onlineOthers = state.devices
    .filter((device) => device.ready && !device.server && device.id !== state.device?.id)
    .map((device) => device.name);
  // This computer's projects, as the service keeps them for all the user's computers.
  const projects = state.projects.filter((project) => project.device.id === state.device?.id);
  // The project a session is in, of whichever computer; one from before computers were told apart that is
  // listed here is this one's. A session in none is a plain session.
  const projectIn = (session: Session) =>
    projectOf(
      state.projects,
      session.device?.id ?? (onThis(session) ? state.device?.id : undefined),
      session.projectPath,
    );
  const away = !!selected && !onThis(selected);
  // Another computer's session is worked on from here while that computer is connected and its commands
  // reach it: what is sent here runs there, as if sent there.
  const reachable = (session: Session) =>
    state.devices.some((device) => device.id === session.device?.id && device.ready);
  const remote = away && reachable(selected);
  // Whether the user closed the bar for the computer the session is on; the session menu still moves or forks it here.
  const awayBarClosed = !!selected?.device && prefs.awayBarClosed.includes(selected.device.id);
  const setAwayBar = (deviceId: string, shown: boolean) =>
    setPrefs((value) => ({
      ...value,
      awayBarClosed: shown
        ? value.awayBarClosed.filter((id) => id !== deviceId)
        : [...new Set([...value.awayBarClosed, deviceId])],
    }));
  // The right side panel: files + background tasks on the desktop, or background tasks alone in browser/mobile.
  const hasFiles = !browser && !!window.desktop?.files;
  const filesAvailable = hasFiles && place.page === 'chat';
  const sidePanelAvailable = place.page === 'chat';
  const [webBgOpen, setWebBgOpen] = useState(false);
  // What the side panel shows (SideTabs.tsx): one of the files, the browser, the background services and a new
  // tab's page; the files stay beneath the others as they were left.
  const [sideView, setSideView] = useState<SideView>('files');
  const [bgRequest, setBgRequest] = useState<(BgServiceTarget & { at: number }) | null>(null);
  // The built-in browser takes the panel's place while it is looked at (BrowserPanel.tsx, which reads the
  // browser's state itself). Of that state the window around it reads only what it uses: the whole is pushed many
  // times a second while Claude works or a file comes down, and is not a reason to draw the conversation again.
  const web = useBrowser((state) => !!state);

  const [webOpening, setWebOpening] = useState<'sites' | null>(null);
  const webOpened = useCallback(() => setWebOpening(null), []);
  // The browser gone, its view gives way to the files.
  const shownView: SideView = sideView === 'web' && !web ? 'files' : sideView;
  const webShown = hasFiles && shownView === 'web';
  const sidePanelOpen = sidePanelAvailable && (hasFiles ? layout.filePanel.open : webBgOpen);
  const [filesPage, setFilesPage] = useState(false);
  const [filesWidth, setFilesWidth] = useState<number | null>(null);
  const [windowWidth, setWindowWidth] = useState(() => innerWidth);
  useEffect(() => {
    const resized = () => setWindowWidth(innerWidth);
    addEventListener('resize', resized);
    return () => removeEventListener('resize', resized);
  }, []);
  // The conversation keeps room enough beside it; on a narrow window the panel lies over it instead.
  const filesOver = windowWidth <= 1000;
  const filesMax = Math.max(
    280,
    windowWidth - 52 - (sideOpen && !filesOver ? 284 : 0) - (filesOver ? 0 : 380),
  );
  const filesShownWidth = Math.min(filesWidth ?? layout.filePanel.width, filesMax);
  const toggleFiles = () => {
    setFilesPage(false);
    if (hasFiles) {
      // Opened while Claude is at work in the browser, the panel shows that.
      if (!layout.filePanel.open && browserState()?.agent.busy) setSideView('web');
      setLayout((current) => ({
        ...current,
        filePanel: { ...current.filePanel, open: !current.filePanel.open },
      }));
    } else {
      setWebBgOpen((open) => !open);
    }
  };
  const openBgService = useCallback(
    (target?: { deviceId?: string; name: string }) => {
      setFilesPage(false);
      if (hasFiles) {
        setSideView('bg');
        openPanel();
      } else {
        setWebBgOpen(true);
      }
      if (target) {
        setBgRequest({
          deviceId: target.deviceId ?? client.state.device?.id ?? '',
          name: target.name,
          at: Date.now(),
        });
      }
    },
    [client, hasFiles],
  );
  const runningBgCount = useMemo(() => countRunningBgServices(state.devices), [state.devices]);
  // The browser brought into view in the side panel, without the keyboard leaving where it is.
  const showWeb = useCallback(() => {
    setSideView('web');
    openPanel();
  }, []);
  // What Claude asks of the user in the browser (to be let into a site, to take a step) is put before them.
  const webAsks = useBrowser((state) =>
    state
      ? `${state.agent.prompts.map((prompt) => prompt.id).join(',')}/${state.agent.handoff?.id ?? ''}`
      : '/',
  );
  useEffect(() => {
    if (webAsks === '/' || !hasFiles) return;
    showWeb();
  }, [webAsks, hasFiles, showWeb]);
  const selectedRunningBg = useMemo(
    () => sessionRunningBgServices(state.devices, selected?.id),
    [state.devices, selected?.id],
  );
  const serverDevice = state.devices.find((device) => device.server)?.id;
  // Prefetches the Markdown/KaTeX renderer during browser idle time so opening a reply or README never flashes raw text.
  useEffect(() => {
    if ('requestIdleCallback' in window) {
      const handle = window.requestIdleCallback(() => {
        void import('./RichText.tsx');
      });
      return () => window.cancelIdleCallback(handle);
    }
    const timer = setTimeout(() => {
      void import('./RichText.tsx');
    }, 120);
    return () => clearTimeout(timer);
  }, []);
  const filesPlaces = useMemo(
    () => filePlaces(t, state.device, state.devices, state.files),
    [t, state.device, state.devices, state.files],
  );
  const selectedForFiles = selected;
  const filesStart = useCallback(
    (where: FilePlace) =>
      sessionFolder(
        selectedForFiles ?? undefined,
        where,
        state.device,
        !!selectedForFiles && onThis(selectedForFiles),
        state.files,
        serverDevice,
      ),
    // A session's folders change with its project or computer, which the session record carries.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [selectedForFiles, state.device, state.files, serverDevice],
  );
  // A path shown in the file panel from a link in the conversation: a path on this computer, or one on the
  // computer the session is on, which the panel reaches as that computer's (or the service's) files.
  const [filesRequest, setFilesRequest] = useState<{
    place: string;
    path: string;
    line?: number;
    endLine?: number;
    at: number;
  } | null>(null);
  // When the help last asked for a path to be typed in the file panel's bar.
  const [filesTypeAt, setFilesTypeAt] = useState(0);
  // Which computer a host a reply writes before a path is, for the selected session.
  const hosts = useMemo(
    () => hostTargets(state.devices, state.device?.id, selected?.device?.id),
    [state.devices, state.device?.id, selected?.device?.id],
  );
  // The computers a path was found on, offered where it was clicked.
  const [foundOn, setFoundOn] = useState<(MenuPosition & { items: MenuItem[] }) | null>(null);
  // A place's path as its files are reached: another computer's over SFTP, where Windows writes /D:/x.
  const pathIn = (placeId: string, path: string) =>
    placeId === 'local' || placeId === 'server'
      ? path
      : sftpPath(path, platformOf(state.devices.find((device) => device.id === placeId)));
  const showInFiles = (placeId: string, path: string, line?: number, endLine?: number) => {
    setFoundOn(null);
    setFilesPage(false);
    setSideView('files');
    openPanel();
    setFilesRequest({
      place: placeId,
      path: pathIn(placeId, path),
      line,
      endLine,
      at: Date.now(),
    });
  };
  // `where`: this computer, the computer the session is on, the service (for a path of its own in a session whose
  // project is on Windows, or one after its host), or another computer a host names. A path not there may be on
  // another computer whose host the reply left out: it is looked for on those of its kind, Windows or not, and
  // opens where it is, or where the user chooses when it is on more than one.
  const openInFiles = async (
    path: string,
    where: FilesWhere,
    line?: number,
    endLine?: number,
    at?: { x: number; y: number },
  ) => {
    const device = selected?.device;
    const placeId =
      typeof where === 'object'
        ? where.device
        : where === 'here'
          ? 'local'
          : where === 'server' || device?.id === serverDevice
            ? 'server'
            : device?.id;
    if (!placeId || !filesPlaces.some((entry) => entry.id === placeId)) {
      setError(t('session:files.offline'));
      return;
    }
    const files = window.desktop!.files;
    const there = (id: string) =>
      Promise.race([
        files.stat(id, pathIn(id, path)).then(
          () => true,
          () => false,
        ),
        new Promise<boolean>((resolve) => setTimeout(resolve, LOOK_MS, false)),
      ]);
    if (await there(placeId)) return showInFiles(placeId, path, line, endLine);
    const windows = isWindowsPath(path);
    const kindOf = (place: FilePlace) =>
      place.kind === 'server'
        ? 'linux'
        : platformOf(
            place.kind === 'local'
              ? state.device
              : state.devices.find((entry) => entry.id === place.id),
          );
    const others = filesPlaces.filter(
      (place) => place.id !== placeId && (kindOf(place) === 'win32') === windows,
    );
    const found = (
      await Promise.all(others.map(async (place) => ((await there(place.id)) ? place : null)))
    ).filter((place) => !!place);
    if (found.length === 1) return showInFiles(found[0]!.id, path, line, endLine);
    if (found.length > 1 && at)
      return setFoundOn({
        ...at,
        items: found.map((place) => ({
          label: place.label,
          run: () => showInFiles(place.id, path, line, endLine),
        })),
      });
    // Found nowhere else: the panel says what is missing where the reply put it.
    showInFiles(placeId, path, line, endLine);
  };
  function resizeFiles(event: ReactPointerEvent<HTMLDivElement>) {
    const startX = event.clientX;
    const startWidth = filesShownWidth;
    const handle = event.currentTarget;
    handle.setPointerCapture(event.pointerId);
    let width = startWidth;
    const move = (moved: PointerEvent) => {
      width = Math.round(Math.max(280, Math.min(filesMax, startWidth + startX - moved.clientX)));
      setFilesWidth(width);
    };
    const done = () => {
      handle.removeEventListener('pointermove', move);
      handle.removeEventListener('pointerup', done);
      handle.removeEventListener('pointercancel', done);
      setFilesWidth(null);
      setLayout((current) => ({ ...current, filePanel: { ...current.filePanel, width } }));
    };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', done);
    handle.addEventListener('pointercancel', done);
  }
  // Two connections may have Claude working in one folder at once, each unaware of the other. A window tells
  // the others what it has running, and says so when another's session works where the shown one does. A
  // session this window lists too is the same service's and no other. Closed, the note stays closed for the
  // shown session until a session it did not name works there too.
  // The program itself is told what quitting it would end, so that it can ask first.
  const running = JSON.stringify([
    connected
      ? sessions
          .filter((session) => session.activeRun)
          .map((session) => ({ id: session.id, folder: session.projectPath }))
      : [],
    endedByLeaving(connected ? sessions : []),
  ]);
  useEffect(() => {
    const [runs, ending] = JSON.parse(running);
    void window.desktop?.setBusy(runs, ending);
  }, [running]);
  const overlaps = (one: string, other: string) =>
    pathKey(one) === pathKey(other) || isInside(one, [other]) || isInside(other, [one]);
  const besideRuns =
    selected && !away
      ? othersBusy.flatMap((entry) =>
          entry.runs
            .filter(
              (run) =>
                !state.sessions.some((session) => session.id === run.id) &&
                overlaps(run.folder, selected.projectPath),
            )
            .map((run) => ({ id: run.id, name: entry.name })),
        )
      : [];
  const besideNew = besideRuns.filter(
    (run) => !(selected && besideClosed[selected.id]?.includes(run.id)),
  );
  const beside = besideNew.length ? [...new Set(besideRuns.map((run) => `“${run.name}”`))] : [];
  const recorded = selected ? state.events[selected.id] : undefined;
  const unfinished = selected ? state.live[selected.id] : undefined;
  const events = useMemo(
    () => (selected ? client.shown(selected.id) : []),
    // What is shown changes with these two.
    [selected?.id, recorded, unfinished],
  );
  const history = selected ? state.history[selected.id] : undefined;
  // Messages sent while Claude works that it has not taken yet: shown below the conversation until it does, and
  // taken back into the input box to be changed, as Claude Code does with the ones it queued.
  const pending = useMemo(
    () =>
      pendingMessages(
        events,
        selected?.activeRun?.surface === 'terminal' ? undefined : selected?.activeRun?.id,
      ),
    [events, selected?.activeRun?.id, selected?.activeRun?.surface],
  );
  const takeBack = () => {
    if (!selected || !pending.length) return;
    const sessionId = selected.id;
    void act(async () => {
      const back: string[] = [];
      try {
        for (const message of pending) {
          await client.request({ type: 'message.withdraw', sessionId, messageId: message.id });
          back.push(message.text);
        }
      } finally {
        if (back.length)
          setDraft(sessionId, (current) => [...back, current].filter(Boolean).join('\n'));
      }
    });
  };
  // Claude of the session in view setting to work in the built-in browser brings it into view, once a turn: put
  // away during the turn, it stays away. A call of the session's turn that has not ended, at a moment this
  // window's browser is at work, is taken for a call of this computer's browser. Calls already there when the
  // session came into view (or its history arrived) are not a start; another session's events are not here at
  // all, and the dot on the panel's button says it is at work.
  const webCalls = useMemo(() => browserCalls(events), [events]);
  const historyHere = !!selected && !history?.loading;
  const webSeen = useRef({
    session: '',
    here: false,
    calls: new Set<string>(),
    turns: new Set<string>(),
  });
  // Whether the browser is at work is read as it is now, and its changes are told below: through a value drawn,
  // the whole window would be drawn again as each call of Claude's starts and ends.
  const webStart = useEffectEvent(() => {
    const seen = webSeen.current;
    const session = selected?.id ?? '';
    if (seen.session !== session || !historyHere || !seen.here) {
      seen.session = session;
      seen.here = historyHere;
      seen.calls = new Set(webCalls.map((call) => call.tool));
      for (const call of webCalls) if (call.running) seen.turns.add(call.run);
      return;
    }
    const started = webCalls.find(
      (call) => call.running && call.run === selected?.activeRun?.id && !seen.calls.has(call.tool),
    );
    if (!started || !browserState()?.agent.busy || !hasFiles) return;
    seen.calls.add(started.tool);
    if (seen.turns.has(started.run)) return;
    seen.turns.add(started.run);
    showWeb();
  });
  useEffect(
    () => webStart(),
    [selected?.id, selected?.activeRun?.id, historyHere, webCalls, hasFiles, showWeb],
  );
  useEffect(() => {
    let busy = !!browserState()?.agent.busy;
    return onBrowserState(() => {
      if (busy === !!browserState()?.agent.busy) return;
      busy = !busy;
      webStart();
    });
  }, []);
  const nativeSession = latest(events, 'native.session');
  // Each turn's report is a reason to ask for the session's figures again.
  const turnReports = useMemo(
    () => events.filter((event) => event.payload.type === 'turn.stats').length,
    [events],
  );
  const capabilities = latest(events, 'native.capabilities') ?? state.capabilities;
  const tasks = useMemo(() => tasksOf(events.map((event) => event.payload)), [events]);
  const metrics = latest(events, 'native.metrics');
  const canCompact = !!latest(events, 'native.context')?.persisted;
  // A chat run holds the CLI's state while it goes; a terminal holds only its own session.
  const anyChat = state.sessions.some(
    (session) => session.activeRun && session.activeRun.surface !== 'terminal',
  );
  const controlsDisabled =
    isArchived || !connected || busy || refreshing || !!selected?.activeRun || !!history?.loading;
  // A run is that of the computer its session is on, whichever window of whichever computer started it; any
  // of them answers and stops it while that computer can be reached.
  const ownsRun = !!selected?.activeRun && (!away || remote);
  // A native run accepts follow-up messages from wherever it can be worked on. A terminal of ccdt holding the session
  // takes them as typed at it, except while it waits on a choice there, which they would answer.
  const terminalRun = selected?.activeRun?.surface === 'terminal' ? selected.activeRun : undefined;
  // Why nothing can be sent now; what is written in the box waits for it.
  const sendingOff = !connected
    ? t('connection:reconnect.lost')
    : terminalRun?.activity === 'waiting'
      ? t('session:terminal.waiting')
      : busy ||
          refreshing ||
          !!history?.loading ||
          (!terminalRun && !!selected?.activeRun && !ownsRun)
        ? t('session:composer.wait')
        : null;
  const inputDisabled = isArchived || !!sendingOff;
  // A terminal at rest is compacted as it would be by typing /compact there; another session, when no run holds it.
  const compactable = terminalRun
    ? connected && !busy && terminalRun.activity === 'idle'
    : canCompact && !controlsDisabled;
  // What is selected in the window joins the message being written: lines of a file as the file and their numbers,
  // where the caret is; a passage of the conversation or of a document quoted, with the caret after it.
  const messageBox = useRef<MessageInputHandle>(null);
  // A session made or opened is one to write in; not on touch, where a keyboard would come up over it.
  useEffect(() => {
    if (!matchMedia('(pointer: coarse)').matches) messageBox.current?.focus();
  }, [selected?.id]);
  const showMessageBox = () => {
    if (!sidePanelOpen) return;
    // The panel covers the conversation as a page, and on a narrow window.
    if (filesPage) flushSync(() => setFilesPage(false));
    else if (filesOver) flushSync(toggleFiles);
  };
  const askPassage = (text: string, source?: string) => {
    messageBox.current?.focus();
    setDraft(selected!.id, (before) => quotePassage(before, text, source));
  };
  const askFile = (placeId: string, path: string, passage: FilePassage) => {
    const at =
      placeId === 'local' ? state.device?.id : placeId === 'server' ? serverDevice : placeId;
    const device = state.devices.find((entry) => entry.id === at);
    const where =
      at === selected?.device?.id || (placeId === 'local' && !selected?.device)
        ? ''
        : placeId === 'server'
          ? t('session:composer.fileOnServer')
          : t('session:composer.fileOn', { name: device?.name ?? state.device?.name ?? '' });
    showMessageBox();
    const file = placeId === 'local' ? path : nativePath(path, platformOf(device));
    if ('text' in passage) return askPassage(passage.text, quote(file) + where);
    const { from, to } = passage;
    messageBox.current?.insert(
      [file],
      where + t(from === to ? 'session:composer.line' : 'session:composer.lines', { from, to }),
    );
  };
  const canAsk = !!selected && !isArchived && (!away || remote);
  // An element of a web page the user pointed at in the built-in browser: it joins the message being written,
  // named so that Claude finds it again, with a picture of it when one could be taken.
  const pickForClaude = async (pick: BrowserPick) => {
    if (!selected) return;
    if (selected.archivedAt) return setError(t('session:archive.locked'));
    let picture = '';
    if (pick.picture && browserState()?.settings.pickPicture !== false)
      try {
        const bytes = Uint8Array.from(atob(pick.picture.split(',')[1] ?? ''), (letter) =>
          letter.charCodeAt(0),
        );
        const here = state.devices.find((device) => device.id === state.device?.id) ?? state.device;
        const away = here && selected.device && selected.device.id !== here.id;
        const file = await window.desktop!.saveImage('image/png', bytes);
        picture = `${quote(file)}${away ? t('session:composer.fileOn', { name: here.name }) : ''}\n`;
      } catch {
        // The words alone go.
      }
    const reference = t('browser:pick.reference', {
      tag: pick.role || pick.tag,
      label: pick.label,
      url: pick.url,
      selector: pick.selector,
    });
    setDraft(
      selected.id,
      (before) => `${before.trimEnd()}${before.trim() ? '\n\n' : ''}${reference}${picture}`,
    );
  };
  // The last turn of the session did not reach its end: it can be taken up again from the message box.
  const lastStatus = selected
    ? state.events[selected.id]?.findLast((event) => event.payload.type === 'run.status')?.payload
    : undefined;
  const queue = selected && state.queues[selected.id];
  const stopped =
    !!selected &&
    !selected.activeRun &&
    (!away || remote) &&
    lastStatus?.type === 'run.status' &&
    lastStatus.surface !== 'terminal' &&
    (lastStatus.status === 'cancelled' || lastStatus.status === 'failed');
  const signedOut = !!state.account && !accountReady(state.account);
  // An API key is billed by usage: the plan quota does not apply to it.
  const apiKeyUsed = state.account?.use === 'api-key';
  // The account's quota, as the service holds it; no session's figures carry it.
  const quota = signedOut || apiKeyUsed ? null : state.quota;
  const quotaSession =
    (!isArchived ? selected : undefined) ?? state.sessions.find((s) => !s.archivedAt);
  const actionError = error instanceof RequestInterruptedError ? error.describe(connected) : error;
  // Why a connection is not back yet stands with the notice that it is gone.
  const currentError = actionError ?? (state.status === 'reconnecting' ? null : state.error);
  // A drop is told once the first attempt to come back, after a second, did not mend it.
  const [lost, setLost] = useState(false);
  useEffect(() => {
    if (state.status !== 'reconnecting') return setLost(false);
    const timer = setTimeout(() => setLost(true), LOST_MS);
    return () => clearTimeout(timer);
  }, [state.status]);
  const lostNotice = lost && (
    <div className="lost-notice" role="status" title={state.error?.split('\n')[0]}>
      <Unplug />
      <span>
        {t(selected?.activeRun ? 'connection:reconnect.lostRun' : 'connection:reconnect.lost')}
      </span>
    </div>
  );
  const [upgradeError, setUpgradeError] = useState<string | null>(null);
  const upgrading = useClientUpgrade(setUpgradeError);
  // A service of a newer version: what that version changed can be read here, whether or not this system's
  // client upgrades itself.
  const ahead =
    state.mismatch && version && state.service && isNewer(state.service, version)
      ? state.service
      : null;

  // A check or an upgrade of the service that failed says why to whoever asked for it. The checks a window makes by
  // itself while it is in use fail quietly, to be made again within the hour.
  const live = state.update;
  const asked = useRef(false);
  useEffect(() => {
    if (live?.state === 'failed' && live.detail && asked.current) setError(say(live.detail));
    if (live && !['checking', 'installing'].includes(live.state)) asked.current = false;
  }, [live]);
  // While the service looks again, the release it found last stays offered.
  const [settled, setSettled] = useState(live);
  useEffect(() => {
    if (live?.state !== 'checking') setSettled(live);
  }, [live]);
  const update =
    live?.state === 'checking' && settled && ['available', 'manual'].includes(settled.state)
      ? settled
      : live;
  // While this window is shown, the service looks for a new release at least hourly (see update-check.ts).
  useEffect(() => {
    if (!host.serviceManagement || !nativeMode || !connected) return;
    const look = () => {
      if (!document.hidden && lookDue(client.state.update, Date.now()))
        void client.request({ type: 'service.update.check' }).catch(() => {});
    };
    look();
    const timer = setInterval(look, UPDATE_TICK_MS);
    document.addEventListener('visibilitychange', look);
    return () => {
      clearInterval(timer);
      document.removeEventListener('visibilitychange', look);
    };
  }, [client, nativeMode, connected]);
  // Upgrading the service restarts it. Sessions at work are cut off, so the upgrade asks to be forced past them; an
  // open terminal at rest and background tasks a finished turn left only end. A service before FORCED_UPGRADE_SINCE
  // refuses while anything runs, terminals at rest included, and cannot be forced.
  const working = state.sessions.filter((item) => runWorking(item.activeRun));
  const resting = state.sessions.filter((item) => item.activeRun && !runWorking(item.activeRun));
  const titles = (sessions: Session[]) => {
    const shown = sessions.slice(0, 3).map((item) => item.title);
    return sessions.length > 3
      ? t('connection:update.titlesMore', { titles: shown, count: sessions.length })
      : t('connection:update.titles', { titles: shown });
  };
  const forcible =
    !!state.service &&
    state.service.localeCompare(FORCED_UPGRADE_SINCE, undefined, { numeric: true }) >= 0;
  const serviceUpdate = !nativeMode
    ? null
    : update?.state === 'available'
      ? {
          label: working.length
            ? t('connection:update.serverWorking', {
                version: update.latest ?? '',
                count: working.length,
              })
            : !forcible && resting.length
              ? t('connection:update.serverResting', { version: update.latest ?? '' })
              : t('connection:update.server', { version: update.latest ?? '' }),
          icon: <Download />,
          disabled: busy || (!forcible && (working.length > 0 || resting.length > 0)),
          run: () => {
            const force = working.length > 0;
            const question = force
              ? t('connection:update.forceQuestion', {
                  titles: titles(working),
                  count: working.length,
                  version: update.latest ?? '',
                })
              : [
                  t('connection:update.question', { version: update.latest ?? '' }),
                  ...(resting.length
                    ? [
                        t('connection:update.restingEnd', {
                          titles: titles(resting),
                          count: resting.length,
                        }),
                      ]
                    : []),
                  t('connection:update.continue'),
                ].join('\n\n');
            if (window.confirm(question))
              void act(async () => {
                asked.current = true;
                await client.request({
                  type: 'service.update.install',
                  version: update.latest!,
                  ...(force ? { force } : {}),
                });
              });
          },
        }
      : update?.state === 'manual'
        ? {
            label: t('connection:update.manual', { version: update.latest ?? '' }),
            icon: <Download />,
            disabled: true,
            run: () => undefined,
          }
        : update?.state === 'installing' || update?.state === 'restarting'
          ? {
              label: t('connection:update.installing', {
                step: update.detail
                  ? wordsText(t, update.detail)
                  : t('connection:update.restarting'),
              }),
              icon: <RefreshCw />,
              disabled: true,
              run: () => undefined,
            }
          : {
              label:
                update?.state === 'checking'
                  ? t('connection:update.checking')
                  : update?.state === 'idle' && update.checkedAt
                    ? t('connection:update.latest', { version: state.service ?? '' })
                    : t('connection:update.check'),
              icon: <RefreshCw />,
              disabled: busy || update?.state === 'checking',
              run: () => {
                void act(async () => {
                  asked.current = true;
                  await client.request({ type: 'service.update.check' });
                });
              },
            };

  // The sign-in handed over connects once the page is up. Until it has connected, the sign-in window hears how
  // it goes; once it has, the window is the connection's.
  const attempted = useRef(false);
  const entered = useRef(false);
  const tell = (next: SignInReport) => void (report ?? window.desktop?.reportSignIn)?.(next);
  const signOut = (why: string | null) => void (leave ?? window.desktop?.signOut)?.(why);
  // Taken after the page is up, once: a page mounted twice in development leaves its first client disconnected.
  useEffect(() => {
    if (browser) return;
    let current = true;
    void (signIn ? Promise.resolve(signIn) : (window.desktop?.loadLogin() ?? null))?.then(
      (saved) => {
        if (!current || !saved) return;
        // The installed client has no simulation mode, whatever an earlier version saved.
        const restored =
          !window.desktop || window.desktop.dev ? saved : { ...saved, mode: 'remote' as const };
        setForm(restored);
        void login(restored);
      },
    );
    return () => {
      current = false;
    };
  }, []);
  useEffect(() => {
    if (browser || entered.current || !attempted.current || state.status === 'reconnecting') return;
    if (state.status === 'connected') entered.current = true;
    tell({
      status:
        state.status === 'connected' || state.status === 'disconnected'
          ? state.status
          : 'connecting',
      error: state.error,
      mismatch: state.mismatch,
      service: state.service,
      release: state.release,
      preparing: state.preparing,
    });
  }, [state.status, state.error, state.mismatch, state.service, state.release, state.preparing]);
  useEffect(() => {
    if (connected) void window.desktop?.saveLogin(form);
  }, [connected, form.remember, form.autoLogin]);
  // A page that goes with its window, as the program quits, has not signed out.
  const unloading = useRef(false);
  useEffect(() => {
    const close = () => {
      unloading.current = true;
      client.disconnect();
    };
    // The system says the network is back: the attempt that was waiting for its turn is made now.
    const retry = () => client.retryNow();
    window.addEventListener('beforeunload', close);
    window.addEventListener('online', retry);
    return () => {
      window.removeEventListener('beforeunload', close);
      window.removeEventListener('online', retry);
      client.disconnect();
    };
  }, [client, changeForm]);
  // A connection that breaks is made again by the client, and the window stays where it is. Over for good, ended
  // here or refused by the service, it gives way to a sign-in window that says why; the service's own page signs in
  // again by itself.
  const signedIn = useRef(false);
  useEffect(() => {
    if (state.status === 'connected' || state.status === 'reconnecting') {
      signedIn.current = true;
      return;
    }
    if (state.status !== 'disconnected' || !signedIn.current) return;
    signedIn.current = false;
    void window.desktop?.disconnectProxy();
    if (!browser) return unloading.current ? undefined : signOut(client.state.error);
    if (client.state.error)
      notifications.push({
        kind: 'connection',
        title: t('nav:notice.disconnected'),
        body: client.state.error.split('\n')[0],
      });
  }, [state.status]);
  useEffect(() => {
    if (!connected) setMenu(null);
  }, [connected]);
  useEffect(() => {
    if (connected) void window.desktop?.workspaceRoots().then(setWorkspaceRoots);
  }, [connected]);
  // Before the service kept the projects, the computer kept one list for all its connections. A connection there
  // was then hands it to its service once (see `projects:legacy` in electron/main.cjs).
  useEffect(() => {
    if (!connected || !window.desktop) return;
    void (async () => {
      const legacy = await window.desktop!.legacyProjects();
      if (!legacy) return;
      for (const path of legacy.projects) {
        const name = legacy.names[pathKey(path)]?.trim().slice(0, 60);
        await client.request({ type: 'project.add', path, ...(name ? { name } : {}) });
      }
      await window.desktop!.legacyProjectsMoved();
    })().catch(() => {});
  }, [connected]);
  // Each session's native state is read once when it is first shown idle.
  useEffect(() => {
    if (
      !nativeMode ||
      !selected ||
      isArchived ||
      !connected ||
      history?.loading ||
      selected.activeRun ||
      anyChat ||
      refreshed.current.has(selected.id)
    )
      return;
    refreshed.current.add(selected.id);
    void refreshStatus(selected.id);
  }, [
    nativeMode,
    selected?.id,
    isArchived,
    connected,
    history?.loading,
    selected?.activeRun,
    anyChat,
  ]);
  useEffect(() => {
    if (nativeMode && connected) void client.request({ type: 'account.status' }).catch(() => {});
  }, [nativeMode, connected, accountOpen]);
  // The browser has no local sessions; before it opens a conversation it shows the quota the service holds, as the
  // desktop account page does. Only the refresh button asks the service to read it anew.
  useEffect(() => {
    if (!connected || signedOut) quotaPrimed.current = null;
    if (
      !inBrowser ||
      !nativeMode ||
      !connected ||
      (selected && !accountOpen) ||
      !quotaSession ||
      state.account?.loggedIn !== true ||
      apiKeyUsed ||
      quota?.rateLimits ||
      refreshing ||
      statusPending.current ||
      quotaPrimed.current === quotaSession.id
    )
      return;
    quotaPrimed.current = quotaSession.id;
    refreshQuota(false);
  }, [
    inBrowser,
    nativeMode,
    connected,
    signedOut,
    selected?.id,
    accountOpen,
    quotaSession?.id,
    state.account?.loggedIn,
    apiKeyUsed,
    !!quota?.rateLimits,
    refreshing,
  ]);
  // Another sign-in may well read what this one could not.
  useEffect(() => setQuotaError(null), [state.account?.authMethod, state.account?.use]);
  // The service's idle compaction setting decides which reminder a session shows.
  useEffect(() => {
    if (nativeMode && connected) void client.request({ type: 'compaction.get' }).catch(() => {});
  }, [nativeMode, connected]);
  // Each connection tells the service anew whether this client wants the quota kept current.
  useEffect(() => {
    if (nativeMode && connected)
      void client.request({ type: 'quota.watch', active: prefs.quotaReads }).catch(() => {});
  }, [nativeMode, connected, prefs.quotaReads]);
  useEffect(() => {
    if (
      !accountOpen ||
      inBrowser ||
      !nativeMode ||
      !connected ||
      state.capabilities ||
      !state.account ||
      signedOut ||
      refreshing ||
      anyChat
    )
      return;
    void refreshStatus();
  }, [accountOpen, inBrowser, nativeMode, connected, state.capabilities, signedOut]);

  async function act(action: () => Promise<void>) {
    setError(null);
    setBusy(true);
    try {
      await action();
    } catch (error) {
      setError(
        error instanceof RequestInterruptedError
          ? error
          : error instanceof Error
            ? error.message
            : t('common:failed'),
      );
    } finally {
      setBusy(false);
    }
  }
  // Remote mode connects through the main process, which opens the tunnel and returns a loopback address.
  async function login(form: ConnectionForm) {
    setError(null);
    attempted.current = true;
    try {
      if (form.mode === 'remote') {
        // The address here only has to be a loopback one; each attempt gets its own from the bridge it opens.
        client.connect(
          'ws://127.0.0.1/ws',
          form.token,
          await thisDevice(),
          true,
          async () =>
            (
              await window.desktop!.connectProxy({
                url: form.url,
                fingerprint: form.fingerprint,
                waits: getPrefs().connection,
              })
            ).url,
        );
      } else {
        client.connect(form.url, form.token, await thisDevice());
      }
      localStorage.setItem('proxy-url', form.url);
    } catch (error) {
      if (form.mode === 'remote') await window.desktop?.disconnectProxy();
      tell({
        status: 'disconnected',
        error: error instanceof Error ? error.message : t('connection:connectFailed'),
        mismatch: false,
        service: null,
        release: null,
        preparing: null,
      });
    }
  }
  function stopRun() {
    if (!selected?.activeRun) return;
    const { id: sessionId, activeRun } = selected;
    void act(async () => {
      await client.request({ type: 'run.cancel', sessionId, runId: activeRun.id });
    });
  }
  // The terminal holding the session is closed, wherever it is open; once it answers, the session is this window's.
  function continueHere() {
    const run = selected?.activeRun;
    if (!selected || run?.surface !== 'terminal') return;
    const sessionId = selected.id;
    void act(async () => {
      await client.request({ type: 'terminal.close', sessionId, terminalId: run.id });
    });
  }
  function disconnect() {
    if (browser) {
      void act(browser.logout);
      return;
    }
    void (async () => {
      if ((await window.desktop?.bg?.confirmLeave?.()) === false) return;
      signedIn.current = false;
      client.disconnect();
      void window.desktop?.disconnectProxy();
      signOut(null);
    })();
  }
  // Moves the window to a place and remembers it; going back or forward revisits without adding to the trail.
  function visit(next: Place, record = true, keepDrawer = false) {
    if (next.page === 'chat' && next.sessionId) {
      const target = client.state.sessions.find((s) => s.id === next.sessionId);
      if (target) setArchiveView(!!target.archivedAt);
    }
    if (inBrowser) {
      webNavigation.visit(next, keepDrawer);
      return;
    }
    if (next.sessionId && next.sessionId !== client.state.selectedId) client.select(next.sessionId);
    changePlace(next);
    if (!keepDrawer) closeSide();
    if (!record) return;
    const { places, at } = trail.current;
    const last = places[at];
    if (
      last.page === next.page &&
      last.section === next.section &&
      last.settingsIndex === next.settingsIndex &&
      last.sessionId === next.sessionId &&
      last.article === next.article
    )
      return;
    trail.current = { places: [...places.slice(0, at + 1), next].slice(-50), at: 0 };
    trail.current.at = trail.current.places.length - 1;
    setTrailAt(trail.current.at);
  }
  function step(by: number) {
    if (by < 0 && agents.active && place.page === 'chat') return agents.close();
    if (inBrowser) {
      webNavigation.step(by);
      return;
    }
    const { places } = trail.current;
    // Sessions deleted since are passed over.
    for (let at = trail.current.at + by; at >= 0 && at < places.length; at += by) {
      const target = places[at];
      if (target.sessionId && !state.sessions.some((item) => item.id === target.sessionId))
        continue;
      trail.current.at = at;
      setTrailAt(at);
      visit(target, false);
      return;
    }
  }
  const stepAvailable = (by: number) => {
    if (by < 0 && agents.active && place.page === 'chat') return true;
    if (inBrowser) return webNavigation.canStep(by);
    const { places } = trail.current;
    for (let at = trail.current.at + by; at >= 0 && at < places.length; at += by)
      if (!places[at].sessionId || state.sessions.some((item) => item.id === places[at].sessionId))
        return true;
    return false;
  };
  function show(sessionId: string) {
    visit({ ...place, page: 'chat', sessionId });
  }
  function changeView(archive: boolean, first?: string) {
    setArchiveView(archive);
    if (archive) {
      beforeArchive.current = !archiveView && selected && !isArchived ? selected.id : null;
      if (first && !isArchived) selectOrClear(first, true);
      return;
    }
    const saved = beforeArchive.current;
    beforeArchive.current = null;
    if (selected && !isArchived) return;
    const previous = client.state.sessions.find((s) => s.id === saved && !s.archivedAt);
    selectOrClear(previous?.id ?? first, true);
  }
  function selectOrClear(first?: string, keepDrawer = false) {
    agents.close();
    if (!first && !selected) return;
    if (!first) client.update({ selectedId: null });
    visit({ ...place, page: 'chat', sessionId: first ?? null }, true, keepDrawer);
  }
  // The help, at an article or its front page; any "?" in the window comes here.
  const showHelp = (article?: string) => visit({ ...place, page: 'help', article });
  useEffect(() => {
    setHelpOpener(showHelp);
    return () => setHelpOpener(null);
  });
  // A page opened in the browser from elsewhere (a link of the conversation, the history in the settings): the
  // side panel turns to it.
  useEffect(() =>
    window.desktop?.browser?.onAsk((what) => {
      if (what !== 'show') return;
      open('chat');
      setSideView('web');
      openPanel();
    }),
  );
  // What an article's button stands for: a setting, or something the window does.
  const runHelp = (target: Target) => {
    if ('article' in target) return showHelp(target.article);
    if ('settings' in target) return open('settings', target.settings);
    if (target.doing === 'schedules') return open('schedules');
    open('chat');
    if (target.doing === 'addProject') void addProject();
    else if (target.doing === 'newSession') void newSession();
    else if (target.doing === 'files' || target.doing === 'filesPath') {
      setSideView('files');
      if (target.doing === 'filesPath') setFilesTypeAt(Date.now());
      if (!layout.filePanel.open) toggleFiles();
    } else if (target.doing === 'bg') {
      openBgService();
    } else if (target.doing === 'browser' || target.doing === 'browserSites') {
      if (!web) return;
      setSideView('web');
      setWebOpening(target.doing === 'browserSites' ? 'sites' : null);
      if (!layout.filePanel.open) toggleFiles();
    } else if (target.doing === 'syncInstructions' && selectedSync) setSyncing(selectedSync);
    else if (target.doing === 'exportSession' && selected) setExporting(selected);
    else if (target.doing === 'projectMemory' && selected && projectIn(selected))
      setMemoryProject({
        deviceId: projectIn(selected)!.device.id,
        path: projectIn(selected)!.path,
      });
    // Asked once the conversation is drawn again: a request it was drawn with counts as already handled.
    else if (target.doing === 'find' && selected)
      requestAnimationFrame(() => setFindRequest((value) => value + 1));
  };
  // They act on the session selected, which must allow them.
  const helpUnable = (target: Target) =>
    !('doing' in target)
      ? undefined
      : target.doing === 'syncInstructions' && !selectedSync
        ? t('help:unable.sync')
        : (target.doing === 'exportSession' || target.doing === 'find') && !selected
          ? t('help:unable.session')
          : target.doing === 'projectMemory' && !(selected && projectIn(selected))
            ? t('help:unable.project')
            : undefined;
  // A new session with words put in its input box, for the user to change and send.
  async function startWith(text: string) {
    const made = await newSession();
    if (made) setDraft(made, text);
  }
  // A new session with a project's memory and the words to tidy it in its input box: in the project when it is on
  // this computer, otherwise a plain session that uses the project's memory.
  async function tidyMemory(entry: Project, text: string) {
    let made: string | undefined;
    if (entry.device.id === state.device?.id)
      await act(async () => {
        made = await createSession(entry.path);
      });
    else {
      made = await newSession();
      if (made)
        await act(async () => {
          await client.request({
            type: 'session.memory',
            sessionId: made!,
            project: { deviceId: entry.device.id, path: entry.path },
          });
        });
    }
    if (made) setDraft(made, text);
  }
  const open = (page: Page, section: Section = place.section) => {
    if (!host.schedules && page === 'schedules') return;
    if (
      (!host.nativeSettings &&
        ['connection', 'context', 'claude', 'instructions'].includes(section)) ||
      (section === 'connection' && !window.desktop)
    )
      section = 'general';
    visit({ page, section, sessionId: client.state.selectedId });
  };
  // The session in ccdt, signed in as this window is; the window says how to install ccdt where it is missing.
  async function openInCcdt(session: Session) {
    await act(async () => {
      const opened = await window.desktop!.openInCcdt({
        url: form.url,
        fingerprint: form.fingerprint,
        token: form.token,
        sessionId: session.id,
        projectPath: onThis(session) ? session.projectPath : undefined,
      });
      if (opened.status !== 'opened')
        setCcdtNeeded(opened.status === 'outdated' ? { installed: opened.installed } : {});
    });
  }
  // Through any session, whichever computer it is on: the account is the same. `quota`: asked for on the account page,
  // which reads the plan quota anew.
  async function refreshStatus(
    sessionId = quotaSession?.id,
    quota = false,
    reportError: (error: string | RequestInterruptedError) => void = setError,
  ) {
    if (!sessionId || statusPending.current) return;
    statusPending.current = true;
    setRefreshing(true);
    try {
      await client.request({ type: 'session.status', sessionId, ...(quota ? { quota } : {}) });
    } catch (error) {
      reportError(
        error instanceof RequestInterruptedError
          ? error
          : error instanceof Error
            ? error.message
            : t('session:statusFailed'),
      );
    } finally {
      statusPending.current = false;
      setRefreshing(false);
    }
  }
  // `quota`: read the plan quota anew (the refresh button); without it the service answers with what it holds. What
  // went wrong is told on the account page alone, until the next refresh.
  function refreshQuota(quota = true) {
    setQuotaError(null);
    void refreshStatus(undefined, quota, (error) =>
      setQuotaError(
        error instanceof RequestInterruptedError
          ? error.describe(client.state.status === 'connected')
          : error,
      ),
    );
  }
  // In a folder of this computer, which becomes a project unless the session is a plain one.
  async function createSession(projectPath: string, plain = false) {
    const response = await client.request({
      type: 'session.create',
      title: t('session:newTitle'),
      autoTitle: true,
      projectPath,
      ...(plain ? { plain } : {}),
    });
    if (response.sessionId) show(response.sessionId);
    return response.sessionId;
  }
  async function createInProject(path: string) {
    await act(async () => {
      await createSession(path);
    });
  }
  // A session in a project of another of the user's computers that is connected.
  async function createElsewhere(deviceId: string, projectPath: string) {
    await act(async () => {
      const response = await client.request({
        type: 'session.create',
        title: t('session:newTitle'),
        autoTitle: true,
        projectPath,
        deviceId,
      });
      if (response.sessionId) show(response.sessionId);
    });
  }
  async function addProject() {
    if (!window.desktop?.chooseProject) {
      setCreateOpen(true);
      return;
    }
    await act(async () => {
      const path = await window.desktop!.chooseProject();
      if (path) await client.request({ type: 'project.add', path });
    });
  }
  // The desktop gives an ordinary session a local directory; the browser creates one on the server.
  async function newSession(): Promise<string | undefined> {
    let made: string | undefined;
    if (browser) {
      await act(async () => {
        const response = await client.request({
          type: 'server.session.create',
          title: t('session:newTitle'),
          autoTitle: true,
        });
        made = response.sessionId;
        if (made) show(made);
      });
      return made;
    }
    if (window.desktop) {
      await act(async () => {
        const directory = await window.desktop!.createWorkspace();
        try {
          made = await createSession(directory, true);
        } catch (error) {
          await window.desktop!.removeWorkspace(directory);
          throw error;
        }
      });
      return made;
    }
    const path =
      (away ? undefined : selected?.projectPath) ?? projects[0]?.path ?? sessions[0]?.projectPath;
    if (path)
      await act(async () => {
        made = await createSession(path);
      });
    else await addProject();
    return made;
  }
  // A due task is an ordinary message: to its session once that is idle, or to a session made for it. It is
  // never queued into a run. A session open in a terminal of ccdt takes it as if typed there, once the CLI is at
  // rest at its prompt; with the terminal's model and effort, which only the terminal changes.
  const notifications = useNotifications(client, () =>
    place.page === 'chat' ? client.state.selectedId : null,
  );
  const placeRef = useRef(place);
  placeRef.current = place;
  useEffect(() =>
    window.desktop?.onNotifyClicked((sessionId, settingsSection, bgService) => {
      if (settingsSection === 'mcp') {
        open('settings', 'mcp');
        return;
      }
      if (sessionId) {
        agents.close();
        show(sessionId);
      } else if (bgService) open('chat');
      if (bgService) openBgService(bgService);
    }),
  );
  useEffect(
    () =>
      window.desktop?.mcp?.onFailed?.(({ name, error }) => {
        const viewingMcp =
          placeRef.current.page === 'settings' &&
          placeRef.current.section === 'mcp' &&
          document.hasFocus() &&
          document.visibilityState !== 'hidden';
        if (viewingMcp) return;
        notifications.push({
          kind: 'failed',
          title: t('nav:notice.mcpFailed', { name }),
          body: error || t('settings:mcp.state.error'),
          settingsSection: 'mcp',
        });
      }),
    [notifications.push, t],
  );
  useEffect(
    () =>
      window.desktop?.bg?.onFailed?.(({ name, exitCode, sessionId }) => {
        const session = sessionId
          ? client.state.sessions.find((item) => item.id === sessionId)
          : undefined;
        const code = exitCode ?? 1;
        notifications.push({
          kind: 'failed',
          title: t('nav:notice.bgFailed', { name }),
          body: session
            ? t('nav:notice.bgFailedSession', { title: session.title, code })
            : t('nav:notice.bgFailedCode', { code }),
          ...(sessionId ? { sessionId } : {}),
          bgService: { deviceId: client.state.device?.id, name },
          external: true,
        });
      }),
    [client, notifications.push, t],
  );
  // A project of this computer that its remote has the service put with others in one memory: told once, with
  // whom (see shared-memory.ts).
  useEffect(() => {
    let seen: readonly Project[] | null = null;
    const look = () => {
      const { status, projects, device, serverDeviceId } = client.state;
      if (status !== 'connected' || projects === seen) return;
      seen = projects;
      const news = sharedByRemote(projects, device?.id, readTold());
      if (!news.length) return;
      saveTold(news.map(({ project }) => toldKey(project)));
      for (const { project, others } of news)
        notifications.push({
          kind: 'memory',
          title: t('nav:notice.memoryShared', { name: projectName(project) }),
          body: t('nav:notice.memorySharedBody', {
            projects: others
              .map((other) =>
                t('session:memory.member', {
                  computer: deviceName(t, other.device, serverDeviceId),
                  name: projectName(other),
                }),
              )
              .join(t('nav:notice.memorySharedSeparator')),
          }),
          memory: { deviceId: project.device.id, path: project.path },
        });
    };
    look();
    return client.subscribe(look);
  }, [client, notifications.push, t]);
  const schedules = useSchedules(
    async (task, due) => {
      const { status, sessions, selectedId } = client.state;
      if (status !== 'connected') return false;
      let session: Session | undefined;
      if (task.target.type === 'session') {
        const { sessionId } = task.target;
        session = sessions.find((item) => item.id === sessionId);
        if (!session) throw new Error(t('session:schedule.targetGone'));
        if (session.archivedAt) throw new Error(t('session:archive.notSent'));
        const run = session.activeRun;
        if (run?.surface === 'terminal')
          return typeIntoTerminal(
            (command) => client.request(command),
            sessionId,
            run,
            taskMessage(t, task, due),
          );
        if (run) return false;
      } else {
        const created = await client.request({
          type: 'session.create',
          title: task.name,
          projectPath: task.target.projectPath,
        });
        session = client.state.sessions.find((item) => item.id === created.sessionId);
        if (!session) throw new Error(t('session:schedule.createFailed'));
        // Creating a session moved the live stream to it; the session being read takes it back.
        if (selectedId) client.select(selectedId);
      }
      if (
        (task.model && task.model !== session.model) ||
        (task.effort && task.effort !== session.effort)
      )
        await client.request({
          type: 'session.configure',
          sessionId: session.id,
          permissionMode: session.permissionMode,
          model: task.model ?? session.model,
          effort: task.effort ?? session.effort,
        });
      await client.request({
        type: 'message.send',
        sessionId: session.id,
        text: taskMessage(t, task, due),
        scenario: 'chat',
      });
      return true;
    },
    (task, outcome) =>
      notifications.push({
        kind: 'schedule',
        title: t('nav:notice.scheduleNotSent'),
        body: t('nav:notice.scheduleOutcome', { name: task.name, text: outcomeText(t, outcome) }),
      }),
    host.schedules,
  );
  // Where a session of another computer is to be on this one; null when the user gives none.
  async function placeHere(session: Session) {
    const path = window.desktop
      ? await window.desktop.chooseProject()
      : window.prompt(t('session:project.pathHere'), session.projectPath);
    return path?.trim() || null;
  }
  // Moves a session to a directory chosen here, on this computer, which also takes it over from the computer
  // it was on: from the next message Claude works there.
  async function takeOver(session: Session) {
    await act(async () => {
      const projectPath = await placeHere(session);
      if (!projectPath) return;
      await client.request({ type: 'session.move', sessionId: session.id, projectPath });
    });
  }
  // A fork continues from the same context in a session of its own. Forking before a message brings that
  // message back as a draft, which is how an earlier message is edited and sent again.
  async function fork(session: Session, before?: { id: string; text: string }) {
    await act(async () => {
      // The copy of a session that is on another computer needs a directory on this one.
      const projectPath = onThis(session) ? undefined : await placeHere(session);
      if (projectPath === null) return;
      const response = await client.request({
        type: 'session.fork',
        sessionId: session.id,
        title: t('session:fork.title', { title: session.title.slice(0, 116) }),
        ...(before ? { beforeMessageId: before.id } : {}),
        ...(projectPath ? { projectPath } : {}),
      });
      if (!response.sessionId) return;
      if (before) setDraft(response.sessionId, before.text);
      show(response.sessionId);
    });
  }
  async function send(text: string, queued = false) {
    if (!selected || !text.trim() || inputDisabled) return;
    const sessionId = selected.id;
    if (!queued && selected.activeRun && !nativeMode)
      return setError(t('session:queue.noSimulatedNow'));
    setSlashOpen(false);
    const written = drafts.get(sessionId);
    await act(async () => {
      await client.request(
        queued
          ? { type: 'queue.add', itemId: crypto.randomUUID(), sessionId, text, scenario }
          : terminalRun
            ? { type: 'terminal.send', sessionId, terminalId: terminalRun.id, text }
            : { type: 'message.send', sessionId, text, scenario },
      );
      // What was typed on meanwhile stays.
      const draft = drafts.get(sessionId);
      setDraft(sessionId, draft.startsWith(written) ? draft.slice(written.length) : draft);
    });
  }
  // The conversation read again, and once it is back the status, as when the session is first shown.
  function refreshSession() {
    if (!selected) return;
    if (!selected.activeRun) refreshed.current.delete(selected.id);
    client.resync(selected.id);
  }
  // The session is not taken up by itself once the plan quota resets.
  function cancelContinue() {
    if (!selected) return;
    const sessionId = selected.id;
    void act(async () => {
      await client.request({ type: 'run.continue.cancel', sessionId });
    });
  }
  // Continue the interrupted turn first, so the queue waits for that turn to finish. Continued before the quota
  // resets, the service pauses the queue that was to go on after it.
  function resume() {
    if (!selected || inputDisabled) return;
    const sessionId = selected.id;
    void act(async () => {
      if (stopped) await client.request({ type: 'run.continue', sessionId });
      if (queue?.paused || (queue?.items.length && selected.usageLimit?.continues))
        await client.request({ type: 'queue.resume', sessionId });
    });
  }
  async function compact() {
    // While a chat run goes, compaction waits in the queue for it to end.
    const queued = !!selected?.activeRun && !terminalRun;
    if (!selected || (queued ? inputDisabled : !compactable)) return;
    const sessionId = selected.id;
    setSlashOpen(false);
    setDraft(sessionId, '');
    await act(async () => {
      await client.request(
        queued
          ? { type: 'queue.add', sessionId, itemId: crypto.randomUUID(), compact: true, scenario }
          : terminalRun
            ? { type: 'terminal.send', sessionId, terminalId: terminalRun.id, text: '/compact' }
            : { type: 'session.compact', sessionId },
      );
    });
  }
  async function configure(values: {
    model?: string | null;
    effort?: Effort | null;
    permissionMode?: PermissionMode;
  }) {
    if (!selected) return;
    await act(async () => {
      await client.request({
        type: 'session.configure',
        sessionId: selected.id,
        permissionMode: selected.permissionMode,
        ...values,
      });
    });
  }
  // Waits for nothing else, a run included: a run that is too loud is what one mutes.
  function muteSession(sessionId: string, muted: boolean) {
    setError(null);
    notifications
      .mute(sessionId, muted)
      .catch((error: unknown) =>
        setError(error instanceof Error ? error.message : t('common:failed')),
      );
  }
  function pinSession(sessionId: string, pinned: boolean) {
    setError(null);
    client
      .request({ type: 'session.pin', sessionId, pinned })
      .catch((error: unknown) =>
        setError(error instanceof Error ? error.message : t('common:failed')),
      );
  }
  // Each computer kept its pins itself before the service did. This one's go there once, but for a session pinned or
  // unpinned there since, and are forgotten here; those of another service wait until it is connected.
  useEffect(() => {
    if (!connected) return;
    for (const sessionId of prefs.pinnedSessions) {
      const session = state.sessions.find((item) => item.id === sessionId);
      if (!session) continue;
      const forget = () =>
        setPrefs((value) => ({
          ...value,
          pinnedSessions: value.pinnedSessions.filter((item) => item !== sessionId),
        }));
      if (session.pinned !== undefined || session.archivedAt) forget();
      else
        void client
          .request({ type: 'session.pin', sessionId, pinned: true })
          .then(forget, () => {});
    }
  }, [state.connectionId]);
  function deviceMenu(device: { id: string; name: string; hostname?: string }): MenuItem[] {
    const quiet = prefs.notify.quietDevices.includes(device.id);
    return [
      {
        label: t('settings:devices.rename'),
        icon: <Pencil />,
        disabled: !connected,
        run: () => setRenameDevice(device),
      },
      {
        label: quiet ? t('nav:unquietThisDevice') : t('nav:quietThisDevice'),
        icon: quiet ? <Bell /> : <BellOff />,
        run: () => setQuietDevice(device.id, !quiet),
      },
    ];
  }
  function archiveSession(session: Session) {
    const archived = !session.archivedAt;
    void act(async () => {
      await client.request({ type: 'session.archive', sessionId: session.id, archived });
      if (archived && prefs.pinnedSessions.includes(session.id))
        setPrefs((value) => ({
          ...value,
          pinnedSessions: value.pinnedSessions.filter((id) => id !== session.id),
        }));
      if (client.state.selectedId !== session.id) return;
      if (!archived) {
        beforeArchive.current = null;
        setArchiveView(false);
      } else if (!archiveView)
        selectOrClear(client.state.sessions.find((s) => s.id !== session.id && !s.archivedAt)?.id);
    });
  }
  // Groups of entries with a rule between them.
  const ruled = (...groups: MenuItem[][]): MenuItem[] =>
    groups
      .filter((group) => group.length)
      .flatMap((group, at) =>
        group.map((item, index) => (at && !index ? { ...item, separated: true } : item)),
      );
  function sessionMenu(session: Session): MenuItem[] {
    const idle = connected && !busy;
    const pin: MenuItem = {
      label: session.pinned ? t('nav:unpin') : t('nav:pin'),
      icon: session.pinned ? <PinOff /> : <Pin />,
      disabled: !connected,
      run: () => pinSession(session.id, !session.pinned),
    };
    const rename: MenuItem = {
      label: t('session:action.rename'),
      icon: <Pencil />,
      disabled: !idle || !!session.activeRun,
      run: () => {
        setError(null);
        closeSide();
        setRenameSession(session);
      },
    };
    const mute: MenuItem = {
      label: session.muted ? t('nav:unmute') : t('nav:mute'),
      icon: session.muted ? <Bell /> : <BellOff />,
      disabled: !connected,
      run: () => muteSession(session.id, !session.muted),
    };
    const forking: MenuItem[] = host.localProjects
      ? [
          {
            label: t('session:action.fork'),
            icon: <GitFork />,
            // A terminal is copied between its turns, as a chat is once its run ended.
            disabled:
              !idle ||
              (!!session.activeRun &&
                !(
                  session.activeRun.surface === 'terminal' && session.activeRun.activity === 'idle'
                )),
            run: () => {
              void fork(session);
            },
          },
        ]
      : [];
    const exported: MenuItem = {
      label: t('session:action.export'),
      icon: <FileDown />,
      disabled: !connected,
      run: () => {
        setExporting(session);
      },
    };
    // To a project here or of another connected computer; the browser keeps no projects.
    const moving: MenuItem[] = browser
      ? []
      : [
          {
            label: t('session:action.move'),
            icon: <FolderSymlink />,
            disabled: !idle || !!session.activeRun,
            items: moveMenu(session),
          },
        ];
    const memory: MenuItem[] = browser
      ? []
      : [
          {
            label: t('session:memory.session.menu'),
            icon: <Brain />,
            hint: session.memory
              ? projectName(
                  projectOf(state.projects, session.memory.device, session.memory.path) ??
                    session.memory,
                )
              : undefined,
            disabled: !connected,
            run: () => {
              setError(null);
              setMemorySession(session.id);
            },
          },
        ];
    const ccdt: MenuItem[] =
      nativeMode && host.terminalClient
        ? [
            {
              label: t('session:action.ccdt'),
              icon: <SquareTerminal />,
              // ccdt takes over a terminal of its own left on the session; a chat run has to end first.
              disabled:
                !!session.archivedAt ||
                !idle ||
                (!!session.activeRun && session.activeRun.surface !== 'terminal'),
              run: () => {
                void openInCcdt(session);
              },
            },
          ]
        : [];
    const archive: MenuItem = {
      label: t(session.archivedAt ? 'session:archive.restore' : 'session:archive.save'),
      icon: session.archivedAt ? <ArchiveRestore /> : <Archive />,
      disabled: !connected || (!session.archivedAt && !!session.activeRun),
      run: () => archiveSession(session),
    };
    const remove: MenuItem = {
      label: t('session:action.delete'),
      icon: <Trash2 />,
      danger: true,
      disabled: !connected || !!session.activeRun,
      run: () => {
        setError(null);
        closeSide();
        setDeleteSession(session);
      },
    };
    return ruled(
      [...(session.archivedAt ? [] : [pin]), rename, mute],
      [...moving, ...memory, ...syncItem(placeOf(session))],
      [...forking, ...ccdt, exported],
      [archive, remove],
    );
  }
  // A project of this computer or of another of the user's, connected or not. Only this computer's are pinned,
  // opened or pointed at another folder here; a new session goes into another computer's while it is connected.
  // A folder of a computer whose instructions and skills can be synced with the directory the service works in for
  // it (see instructionsSync.ts): through the desktop client, which reaches both. A session the service owns works in
  // its folder already.
  const syncable = (place: SyncPlace) =>
    window.desktop && place.device.id !== serverDevice ? place : null;
  function placeOf(session: Session) {
    const project = projectIn(session);
    const device = project?.device ?? session.device ?? (onThis(session) ? state.device : null);
    return device
      ? syncable({
          device,
          path: session.projectPath,
          root: project?.root ?? session.nativeRoot ?? session.id,
          name: project ? projectName(project) : session.title,
        })
      : null;
  }
  // Offered where it can be done; while the computer is away or the service offers no files, not now.
  const syncItem = (place: SyncPlace | null): MenuItem[] =>
    place
      ? [
          {
            label: t('session:action.sync'),
            icon: <FolderSync />,
            disabled: !connected || !sidesOf(place, state.device, state.devices, state.files),
            run: () => setSyncing(place),
          },
        ]
      : [];
  const selectedSync =
    selected &&
    placeOf(selected) &&
    sidesOf(placeOf(selected)!, state.device, state.devices, state.files)
      ? placeOf(selected)
      : null;
  const syncSides = syncing && sidesOf(syncing, state.device, state.devices, state.files);
  // This computer's projects as the sidebar lists them: those pinned in this window (`pins`) first, each part in the
  // service's order.
  const projectOrder = (pins: string[]) => {
    const first = (path: string) => (pins.includes(pathKey(path)) ? 0 : 1);
    return projects.map((entry) => entry.path).toSorted((a, b) => first(a) - first(b));
  };
  // Every window and computer lists a computer's projects in this order; the pinned ones of this one lead it, so that
  // the others show them first too.
  function orderProjects(deviceId: string, paths: string[]) {
    // Shown at once; the service then says how it is.
    const known = client.state.projects;
    const own = known
      .filter((entry) => entry.device.id === deviceId)
      .toSorted((a, b) => paths.indexOf(a.path) - paths.indexOf(b.path));
    client.update({
      projects: known.map((entry) => (entry.device.id === deviceId ? own.shift()! : entry)),
    });
    void act(async () => {
      try {
        await client.request({ type: 'project.order', deviceId, paths });
      } catch (error) {
        client.update({ projects: known });
        throw error;
      }
    });
  }
  function projectMenu(entry: Project): MenuItem[] {
    const { path } = entry;
    const here = entry.device.id === state.device?.id;
    const key = pathKey(path);
    const pinned = prefs.pinnedProjects.includes(key);
    const reached = state.devices.some((device) => device.id === entry.device.id && device.ready);
    const create: MenuItem = {
      label: t('nav:newSession'),
      icon: <Plus />,
      disabled: !connected || busy || refreshing || (!here && !reached),
      run: () => {
        void (here ? createInProject(path) : createElsewhere(entry.device.id, path));
      },
    };
    const folder: MenuItem[] =
      here && window.desktop
        ? [
            {
              label: t('session:project.openFolder'),
              icon: <FolderOpen />,
              run: () => {
                void act(() => window.desktop!.openFolder(path));
              },
            },
          ]
        : [];
    const pin: MenuItem[] = here
      ? [
          {
            label: pinned ? t('nav:unpin') : t('nav:pin'),
            icon: pinned ? <PinOff /> : <Pin />,
            run: () => {
              const pins = toggled(prefs.pinnedProjects, key);
              setPrefs((value) => ({ ...value, pinnedProjects: pins }));
              if (connected) orderProjects(entry.device.id, projectOrder(pins));
            },
          },
        ]
      : [];
    const sync = syncItem(
      syncable({ device: entry.device, path, root: entry.root, name: projectName(entry) }),
    );
    const memory: MenuItem = {
      label: t('session:memory.menu'),
      icon: <Brain />,
      hint: entry.memory?.overfull
        ? t('session:memory.menuFull')
        : memoryMembers(t, entry, state.projects, state.serverDeviceId).length
          ? t('session:memory.menuShared')
          : undefined,
      disabled: !connected,
      run: () => {
        setError(null);
        setMemoryProject({ deviceId: entry.device.id, path });
      },
    };
    const rename: MenuItem = {
      label: t('session:action.rename'),
      icon: <Pencil />,
      disabled: !connected,
      run: () => {
        setError(null);
        setRenameProject(entry);
      },
    };
    const repointing: MenuItem[] = here
      ? [
          {
            label: t('session:project.changeFolder'),
            icon: <FolderInput />,
            disabled: !connected || busy,
            run: () => {
              if (!window.desktop) return setRepointProject(path);
              void act(async () => {
                const chosen = await window.desktop!.chooseProject();
                if (chosen) await repoint(path, chosen);
              });
            },
          },
        ]
      : [];
    // The folder and its sessions stay; the sessions are plain ones until it is a project again.
    const remove: MenuItem = {
      label: t('session:project.remove'),
      icon: <FolderMinus />,
      danger: true,
      disabled: !connected || busy,
      run: () => {
        void act(async () => {
          await client.request({ type: 'project.remove', deviceId: entry.device.id, path });
        });
      },
    };
    return ruled([create, ...folder], [...pin, rename], [memory, ...sync, ...repointing], [remove]);
  }
  // Every project the session could belong to, the one it is in marked. A session of another computer is in
  // none of them, also when a folder here has the same path: moving it into one takes it over.
  function moveMenu(session: Session): MenuItem[] {
    const here = onThis(session);
    return [
      ...projects.map((entry) => ({
        id: pathKey(entry.path),
        label: projectName(entry),
        icon: <Folder />,
        tip: entry.path,
        checked: here && pathKey(entry.path) === pathKey(session.projectPath),
        run: () => {
          if (!here || pathKey(entry.path) !== pathKey(session.projectPath))
            void act(async () => {
              await client.request({
                type: 'session.move',
                sessionId: session.id,
                projectPath: entry.path,
              });
            });
        },
      })),
      // The projects of the user's other computers that are connected, under each computer's name.
      ...state.devices
        .filter((device) => device.id !== state.device?.id && !device.server && device.ready)
        .flatMap((device) =>
          state.projects
            .filter((entry) => entry.device.id === device.id)
            .map((entry, index) => ({
              id: `${device.id} ${pathKey(entry.path)}`,
              label: projectName(entry),
              icon: <Folder />,
              tip: entry.path,
              separated: index === 0 && device.name,
              checked:
                session.device?.id === device.id &&
                pathKey(entry.path) === pathKey(session.projectPath),
              run: () => {
                if (
                  session.device?.id !== device.id ||
                  pathKey(entry.path) !== pathKey(session.projectPath)
                )
                  void act(async () => {
                    await client.request({
                      type: 'session.move',
                      sessionId: session.id,
                      projectPath: entry.path,
                      deviceId: device.id,
                    });
                  });
              },
            })),
        ),
      // A folder that is no project yet becomes one with the move.
      {
        label: t('session:project.otherFolder'),
        icon: <FolderOpen />,
        separated: true,
        run: () => {
          void takeOver(session);
        },
      },
    ];
  }
  // Points a project at another folder: the service moves it there, its name and place in the list along with its
  // sessions and what Claude Code keeps of it, and this computer's pin follows.
  async function repoint(from: string, to: string) {
    const key = pathKey(from);
    const next = pathKey(to);
    if (key === next) return;
    await client.request({ type: 'project.move', from, to });
    setPrefs((value) => ({
      ...value,
      pinnedProjects: [
        ...new Set(value.pinnedProjects.map((item) => (item === key ? next : item))),
      ],
    }));
  }
  const adapterName = nativeMode ? 'Claude Code' : 'Simulation';
  const accountName = signedOut
    ? t('nav:bar.signedOut')
    : (state.account?.email ??
      capabilities?.account.email ??
      t(nativeMode ? 'nav:bar.accountUnnamed' : 'nav:bar.simulation'));
  const publishedVersion =
    update && ['available', 'manual'].includes(update.state) ? (update.latest ?? null) : null;
  // The client's upgrade, to the service's version (see client-update-policy.ts); while one runs, how it goes
  // and a way to stop it.
  const [installer] = clientInstallers(updatePolicy, version, {
    cachedInstaller: state.release,
    serverVersion: state.service,
  });
  // Where the usual source is the service, label the GitHub fallback explicitly.
  const fallback =
    installer?.source === 'github' && updatePolicy.sources.includes('cachedInstaller');
  const upgradeItems: MenuItem[] = [];
  if (upgrading.step) {
    upgradeItems.push({
      label: upgrading.text!,
      icon: <Download />,
      disabled: true,
      run: () => undefined,
    });
    if (upgrading.cancellable)
      upgradeItems.push({
        label: t('connection:update.cancelClient'),
        icon: <X />,
        run: upgrading.cancel,
      });
  } else if (installer) {
    const target = installer.version;
    upgradeItems.push({
      label: working.length
        ? t(fallback ? 'connection:update.githubWorking' : 'connection:update.clientWorking', {
            version: target,
            count: working.length,
          })
        : t(fallback ? 'connection:update.github' : 'connection:update.client', {
            version: target,
          }),
      icon: <Download />,
      disabled: busy || working.length > 0,
      run: () => {
        if (
          updatePolicy.confirm &&
          !window.confirm(t('connection:update.confirmInstall', { version: target }))
        )
          return;
        upgrading.start(installer.source === 'github' ? target : undefined);
      },
    });
  }
  // What an upgrade would bring is read where the upgrade is offered, before it is taken.
  const newer = installer?.version ?? ahead ?? publishedVersion;
  const updates: MenuItem[] = [
    ...(newer
      ? [
          {
            label: t('connection:update.notes', { version: newer }),
            icon: <ScrollText />,
            run: () => setNotes(newer),
          },
        ]
      : []),
    ...upgradeItems,
    ...(serviceUpdate ? [serviceUpdate] : []),
  ];
  // The rail shows its button only for an update that exists, not for the standing offer to look for one.
  const pendingUpdate =
    upgrading.text ??
    (installer
      ? t('connection:update.clientAvailable', { version: installer.version })
      : update && ['available', 'manual', 'installing', 'restarting'].includes(update.state)
        ? (serviceUpdate?.label ?? null)
        : null);
  // What a menu shows beside an item that has a shortcut.
  const hint = (action: Action) =>
    (prefs.shortcuts.enabled && comboText(t, keyFor(prefs, action))) || undefined;
  const settingsMenu: MenuItem[] = [
    ...(host.accountManagement
      ? [
          {
            label: t('nav:bar.account', { name: accountName }),
            icon: <UserRound />,
            detail: signedOut
              ? t('nav:bar.signIn')
              : apiKeyUsed
                ? t('account:credential.apiKeyBilled')
                : (state.account?.subscriptionType ??
                  capabilities?.account.subscriptionType ??
                  t('nav:bar.accountQuota')),
            run: () => open('settings', 'account'),
          },
        ]
      : []),
    {
      label: t('nav:bar.settings'),
      icon: <Settings />,
      hint: hint('settings'),
      separated: true,
      run: () => open('settings', 'general'),
    },
    { label: t('nav:page.help'), icon: <CircleHelp />, run: () => showHelp() },
    {
      label: t(browser ? 'nav:bar.signOut' : 'nav:bar.disconnect'),
      icon: <LogOut />,
      separated: true,
      run: disconnect,
    },
  ];
  const toggleSide = () => changeSide(!sideOpen);
  const canCreate = connected && !busy && !refreshing;
  const barMenus: BarMenu[] = [
    {
      label: t('nav:bar.file'),
      items: [
        {
          label: t('nav:newSession'),
          hint: hint('newSession'),
          disabled: !canCreate,
          run: () => {
            void newSession();
          },
        },
        ...(host.localProjects
          ? [
              {
                label: t('nav:bar.addProject'),
                disabled: !connected || busy,
                run: () => {
                  void addProject();
                },
              },
            ]
          : []),
        {
          label: t('nav:bar.export'),
          disabled: !selected || !connected,
          separated: true,
          run: () => {
            setExporting(selected!);
          },
        },
        {
          label: t('nav:bar.mute'),
          checked: !!selected?.muted,
          disabled: !selected || !connected,
          run: () => muteSession(selected!.id, !selected!.muted),
        },
        {
          label: t(browser ? 'nav:bar.signOut' : 'nav:bar.disconnect'),
          separated: true,
          run: disconnect,
        },
        ...(window.desktop
          ? [{ label: t('nav:bar.quit'), run: () => void window.desktop!.quit() }]
          : []),
      ],
    },
    {
      label: t('nav:bar.view'),
      items: [
        {
          label: t('nav:bar.find'),
          hint: hint('find'),
          disabled: !selected || place.page !== 'chat',
          run: () => setFindRequest((value) => value + 1),
        },
        {
          label: t('session:composer.refresh'),
          hint: window.desktop && hint('refresh'),
          disabled: !selected || place.page !== 'chat' || !connected || refreshing,
          run: refreshSession,
        },
        {
          label: t(sideOpen ? 'nav:collapseSidebar' : 'nav:bar.expandSidebar'),
          hint: hint('toggleSide'),
          run: toggleSide,
        },
        {
          label: t('nav:page.sessions'),
          separated: true,
          checked: place.page === 'chat',
          run: () => open('chat'),
        },
        ...(host.schedules
          ? [
              {
                label: t('nav:page.schedules'),
                checked: place.page === 'schedules',
                run: () => open('schedules'),
              },
            ]
          : []),
        {
          label: t('nav:bar.settings'),
          hint: hint('settings'),
          checked: place.page === 'settings',
          run: () => open('settings'),
        },
        ...(window.desktop
          ? [
              {
                label: t('nav:bar.zoomIn'),
                hint: hint('zoomIn'),
                separated: true,
                run: () => window.desktop!.zoom(1),
              },
              {
                label: t('nav:bar.zoomOut'),
                hint: hint('zoomOut'),
                run: () => window.desktop!.zoom(-1),
              },
              {
                label: t('nav:bar.zoomReset'),
                hint: hint('zoomReset'),
                run: () => window.desktop!.zoom(0),
              },
            ]
          : []),
      ],
    },
    {
      label: t('nav:page.help'),
      items: [
        { label: t('nav:bar.guide'), run: () => showHelp() },
        {
          label: t('nav:bar.shortcuts'),
          run: () => open('settings', 'shortcuts'),
        },
        ...(project.url
          ? [{ label: t('nav:bar.homepage'), separated: true, run: openProject }]
          : []),
        { label: t('connection:update.check'), run: () => open('settings', 'about') },
      ],
    },
  ];
  // The shortcuts, as the user set them. A key press that something else already took, or that belongs to an open
  // dialog, is left alone.
  const keys = useRef<(event: KeyboardEvent) => void>(() => {});
  keys.current = (event) => {
    if (event.defaultPrevented || document.querySelector('dialog[open]')) return;
    if (event.key === 'Escape' && narrow() && sideOpen) {
      changeSide(false);
      return;
    }
    if (event.key === 'Escape' && agents.active && place.page === 'chat') {
      agents.close();
      return;
    }
    // A character typed while the focus is on nothing that takes text is meant for the message: the box takes the
    // focus, and the key with it. Space and Enter press what has the focus.
    const at = event.target as HTMLElement;
    if (
      event.key.length === 1 &&
      event.key !== ' ' &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey &&
      place.page === 'chat' &&
      !agents.active &&
      !document.querySelector('[role="menu"]') &&
      !at.isContentEditable &&
      !at.closest('input, textarea, select, .file-panel, .browser-panel')
    ) {
      messageBox.current?.focus();
      return;
    }
    if (!prefs.shortcuts.enabled) return;
    if (!connected && state.status !== 'reconnecting') return;
    const combo = comboOf(event);
    const action = combo && actions.find((item) => keyFor(prefs, item.id) === combo)?.id;
    if (!action) return;
    const run: Record<Action, (() => void) | false | undefined> = {
      back: () => step(-1),
      forward: () => step(1),
      toggleSide,
      newSession: canCreate && (() => void newSession()),
      settings: () => open('settings'),
      find: !!selected && place.page === 'chat' && (() => setFindRequest((value) => value + 1)),
      // In a browser the key reads the whole page again.
      refresh:
        window.desktop &&
        !!selected &&
        place.page === 'chat' &&
        connected &&
        !refreshing &&
        refreshSession,
      // As the mode menu, which a run going on keeps closed.
      cycleMode:
        !isArchived &&
        !!selected &&
        !agents.active &&
        place.page === 'chat' &&
        connected &&
        !busy &&
        !selected.activeRun &&
        (() => void configure({ permissionMode: nextMode(selected.permissionMode) })),
      // The composer handles this before Enter or the command menu can take the key.
      queueSend: false,
      toggleFiles: filesAvailable && toggleFiles,
      zoomIn: window.desktop && (() => window.desktop!.zoom(1)),
      zoomOut: window.desktop && (() => window.desktop!.zoom(-1)),
      zoomReset: window.desktop && (() => window.desktop!.zoom(0)),
    };
    const act = run[action];
    if (!act) return;
    event.preventDefault();
    act();
  };
  useEffect(() => {
    const listener = (event: KeyboardEvent) => keys.current(event);
    window.addEventListener('keydown', listener);
    return () => window.removeEventListener('keydown', listener);
  }, []);

  if (browser && (state.status === 'disconnected' || state.status === 'connecting'))
    return (
      <main className="web-login">
        <section className="web-login-body">
          <h1>{t('connection:web.workbench')}</h1>
          {browser.selfSigned && <CertificateWarning />}
          <p role="status">{currentError ?? t('connection:connecting')}</p>
          {state.status === 'disconnected' && (
            <button
              className="button"
              onClick={() =>
                client.connectBrowser(
                  browserSocket(),
                  browser.expired,
                  async () => (await browserSession()).authenticated,
                )
              }
            >
              {t('connection:reconnect.button')}
            </button>
          )}
          <button className="button" onClick={disconnect}>
            {t('nav:bar.signOut')}
          </button>
        </section>
      </main>
    );

  // On the first sign-in this page is hidden. After a renderer reload it is already visible.
  if (state.status === 'disconnected' || state.status === 'connecting') {
    const failed = state.status === 'disconnected' && !!form.token;
    return (
      <main className="empty-state" aria-busy={!failed}>
        <p role="status">
          {failed ? (currentError ?? t('connection:connectFailed')) : t('connection:connecting')}
        </p>
        {failed && (
          <button className="button primary" type="button" onClick={() => void login(form)}>
            {t('connection:reconnect.button')}
          </button>
        )}
      </main>
    );
  }
  const menuSession =
    menu?.kind === 'session' ? state.sessions.find((item) => item.id === menu.sessionId) : null;
  const menuProject =
    menu?.kind === 'project' ? projectOf(state.projects, menu.deviceId, menu.path) : undefined;
  const shownMemory = memoryProject
    ? projectOf(state.projects, memoryProject.deviceId, memoryProject.path)
    : undefined;
  const choosingMemory = memorySession
    ? state.sessions.find((item) => item.id === memorySession)
    : undefined;
  const moved =
    menu?.kind === 'move' ? state.sessions.find((item) => item.id === menu.sessionId) : null;
  // A session on an unreachable computer has no composer. Keep its terminal controls in the transcript.
  const terminalInComposer = nativeMode && ownsRun;
  const terminalControl = terminalRun && (
    <TerminalControl
      key={terminalRun.id}
      run={terminalRun}
      chip={terminalInComposer}
      connected={connected}
      busy={busy}
      continueHere={continueHere}
    />
  );
  const limitNotice = selected?.usageLimit && (
    <UsageLimitNotice
      limit={selected.usageLimit}
      disabled={!connected || busy}
      cancel={cancelContinue}
    />
  );
  const queuePanel =
    selected && !isArchived && queue && queue.items.length > 0 ? (
      <QueuePanel
        key={selected.id}
        queue={queue}
        notice={limitNotice}
        hold={queueHold(queue, selected)}
        resume={resume}
        disabled={!connected || busy || !!history?.loading || (away && !remote)}
        request={async (command, withdrawn) => {
          // As a message sent now from the message box is.
          if (command.type === 'queue.send' && selected.activeRun && !nativeMode) {
            setError(t('session:queue.noSimulatedNow'));
            return false;
          }
          let accepted = false;
          await act(async () => {
            await client.request({ ...command, sessionId: selected.id });
            if (withdrawn)
              setDraft(selected.id, (current) =>
                current ? [current, withdrawn].join('\n\n') : withdrawn,
              );
            accepted = true;
          });
          return accepted;
        }}
      />
    ) : (
      limitNotice && (
        <section className="queue-panel" aria-label={t('session:limit.label')}>
          {limitNotice}
        </section>
      )
    );
  // The service this window is connected to, at the top of the rail (see Rail.tsx), and the connections it lists:
  // another's window is brought forward, or opened with its remembered sign-in.
  const thisConnection = connectionList.find(
    (entry) => entry.id === window.desktop?.boot?.connection,
  );
  const railIdentity =
    state.identity || connectionList.filter((entry) => entry.label).length > 1
      ? {
          identity: state.identity,
          label: thisConnection?.label ?? '',
          open: (position: MenuPosition) => {
            void (window.desktop?.accounts() ?? Promise.resolve([]))
              .catch(() => [])
              .then((accounts) => setMenu({ kind: 'identity', ...position, accounts }));
          },
        }
      : undefined;
  const identityMenu = (accounts: Account[]): MenuItem[] => [
    ...(window.desktop
      ? accounts.map((account) => ({
          label: account.label || t('settings:connections.unsaved'),
          icon: (
            <IdentityMark
              identity={account.current ? state.identity : account.identity}
              label={account.label}
            />
          ),
          hint: account.current
            ? t('nav:identity.current')
            : account.open
              ? t('nav:identity.open')
              : undefined,
          run: () => {
            if (!account.current)
              void window
                .desktop!.openAccount(account.id)
                .catch((failure: Error) => setError(failure.message));
          },
        }))
      : state.identity
        ? [
            {
              label: state.identity.name,
              icon: <IdentityMark identity={state.identity} />,
              hint: t('nav:identity.current'),
              run: () => {},
            },
          ]
        : []),
    ...(window.desktop
      ? [
          {
            label: t('nav:identity.newLogin'),
            icon: <Plus />,
            separated: accounts.length > 0,
            run: () => void window.desktop!.newLoginWindow(),
          },
        ]
      : []),
    {
      label: t('nav:identity.edit'),
      icon: <Tag />,
      separated: !window.desktop && !!state.identity,
      run: () => open('settings', 'identity'),
    },
  ];
  const openMenu =
    !menu || (menu.kind === 'session' && !menuSession) || (menu.kind === 'project' && !menuProject)
      ? null
      : menu.kind === 'session'
        ? {
            label: t('nav:sessionActionsOf', { title: menuSession!.title }),
            items: sessionMenu(menuSession!),
          }
        : menu.kind === 'project'
          ? {
              label: t('nav:projectActions', { path: menu.path }),
              items: projectMenu(menuProject!),
            }
          : menu.kind === 'device'
            ? {
                label: t('nav:deviceActions', { name: menu.name }),
                items: deviceMenu({ id: menu.deviceId, name: menu.name, hostname: menu.hostname }),
              }
            : menu.kind === 'move'
              ? {
                  label: t('session:composer.project'),
                  items: moved ? moveMenu(moved) : [],
                }
              : menu.kind === 'bgSession'
                ? {
                    label: t('files:bg.title'),
                    items: menu.entries.map((entry) => ({
                      label: entry.service.name,
                      detail: singleLineCommand(entry.service.command),
                      icon: <SquareTerminal />,
                      run: () =>
                        openBgService({
                          deviceId: entry.deviceId,
                          name: entry.service.name,
                        }),
                    })),
                  }
                : menu.kind === 'identity'
                  ? { label: t('nav:identity.menu'), items: identityMenu(menu.accounts) }
                  : menu.kind === 'settings'
                    ? { label: t('nav:page.settings'), items: settingsMenu }
                    : menu.kind === 'update'
                      ? { label: t('nav:page.update'), items: updates }
                      : {
                          label: menu.label,
                          items: barMenus.find((item) => item.label === menu.label)?.items ?? [],
                        };
  const quotaFooter =
    inBrowser && nativeMode ? (
      <QuotaSummary
        quota={quota}
        connected={connected}
        emptyMessage={signedOut ? t('nav:quota.signedOut') : undefined}
        apiKey={apiKeyUsed}
        setupToken={state.account?.authMethod === 'oauth_token'}
        onOpen={() => open('settings', 'account')}
      />
    ) : undefined;
  return (
    <div
      className={`shell page-${place.page} ${sideOpen ? '' : 'side-closed'} ${selfSigned ? 'web-self-signed' : ''} ${sidePanelOpen ? (filesPage ? 'files-page' : filesOver ? 'files-over' : 'files-open') : ''}`}
      style={
        sidePanelOpen ? ({ '--file-width': `${filesShownWidth}px` } as CSSProperties) : undefined
      }
      data-settings-index={place.settingsIndex || undefined}
      {...drawerSwipe}
    >
      {selfSigned && <CertificateWarning />}
      {state.identity && (
        <div className={`identity-strip identity-${state.identity.color}`} aria-hidden="true" />
      )}
      <TitleBar
        title={
          place.page === 'chat'
            ? (selected?.title ?? 'CC Desk Tunnel')
            : place.page === 'schedules'
              ? t('nav:page.schedules')
              : place.page === 'help'
                ? t('nav:page.help')
                : place.settingsIndex && narrow()
                  ? t('nav:bar.settings')
                  : inBrowser && place.section === 'account'
                    ? t('nav:title.usage')
                    : sectionName(t, place.section, inBrowser)
        }
        back={
          !inBrowser && narrow() && place.page === 'settings'
            ? () => (place.settingsIndex ? open('chat') : visit({ ...place, settingsIndex: true }))
            : stepAvailable(-1)
              ? () => step(-1)
              : undefined
        }
        forward={stepAvailable(1) ? () => step(1) : undefined}
        sideOpen={sideOpen}
        toggleSide={toggleSide}
        menus={barMenus}
        openMenu={(item, position) => setMenu({ kind: 'bar', label: item.label, ...position })}
        connected={connected}
        adapterName={adapterName}
        files={
          sidePanelAvailable
            ? {
                open: sidePanelOpen,
                toggle: toggleFiles,
                hint: filesAvailable ? hint('toggleFiles') : undefined,
                bgOnly: !filesAvailable,
                runningCount: runningBgCount,
                web: hasFiles && web,
              }
            : undefined
        }
      />
      <Rail
        page={place.page}
        go={(page) => {
          if (narrow() && page === 'chat' && place.page === 'chat') return;
          open(page);
          if (narrow() && page === 'chat') changeSide(true);
        }}
        schedules={host.schedules}
        update={host.serviceManagement ? pendingUpdate : null}
        openUpdate={(position) => setMenu({ kind: 'update', ...position })}
        identity={railIdentity}
        openSettings={(position) =>
          narrow()
            ? visit({ ...place, page: 'settings', settingsIndex: true })
            : setMenu({ kind: 'settings', ...position })
        }
      />
      <button
        className="sidebar-shade"
        aria-label={t('nav:collapseSidebar')}
        onClick={() => changeSide(false)}
      />
      {place.page === 'settings' ? (
        <SettingsPage
          client={client}
          browser={!!browser}
          disconnect={disconnect}
          section={place.section}
          indexOnly={narrow() && !!place.settingsIndex}
          go={(section) => open('settings', section)}
          native={nativeMode}
          here={state.devices.find((device) => device.id === state.device?.id)}
          syncInstructions={
            selectedSync
              ? { name: selectedSync.name, open: () => setSyncing(selectedSync) }
              : undefined
          }
          plugins={state.plugins}
          form={form}
          changeForm={changeForm}
          workspaceRoot={workspaceRoots[0] ?? ''}
          chooseWorkspace={(reset) => {
            void act(async () => {
              setWorkspaceRoots(await window.desktop!.chooseWorkspace(reset));
            });
          }}
          version={version}
          service={state.service}
          adapterName={adapterName}
          updates={host.serviceManagement ? updates : []}
          showNotes={setNotes}
          account={
            <AccountPanel
              client={client}
              usageOnly={!!browser}
              quotaUnavailable={
                inBrowser && !quotaSession ? t('nav:quota.afterSession') : undefined
              }
              account={nativeMode ? state.account : null}
              capabilities={signedOut ? null : capabilities}
              quota={quota}
              refreshing={refreshing}
              disabled={!quotaSession || !connected || refreshing || (inBrowser && signedOut)}
              error={quotaError ?? (inBrowser ? null : currentError)}
              refresh={() => refreshQuota()}
            />
          }
        />
      ) : place.page === 'help' ? (
        <Suspense fallback={null}>
          <HelpCenter
            article={place.article}
            here={
              state.devices.find((device) => device.id === state.device?.id)?.name ??
              state.device?.name ??
              t('common:device.here')
            }
            others={onlineOthers}
            browser={!!browser}
            version={version || state.service || ''}
            go={showHelp}
            run={runHelp}
            unable={helpUnable}
            tryPrompt={host.localProjects ? (text) => void startWith(text) : undefined}
          />
        </Suspense>
      ) : place.page === 'schedules' ? (
        <SchedulePanel
          schedules={schedules}
          sessions={sessions}
          projects={projects.map((entry) => entry.path)}
          capabilities={capabilities}
        />
      ) : (
        <>
          <Sidebar
            archiveView={archiveView}
            changeView={changeView}
            sessions={sessions}
            elsewhere={elsewhere}
            devices={state.devices}
            serverDeviceId={state.serverDeviceId}
            selectedId={selected?.id}
            projects={state.projects}
            localProjects={host.localProjects}
            connected={connected}
            busy={busy}
            refreshing={refreshing}
            notifications={notifications}
            agents={agents}
            select={(id) => {
              agents.close();
              show(id);
            }}
            openSettingsSection={(section) => open('settings', section)}
            openBgService={(target) => {
              if (place.page !== 'chat') open('chat');
              openBgService(target);
            }}
            openMemory={setMemoryProject}
            newSession={() => {
              void newSession();
            }}
            addProject={() => {
              void addProject();
            }}
            createInProject={(path) => {
              void createInProject(path);
            }}
            orderProjects={orderProjects}
            hereId={state.device?.id}
            createElsewhere={(deviceId, path) => {
              void createElsewhere(deviceId, path);
            }}
            sessionMenu={(session, position) =>
              setMenu({ kind: 'session', sessionId: session.id, ...position })
            }
            projectMenu={
              browser
                ? undefined
                : (entry, position) =>
                    setMenu({
                      kind: 'project',
                      deviceId: entry.device.id,
                      path: entry.path,
                      ...position,
                    })
            }
            deviceMenu={(device, position) =>
              setMenu({
                kind: 'device',
                deviceId: device.id,
                name: device.name,
                ...(device.hostname ? { hostname: device.hostname } : {}),
                ...position,
              })
            }
            footer={quotaFooter}
          />
          <main className={'workspace' + (agents.active ? ' showing-agent' : '')}>
            {selected && agents.active && (
              <AgentView
                key={selected.id + ':' + agents.active.agentId}
                client={client}
                cache={agents.cache}
                agent={agents.active}
                session={selected}
                back={agents.close}
                findRequest={findRequest}
                clock={clock}
              />
            )}
            {currentError && (
              <div className="error-banner" role="alert">
                <span>{currentError}</span>
                <IconButton
                  title={t('session:closeError')}
                  onClick={() => {
                    setError(null);
                    client.update({ error: null });
                  }}
                >
                  <X />
                </IconButton>
              </div>
            )}
            {!selected && lostNotice}
            <Conversation
              agents={agents}
              openInFiles={filesAvailable ? (...args) => void openInFiles(...args) : undefined}
              hosts={hosts}
              findRequest={findRequest}
              session={selected}
              here={!!selected && onThis(selected)}
              events={events}
              pending={pending}
              takeBack={inputDisabled || !ownsRun ? undefined : takeBack}
              history={history}
              connected={connected}
              native={nativeMode}
              ownsRun={ownsRun}
              clock={clock}
              progress={selected ? state.progress[selected.id] : undefined}
              busy={busy}
              newSession={() => {
                void newSession();
              }}
              loadEarlier={() => client.loadEarlier(selected!.id)}
              suggestions={
                !selected || controlsDisabled || away || inputDisabled
                  ? undefined
                  : suggestions(t, {
                      project: !!projectIn(selected!),
                      other: onlineOthers[0],
                      schedules: host.schedules,
                    })
              }
              suggest={(text) => setDraft(selected!.id, text)}
              ask={canAsk ? (text) => askPassage(text) : undefined}
              moreExamples={() => showHelp()}
              edit={
                controlsDisabled || away
                  ? undefined
                  : (id, text, deliveryStatus) => {
                      // Only a confirmed non-delivery can be resent in place. A missing receipt is not proof.
                      if (deliveryStatus === 'not_sent') {
                        const draft = drafts.get(selected!.id);
                        if (draft && draft !== text) {
                          setError(t('session:message.draftFirst'));
                          return;
                        }
                        setError(null);
                        setDraft(selected!.id, text);
                        return;
                      }
                      void fork(selected!, { id, text });
                    }
              }
              stopTask={(taskId) => {
                void act(async () => {
                  await client.request({
                    type: 'run.task.stop',
                    sessionId: selected!.id,
                    runId: selected!.activeRun!.id,
                    taskId,
                  });
                });
              }}
              backgroundTask={(...toolIds) => {
                void act(async () => {
                  await Promise.all(
                    toolIds.map((toolId) =>
                      client.request({
                        type: 'run.task.background',
                        sessionId: selected!.id,
                        runId: selected!.activeRun!.id,
                        toolId,
                      }),
                    ),
                  );
                });
              }}
              stop={stopRun}
              terminalControl={!terminalInComposer && terminalControl}
              holdApproval={(runId, approvalId) => {
                void act(async () => {
                  await client.request({
                    type: 'approval.hold',
                    sessionId: selected!.id,
                    runId,
                    approvalId,
                  });
                });
              }}
              replyApproval={async (runId, approvalId, allowed, answers, plan) => {
                let sent = false;
                await act(async () => {
                  await client.request({
                    type: 'approval.reply',
                    sessionId: selected!.id,
                    runId,
                    approvalId,
                    allowed,
                    ...(answers ? { answers } : {}),
                    ...(plan ? { plan } : {}),
                  });
                  sent = true;
                });
                return sent;
              }}
            />
            {beside.length > 0 && (
              <div className="elsewhere-bar" role="status">
                <Laptop />
                <p>{t('session:elsewhere.beside', { names: beside })}</p>
                <IconButton
                  title={t('session:elsewhere.close')}
                  onClick={() =>
                    selected &&
                    setBesideClosed((closed) => ({
                      ...closed,
                      [selected.id]: [
                        ...(closed[selected.id] ?? []),
                        ...besideNew.map((run) => run.id),
                      ],
                    }))
                  }
                >
                  <X />
                </IconButton>
              </div>
            )}
            {selected && away && host.localProjects && !(remote && awayBarClosed) && (
              <div className="elsewhere-bar" role="status">
                <Laptop />
                {remote ? (
                  <p>
                    <Trans
                      t={t}
                      i18nKey="session:elsewhere.remote"
                      values={{
                        device: selected.device
                          ? deviceName(t, selected.device, state.serverDeviceId)
                          : '',
                        path: selected.projectPath,
                      }}
                      components={{ code: <code /> }}
                    />
                  </p>
                ) : (
                  <p>
                    <Trans
                      t={t}
                      i18nKey="session:elsewhere.offline"
                      values={{
                        device: selected.device
                          ? deviceName(t, selected.device, state.serverDeviceId)
                          : t('nav:unknownDevice'),
                        path: selected.projectPath,
                      }}
                      components={{ code: <code /> }}
                    />
                  </p>
                )}
                <button
                  type="button"
                  className="button primary"
                  disabled={controlsDisabled}
                  onClick={(event) => {
                    // With projects here the session goes into one of them, or into a folder chosen there.
                    if (!projects.length) return void takeOver(selected);
                    const box = event.currentTarget.getBoundingClientRect();
                    setMenu({
                      kind: 'move',
                      sessionId: selected.id,
                      x: box.left,
                      y: box.top - 6,
                      above: true,
                    });
                  }}
                >
                  {t('session:elsewhere.takeOver')}
                </button>
                <button
                  type="button"
                  className="button secondary"
                  disabled={controlsDisabled}
                  onClick={() => {
                    void fork(selected);
                  }}
                >
                  {t('session:elsewhere.forkHere')}
                </button>
                {/* Where the computer is offline the bar stands in for the message box, and stays. */}
                {remote && selected.device && (
                  <IconButton
                    title={t('session:elsewhere.hide')}
                    onClick={() => setAwayBar(selected.device!.id, false)}
                  >
                    <X />
                  </IconButton>
                )}
              </div>
            )}
            {browser && selected && away && !remote && (
              <div className="elsewhere-bar" role="status">
                <Laptop />
                <p>
                  {t('session:elsewhere.notConnected', {
                    device: selected.device
                      ? deviceName(t, selected.device, state.serverDeviceId)
                      : t('nav:unknownDevice'),
                  })}
                </p>
              </div>
            )}
            {nativeMode && selected && !isArchived && !selected.activeRun && (!away || remote) && (
              <IdleReminder
                events={events}
                settings={state.compaction}
                canCompact={canCompact && !controlsDisabled}
                compact={() => {
                  void compact();
                }}
                startFresh={() => {
                  if (onThis(selected)) void createInProject(selected.projectPath);
                  else void newSession();
                }}
              />
            )}
            {selected && away && !remote && queuePanel && (
              <div className="composer-area">{queuePanel}</div>
            )}
            {selected && isArchived && (
              <div className="composer-area">
                <div className="archived-gate" role="status">
                  <Lock />
                  <div>
                    <strong>{t('session:archive.locked')}</strong>
                    <small>
                      {t('session:archive.time', {
                        at: new Date(selected.archivedAt!),
                        formatParams: { at: { dateStyle: 'medium', timeStyle: 'short' } },
                      })}
                    </small>
                  </div>
                  <button
                    type="button"
                    className="button primary"
                    disabled={!connected || busy}
                    onClick={() => archiveSession(selected)}
                  >
                    {t('session:archive.continue')}
                  </button>
                </div>
              </div>
            )}
            {selected && !isArchived && (!away || remote) && (
              <Composer
                input={messageBox}
                here={
                  state.devices.find((device) => device.id === state.device?.id) ??
                  state.device ??
                  undefined
                }
                openAccount={() => open('settings', 'account')}
                syncInstructions={selectedSync ? () => setSyncing(selectedSync) : undefined}
                session={selected}
                projectName={projectIn(selected) ? projectName(projectIn(selected)!) : null}
                elsewhere={
                  remote && awayBarClosed && selected.device
                    ? {
                        name: deviceName(t, selected.device, state.serverDeviceId),
                        show: () => setAwayBar(selected.device!.id, true),
                      }
                    : undefined
                }
                chooseProject={
                  controlsDisabled || away
                    ? undefined
                    : (position) => setMenu({ kind: 'move', sessionId: selected.id, ...position })
                }
                drafts={drafts}
                native={nativeMode}
                connected={connected}
                busy={busy}
                refreshing={refreshing}
                canRefreshModels={!state.sessions.some((session) => session.activeRun)}
                ownsRun={ownsRun}
                notice={lostNotice}
                sendingOff={sendingOff}
                controlsDisabled={controlsDisabled}
                slashOpen={slashOpen}
                setSlashOpen={setSlashOpen}
                canCompact={compactable}
                scenario={scenario}
                setScenario={setScenario}
                capabilities={capabilities}
                nativeSession={nativeSession}
                metrics={metrics}
                quota={quota}
                apiKey={apiKeyUsed}
                tasks={tasks}
                queueKey={prefs.shortcuts.enabled ? keyFor(prefs, 'queueSend') : ''}
                enterQueues={prefs.enterQueues}
                enqueue={(text) => void send(text, true)}
                terminalControl={terminalInComposer && terminalControl}
                queuePanel={queuePanel}
                pending={pending.length > 0}
                takeBack={inputDisabled || !ownsRun ? undefined : takeBack}
                send={(text) => {
                  void send(text);
                }}
                resume={
                  !selected.activeRun && !inputDisabled && (stopped || queue?.paused)
                    ? resume
                    : undefined
                }
                compact={() => {
                  void compact();
                }}
                refresh={refreshSession}
                configure={configure}
                stop={stopRun}
                runningBg={selectedRunningBg}
                onOpenBg={(entries, anchor) => {
                  if (entries.length === 1) {
                    openBgService({
                      deviceId: entries[0]!.deviceId,
                      name: entries[0]!.service.name,
                    });
                  } else {
                    setMenu({ kind: 'bgSession', entries, ...anchor });
                  }
                }}
              />
            )}
            {/* Of any computer's session, worked on from here or only read. */}
            {selected && (
              <SessionBar
                client={client}
                sessionId={selected.id}
                refresh={turnReports}
                metrics={metrics}
                native={nativeMode}
              />
            )}
          </main>
          {sidePanelOpen && (
            <aside
              className={`file-column ${webShown ? 'web-open' : shownView === 'new' ? 'new-open' : ''}`}
              aria-label={t(
                !hasFiles
                  ? 'files:bg.title'
                  : (
                      {
                        files: 'session:files.title',
                        web: 'browser:title',
                        bg: 'files:bg.title',
                        new: 'files:side.newTab',
                      } as const
                    )[shownView],
              )}
            >
              {!filesPage && (
                <div
                  className="file-resizer"
                  role="separator"
                  aria-orientation="vertical"
                  aria-label={t('session:files.resize')}
                  onPointerDown={resizeFiles}
                />
              )}
              {hasFiles && (
                <SideTabs
                  view={shownView}
                  show={setSideView}
                  web={!!web}
                  bgCount={runningBgCount}
                  layout={filesPage ? 'page' : filesShownWidth < 620 ? 'narrow' : 'wide'}
                  setPage={setFilesPage}
                  close={toggleFiles}
                />
              )}
              {hasFiles ? (
                <FilePanel
                  places={filesPlaces}
                  start={filesStart}
                  sessionKey={selected?.id ?? ''}
                  info={state.files}
                  layout={filesPage ? 'page' : filesShownWidth < 620 ? 'narrow' : 'wide'}
                  noticeKey={window.desktop?.boot.connection ?? ''}
                  project={selected && onThis(selected) ? selected.projectPath : null}
                  working={!!selected && runWorking(selected.activeRun)}
                  ask={canAsk ? askFile : undefined}
                  request={filesRequest}
                  aliasOf={nativeLabels(state.projects, state.sessions)}
                  sessionFolders={serverFolders(selectedForFiles ?? undefined, state.files)}
                  bg={{
                    client,
                    devices: state.devices,
                    sessions: state.sessions,
                    hereId: state.device?.id,
                    connected,
                    open: shownView === 'bg',
                    request: bgRequest,
                  }}
                  typeAt={filesTypeAt}
                />
              ) : (
                <BgTasksSidePanel
                  client={client}
                  devices={state.devices}
                  sessions={state.sessions}
                  hereId={state.device?.id}
                  connected={connected}
                  canManage={!browser}
                  layout={filesPage ? 'page' : filesShownWidth < 620 ? 'narrow' : 'wide'}
                  setPage={setFilesPage}
                  close={toggleFiles}
                  request={bgRequest}
                />
              )}
              {webShown && (
                <BrowserPanel
                  layout={filesPage ? 'page' : filesShownWidth < 620 ? 'narrow' : 'wide'}
                  onPick={pickForClaude}
                  opening={webOpening}
                  opened={webOpened}
                  openSettings={() => open('settings', 'browser')}
                  suggest={
                    selected && !isArchived ? (text) => setDraft(selected.id, text) : undefined
                  }
                />
              )}
              {hasFiles && shownView === 'new' && (
                <NewTabPage
                  show={setSideView}
                  web={!!web}
                  filesDetail={
                    selected && onThis(selected) && selected.projectPath
                      ? (selected.projectPath.split(/[\\/]/).filter(Boolean).pop() ?? '')
                      : (filesPlaces[0]?.label ?? '')
                  }
                  bgCount={runningBgCount}
                  openWeb={(input) => {
                    void browserCall('open', input);
                    setSideView('web');
                  }}
                  openPath={(path) => showInFiles('local', path)}
                  openFile={(placeId, path) => {
                    setSideView('files');
                    setFilesRequest({ place: placeId, path, at: Date.now() });
                  }}
                  placeLabel={(placeId) => filesPlaces.find((entry) => entry.id === placeId)?.label}
                />
              )}
            </aside>
          )}
        </>
      )}
      {foundOn && (
        <Menu
          label={t('session:files.foundOn')}
          heading={t('session:files.foundOn')}
          x={foundOn.x}
          y={foundOn.y}
          onClose={() => setFoundOn(null)}
          items={foundOn.items}
        />
      )}
      {menu && openMenu && (
        <Menu
          // One menu may give way to another in the same place, which is then laid out anew.
          key={menu.kind}
          label={openMenu.label}
          x={menu.x}
          y={menu.y}
          above={menu.above}
          onClose={closeMenu}
          items={openMenu.items}
        />
      )}
      {repointProject && (
        <AddProjectDialog
          title={t('session:project.changeFolderTitle')}
          action={t('session:project.change')}
          busy={busy}
          connected={connected}
          error={actionError}
          close={() => setRepointProject(null)}
          add={(written) => {
            void act(async () => {
              if (!written) return;
              const path = (await window.desktop?.asOnDisk(written)) ?? written;
              await repoint(repointProject, path);
              setRepointProject(null);
            });
          }}
        />
      )}
      {createOpen && (
        <AddProjectDialog
          busy={busy}
          connected={connected}
          error={actionError}
          close={() => setCreateOpen(false)}
          add={(written) => {
            void act(async () => {
              if (!written) return;
              const path = (await window.desktop?.asOnDisk(written)) ?? written;
              await client.request({ type: 'project.add', path });
              setCreateOpen(false);
            });
          }}
        />
      )}
      {deleteSession && (
        <DeleteSessionDialog
          session={deleteSession}
          native={nativeMode}
          busy={busy}
          connected={connected}
          error={actionError}
          close={() => setDeleteSession(null)}
          confirm={() => {
            void act(async () => {
              await client.request({ type: 'session.delete', sessionId: deleteSession.id });
              setDraft(deleteSession.id, '');
              // A plain session's directory goes with it when the session left nothing there.
              if (onThis(deleteSession) && !projectIn(deleteSession))
                void window.desktop?.removeWorkspace(deleteSession.projectPath);
              setDeleteSession(null);
            });
          }}
        />
      )}
      {renameDevice && (
        <RenameDeviceDialog
          client={client}
          device={renameDevice}
          close={() => setRenameDevice(null)}
        />
      )}
      {renameProject && (
        <RenameProjectDialog
          path={renameProject.path}
          name={renameProject.name ?? ''}
          busy={busy}
          connected={connected}
          error={actionError}
          close={() => setRenameProject(null)}
          rename={(name) => {
            void act(async () => {
              await client.request({
                type: 'project.rename',
                deviceId: renameProject.device.id,
                path: renameProject.path,
                name,
              });
              setRenameProject(null);
            });
          }}
        />
      )}
      {renameSession && (
        <RenameSessionDialog
          session={renameSession}
          busy={busy}
          connected={connected}
          error={actionError}
          close={() => setRenameSession(null)}
          rename={(title) => {
            void act(async () => {
              await client.request({ type: 'session.rename', sessionId: renameSession.id, title });
              setRenameSession(null);
            });
          }}
        />
      )}
      {exporting && (
        <ExportDialog
          session={exporting}
          save={(options) => act(() => exportSession(client, exporting, options).then(() => {}))}
          close={() => setExporting(null)}
        />
      )}
      {ccdtNeeded && (
        <CcdtDialog
          installed={ccdtNeeded.installed}
          version={version}
          close={() => setCcdtNeeded(null)}
        />
      )}
      {notesDialog}
      {upgradeError && (
        <Modal title={t('connection:clientUpgrade.failed')} onClose={() => setUpgradeError(null)}>
          <p className="error-text" role="alert">
            {upgradeError}
          </p>
        </Modal>
      )}
      {shownMemory && (
        <ProjectMemoryDialog
          project={shownMemory}
          projects={state.projects}
          serverDeviceId={state.serverDeviceId}
          connected={connected}
          busy={busy}
          error={actionError}
          close={() => setMemoryProject(null)}
          link={(to) => {
            void act(async () => {
              await client.request({
                type: 'project.memory.link',
                deviceId: shownMemory.device.id,
                path: shownMemory.path,
                to: { deviceId: to.device.id, path: to.path },
              });
            });
          }}
          unlink={() => {
            void act(async () => {
              await client.request({
                type: 'project.memory.unlink',
                deviceId: shownMemory.device.id,
                path: shownMemory.path,
              });
            });
          }}
          tidy={(prompt) => {
            setMemoryProject(null);
            void tidyMemory(shownMemory, prompt);
          }}
        />
      )}
      {choosingMemory && (
        <SessionMemoryDialog
          session={choosingMemory}
          projects={state.projects}
          serverDeviceId={state.serverDeviceId}
          connected={connected}
          busy={busy}
          error={actionError}
          close={() => setMemorySession(null)}
          choose={(project) => {
            void act(async () => {
              await client.request({
                type: 'session.memory',
                sessionId: choosingMemory.id,
                project: project && { deviceId: project.device.id, path: project.path },
              });
              setMemorySession(null);
            });
          }}
        />
      )}
      {syncing && syncSides && (
        <SyncDialog
          name={syncing.name}
          computerName={syncing.device.name}
          sides={syncSides}
          close={() => setSyncing(null)}
        />
      )}
      {state.setupToken && (
        <SetupTokenDialog
          result={state.setupToken}
          close={() => client.update({ setupToken: null })}
        />
      )}
      {state.forwardRequest && <ForwardRequestDialog client={client} url={form.url} />}
    </div>
  );
}
