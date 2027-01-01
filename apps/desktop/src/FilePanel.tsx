import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type {
  ClipboardEvent,
  DragEvent,
  KeyboardEvent as ReactKeyboardEvent,
  MouseEvent as ReactMouseEvent,
  ReactNode,
} from 'react';
import { Tree } from 'react-arborist';
import type { NodeRendererProps, TreeApi } from 'react-arborist';
import {
  AlertCircle,
  ArrowUp,
  Brain,
  Check,
  ChevronDown,
  ChevronRight,
  ClipboardPaste,
  Copy,
  Download,
  Expand,
  Files,
  FolderCode,
  FolderOpen,
  FolderPlus,
  FolderSearch,
  HardDrive,
  LoaderCircle,
  Pencil,
  RefreshCw,
  Search,
  ServerOff,
  ShieldAlert,
  SquareArrowOutUpRight,
  TextCursorInput,
  Trash2,
  Upload,
  X,
  PanelRight,
  Scissors,
} from 'lucide-react';
import type { Session } from '@cc-desk-tunnel/protocol';
import './file-panel.css';
import { BgTasksPane } from './BgTasksPane.tsx';
import type { BgServiceTarget } from './bgTasks.ts';
import type { ConnectedDevice, ProxyClient } from './client.ts';
import { copyText } from './copy.tsx';
import FileHeader from './FileHeader.tsx';
import { iconOf, placeIcon } from './fileIcons.tsx';
import {
  baseName,
  duplicateName,
  sameDisk,
  transferRoots,
  crumbs,
  formatSize,
  formatTime,
  isDirectory,
  isDrives,
  joinPath,
  parentOf,
  pathFromTyped,
  typedPath,
  within,
} from './files.ts';
import type { FileEntry, FilePlace, FilesInfo } from './files.ts';
import FileTabs from './FileTabs.tsx';
import { tabKey } from './fileViewer.ts';
import type { FilePassage } from './fileViewer.ts';
import FileViewerBody from './FileViewerBody.tsx';
import { useT } from './i18n.ts';
import { setLayout, useLayout } from './layout.ts';
import { noteRecentFile } from './recentFiles.ts';
import { followLink } from './linkActions.ts';
import { isMac } from './platform.ts';
import { IconButton, Menu, Modal } from './ui.tsx';
import type { MenuItem, MenuPosition } from './ui.tsx';
import { showsCode, useFileTabs } from './useFileTabs.ts';

// The file panel: the files of this computer, of the service and of the user's other connected computers, in a
// tree with a tabbed viewer beside it, and what is copied between them. Everything is done by the desktop's main
// process (window.desktop.files, see electron/files.mjs): this computer's files directly, the others over SFTP.

type Node = { id: string; name: string; entry: FileEntry; children?: Node[] };
type Folder = { entries?: FileEntry[]; error?: string };
type Transfer = {
  id: string;
  label: string;
  request: Parameters<NonNullable<Window['desktop']>['files']['transfer']>[1];
  done: number;
  total: number;
  state: 'running' | 'done' | 'failed' | 'cancelled';
  error?: string;
};
type Ask =
  | { kind: 'name'; title: string; value: string; resolve: (value: string | null) => void }
  | { kind: 'confirm'; title: string; text: string; resolve: (value: boolean) => void }
  | {
      kind: 'conflict';
      names: string[];
      resolve: (value: 'replace' | 'skip' | 'resume' | null) => void;
    };
export type PanelLayout = 'narrow' | 'wide' | 'page';

const api = () => window.desktop!.files;
const KEEP_DONE_MS = 6000;
// Files of another computer copied to the clipboard are fetched to this one first, up to this size.
const CLIP_FETCH_LIMIT = 200 * 1024 * 1024;
const WRAP_STORAGE_KEY = 'files:wordWrap';

const sorted = (entries: FileEntry[]) =>
  [...entries].sort(
    (a, b) =>
      Number(isDirectory(b)) - Number(isDirectory(a)) ||
      a.name.localeCompare(b.name, 'zh-CN', { numeric: true, sensitivity: 'base' }),
  );

const foldPath = (style: FilePlace['style'], path: string) =>
  style === 'windows' ? path.toLowerCase() : path;

const samePath = (style: FilePlace['style'], left: string | null, right: string | null) =>
  left !== null && right !== null && foldPath(style, left) === foldPath(style, right);

type TreeRowContextValue = {
  style: FilePlace['style'];
  placeKind: FilePlace['kind'];
  // The tree is the list of a Windows computer's drives.
  drives: boolean;
  // The entries picked, and those cut, by foldPath(); the folder a drag is over.
  picked: ReadonlySet<string>;
  cut: ReadonlySet<string>;
  dropAt: string | null;
  viewerVisible: boolean;
  changed: Map<string, string>;
  folders: Record<string, Folder>;
  openTabPaths: Map<string, 'active' | 'open'>;
  aliasMark: (name: string) => ReactNode;
  onDragEntry: (event: DragEvent, path: string) => void;
  onDragOverFolder: (event: DragEvent, directory: string) => void;
  onDragLeaveFolder: (directory: string) => void;
  onDropOnFolder: (event: DragEvent, directory: string) => void;
  onSelectFolder: (directory: string) => void;
  // A click with Ctrl (⌘) or Shift adds to what is picked; true where it did.
  onPickMore: (event: ReactMouseEvent, path: string) => boolean;
  onPinFile: (path: string) => void;
  onContextMenu: (event: ReactMouseEvent, path: string, directory: boolean) => void;
};

const TreeRowContext = createContext<TreeRowContextValue | null>(null);
let nextFindFocusSeq = 0;
// The keys that move through the entries; the tree moves its focus itself.
const moveKeys = new Set(['ArrowUp', 'ArrowDown', 'Home', 'End', 'PageUp', 'PageDown']);
// What a drag of the panel's own entries carries where it is no drag of the system's: the place they are on.
const PANEL_DRAG = 'application/x-cc-desk-tunnel-entries';
// Whether entries dropped in a folder move there, as Explorer decides: Ctrl copies and Shift moves (on macOS, as the
// Finder does, Option copies and ⌘ moves); otherwise they move on one disk of one computer, and are copied to
// another disk or another computer.
function dragMoves(
  keys: { ctrlKey: boolean; shiftKey: boolean; altKey: boolean; metaKey: boolean },
  from: { place: string; paths: string[] },
  to: FilePlace,
  dir: string,
) {
  if (from.place !== to.id || (isMac ? keys.altKey : keys.ctrlKey)) return false;
  return (isMac ? keys.metaKey : keys.shiftKey) || sameDisk(to, from.paths, dir);
}

function TreeRow({ node, style: position }: NodeRendererProps<Node>) {
  const ctx = useContext(TreeRowContext)!;
  const directory = isDirectory(node.data.entry);
  const lookupKey = foldPath(ctx.style, node.id);
  const status = ctx.placeKind === 'local' ? ctx.changed.get(lookupKey) : undefined;
  const folder = ctx.folders[node.id];
  const rawMark = ctx.openTabPaths.get(lookupKey);
  const tabMark = rawMark === 'active' && !ctx.viewerVisible ? 'open' : rawMark;
  const isSelected = ctx.picked.has(lookupKey);
  const indentPx = Number.parseFloat(String(position.paddingLeft ?? 0)) || 0;
  return (
    <div
      style={{
        ...position,
        height: '24px',
        marginTop: '1px',
        paddingLeft: `${indentPx + 6}px`,
      }}
      className={[
        'file-row',
        isSelected ? 'selected' : '',
        ctx.cut.has(lookupKey) ? 'cut' : '',
        directory && ctx.dropAt === lookupKey ? 'drop-target' : '',
        tabMark === 'active' ? 'active-tab' : tabMark === 'open' ? 'open-tab' : '',
        node.isFocused ? 'focused' : '',
      ]
        .filter(Boolean)
        .join(' ')}
      draggable={!ctx.drives}
      title={node.id}
      onDragStart={(event) => ctx.onDragEntry(event, node.id)}
      onDragOver={(event) => directory && ctx.onDragOverFolder(event, node.id)}
      onDragLeave={() => directory && ctx.onDragLeaveFolder(node.id)}
      onDrop={(event) => directory && ctx.onDropOnFolder(event, node.id)}
      onClick={(event) => {
        if (ctx.onPickMore(event, node.id)) {
          event.stopPropagation();
          node.focus();
        } else if (directory) {
          event.stopPropagation();
          node.toggle();
          node.focus();
          ctx.onSelectFolder(node.id);
        } else if (event.detail > 1) {
          event.stopPropagation();
        }
      }}
      onDoubleClick={() => {
        if (!directory) ctx.onPinFile(node.id);
      }}
      onContextMenu={(event) => ctx.onContextMenu(event, node.id, directory)}
    >
      {node.level > 0 &&
        Array.from({ length: node.level }, (_, depth) => (
          <span
            key={depth}
            className="file-indent-guide"
            style={{ left: `${13 + depth * 16}px` }}
            aria-hidden="true"
          />
        ))}
      {directory ? (
        node.isOpen ? (
          <ChevronDown className="file-chevron" />
        ) : (
          <ChevronRight className="file-chevron" />
        )
      ) : (
        <span className="file-chevron" />
      )}
      {ctx.drives && node.level === 0 ? (
        <HardDrive className="file-icon folder" />
      ) : (
        iconOf(node.data.name, directory, node.isOpen)
      )}
      <span className="file-name">{node.data.name}</span>
      {directory && ctx.aliasMark(node.data.name)}
      {directory && node.isOpen && folder?.error && (
        <small className="file-error">{folder.error}</small>
      )}
      {tabMark === 'open' && !status && <span className="file-open-dot" aria-hidden="true" />}
      {tabMark === 'active' && !isSelected && !status && (
        <span className="file-open-dot active" aria-hidden="true" />
      )}
      {status && (
        <span className={`file-status status-${status === '?' ? 'new' : status}`}>
          {status === '?' ? 'U' : status}
        </span>
      )}
    </div>
  );
}

export default function FilePanel({
  places,
  start,
  sessionKey,
  info,
  layout,
  noticeKey,
  project,
  working,
  ask: askFile,
  request,
  aliasOf,
  sessionFolders,
  bg,
  typeAt,
}: {
  places: FilePlace[];
  start: (place: FilePlace) => string | null;
  sessionKey: string;
  info: FilesInfo | null;
  layout: PanelLayout;
  noticeKey: string;
  project: string | null;
  // Whether Claude is at work in the session: what it changed is read again when it stops.
  working: boolean;
  // Puts what is selected in a file in the message being written; absent where there is none to put them in.
  ask?: (placeId: string, path: string, passage: FilePassage) => void;
  request?: { place: string; path: string; line?: number; endLine?: number; at: number } | null;
  aliasOf: (name: string) => string | undefined;
  sessionFolders?: { work: string; records: string } | null;
  bg?: {
    client: ProxyClient;
    devices: readonly ConnectedDevice[];
    sessions: readonly Session[];
    hereId?: string | null;
    connected: boolean;
    // Whether the panel shows them (SideTabs.tsx); the files stay as they were beneath.
    open: boolean;
    request?: (BgServiceTarget & { at: number }) | null;
  };
  // A time the help asked for the path to be typed in: the bar becomes a box once for each.
  typeAt?: number;
}) {
  const t = useT();
  const [placeId, setPlaceId] = useState(() => places.find((place) => start(place))?.id ?? 'local');
  const place = places.find((entry) => entry.id === placeId) ?? places[0]!;
  const style = place.style;
  const styleOf = useCallback(
    (targetPlaceId: string) =>
      places.find((entry) => entry.id === targetPlaceId)?.style ??
      (targetPlaceId === 'local' ? places[0]!.style : 'posix'),
    [places],
  );
  const alias = useCallback(
    (name: string) => (place.kind === 'server' ? aliasOf(name) : undefined),
    [aliasOf, place.kind],
  );
  const aliasMark = useCallback(
    (name: string) => {
      const label = alias(name);
      return label && <small className="file-alias">{label}</small>;
    },
    [alias],
  );

  const [root, setRoot] = useState<string | null>(null);
  const [folders, setFolders] = useState<Record<string, Folder>>({});
  // What is picked, as in a file manager: one entry, or more with Ctrl (⌘) and Shift. The last picked is the one the
  // keys, the menu and the preview follow; `anchor` is where a Shift range starts.
  const [picked, setPicked] = useState<string[]>([]);
  const anchor = useRef<string | null>(null);
  const selected = picked.at(-1) ?? null;
  const setSelected = useCallback((path: string | null) => {
    anchor.current = path;
    setPicked(path === null ? [] : [path]);
  }, []);
  const pickedKeys = useMemo(
    () => new Set(picked.map((path) => foldPath(style, path))),
    [picked, style],
  );
  // A click with Ctrl (⌘) adds the entry or takes it away again; with Shift it picks the run from the anchor, in the
  // order `shown` gives. A plain click is left to the caller.
  const pickMore = useCallback(
    (
      event: { ctrlKey: boolean; metaKey: boolean; shiftKey: boolean },
      path: string,
      shown: () => string[],
    ) => {
      if (event.shiftKey && anchor.current) {
        const order = shown();
        const from = order.findIndex((item) => samePath(style, item, anchor.current));
        const to = order.findIndex((item) => samePath(style, item, path));
        if (from < 0 || to < 0) return false;
        const run = order.slice(Math.min(from, to), Math.max(from, to) + 1);
        setPicked([...run.filter((item) => !samePath(style, item, path)), path]);
        return true;
      }
      if (isMac ? event.metaKey : event.ctrlKey) {
        anchor.current = path;
        setPicked((all) =>
          all.some((item) => samePath(style, item, path))
            ? all.filter((item) => !samePath(style, item, path))
            : [...all, path],
        );
        return true;
      }
      return false;
    },
    [style],
  );
  const [current, setCurrent] = useState<string | null>(null);

  const {
    tabsState,
    activeTab,
    activeContent,
    contents,
    openFileTab,
    loadTabContent,
    selectTab,
    pinOpenTab,
    patchOpenTab,
    closeOpenTab,
    closeOthers,
    closeRight,
    renameOpenTabs,
    removeOpenTabs,
  } = useFileTabs(sessionKey, styleOf);

  const [narrowViewing, setNarrowViewing] = useState(false);
  const [wordWrap, setWordWrap] = useState(() => localStorage.getItem(WRAP_STORAGE_KEY) !== 'off');
  const [findOpen, setFindOpen] = useState(false);
  const [findFocusAt, setFindFocusAt] = useState(0);
  const [gotoSignal, setGotoSignal] = useState(0);

  const [filter, setFilter] = useState('');
  const [transfers, setTransfers] = useState<Transfer[]>([]);
  // The panel's own copy, or its cut: pasted, a cut moves the entries as a drag on one disk does.
  const [clipboard, setClipboard] = useState<{
    place: string;
    paths: string[];
    cut?: boolean;
  } | null>(null);
  const cutKeys = useMemo(
    () =>
      new Set(
        clipboard?.cut && clipboard.place === place.id
          ? clipboard.paths.map((path) => foldPath(style, path))
          : [],
      ),
    [clipboard, place.id, style],
  );
  const [menu, setMenu] = useState<
    (MenuPosition & { heading?: string; items: MenuItem[]; fromSplit?: boolean }) | null
  >(null);
  const [ask, setAsk] = useState<Ask | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  // A copy to the system clipboard that went through, said for a moment.
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), KEEP_DONE_MS);
    return () => clearTimeout(timer);
  }, [copied]);
  const [changes, setChanges] = useState<{ path: string; status: string }[] | null>(null);
  const [noticeClosed, setNoticeClosed] = useState(
    () => localStorage.getItem(`files-notice:${noticeKey}`) === 'closed',
  );
  const [crumbScrolled, setCrumbScrolled] = useState(false);
  // The path being typed in the bar, with why the last one could not be gone to.
  const [typing, setTyping] = useState<{ value: string; error?: string } | null>(null);
  const typingAt = useRef(0);
  const crumbBar = useRef<HTMLElement>(null);
  const focusTypeButton = useCallback(
    () =>
      requestAnimationFrame(() =>
        crumbBar.current?.querySelector<HTMLButtonElement>('.file-path-open')?.focus(),
      ),
    [],
  );

  const generation = useRef(0);
  const treeRef = useRef<TreeApi<Node> | null>(null);
  const loadedScopeRef = useRef<{ sessionKey: string; placeId: string } | null>(null);
  // The scope the initial folder was opened for, and the session's folder there as known then.
  const handledScopeRef = useRef<{
    sessionKey: string;
    placeId: string;
    target: string | null;
  } | null>(null);
  // Where the panel went by itself, without a folder asked for; null once the user went elsewhere.
  const autoRoot = useRef<string | null>(null);
  const handledRequestAtRef = useRef<number | null>(null);
  const sessionKeyRef = useRef(sessionKey);

  useEffect(() => {
    if (sessionKeyRef.current === sessionKey) return;
    sessionKeyRef.current = sessionKey;
    setNarrowViewing(false);
    setFindOpen(false);
  }, [sessionKey]);

  // Switches place and drops stale tree state immediately so cross-place reveals never read the previous place's root.
  const switchPlace = useCallback(
    (nextPlaceId: string) => {
      if (nextPlaceId === placeId) return;
      generation.current++;
      loadedScopeRef.current = null;
      setPlaceId(nextPlaceId);
      setRoot(null);
      setFolders({});
      setCurrent(null);
      setSelected(null);
      setMessage(null);
      setTyping(null);
    },
    [placeId],
  );

  // Aligns tree selection when activating a tab on the current place.
  useEffect(() => {
    if (activeTab && activeTab.place === place.id) {
      setSelected(activeTab.path);
    }
  }, [activeTab?.key, activeTab?.path, activeTab?.place, place.id]);

  const load = useCallback(
    async (directory: string, targetPlaceId = place.id) => {
      const at = generation.current;
      try {
        const entries = await api().list(targetPlaceId, directory);
        if (at === generation.current) setFolders((all) => ({ ...all, [directory]: { entries } }));
      } catch (error) {
        if (at === generation.current)
          setFolders((all) => ({ ...all, [directory]: { error: (error as Error).message } }));
      }
    },
    [place.id],
  );

  const go = useCallback(
    async (directory?: string | null) => {
      const at = ++generation.current;
      loadedScopeRef.current = null;
      setFolders({});
      setSelected(null);
      setMessage(null);
      if (place.kind === 'server' && info && !info.server) {
        setRoot(null);
        return;
      }
      let where = directory ?? start(place);
      if (!where)
        try {
          where = await api().home(place.id);
        } catch (error) {
          if (at !== generation.current) return;
          setRoot(null);
          setMessage((error as Error).message);
          return;
        }
      // Gone elsewhere while the home folder was asked for.
      if (at !== generation.current) return;
      loadedScopeRef.current = { sessionKey, placeId: place.id };
      autoRoot.current = directory ? null : where;
      setRoot(where);
      setCurrent(where);
      void load(where);
    },
    [info, load, place, sessionKey, start],
  );

  const openFile = useCallback(
    (
      path: string,
      options: {
        targetPlace?: string;
        pin?: boolean;
        line?: number;
        endLine?: number;
        at?: number;
        compare?: boolean;
      } = {},
    ) => {
      const targetPlace = options.targetPlace ?? place.id;
      const targetStyle = styleOf(targetPlace);
      if (targetPlace === place.id) {
        setSelected(path);
        setCurrent(parentOf(targetStyle, path));
      }
      openFileTab(targetPlace, path, options);
      noteRecentFile(targetPlace, path);
      setNarrowViewing(true);
    },
    [openFileTab, place.id, styleOf],
  );

  const expandInCurrentTree = useCallback(
    async (baseRoot: string, targetPath: string, isFile: boolean) => {
      const folderTarget = isFile ? parentOf(style, targetPath) : targetPath;
      const chain: string[] = [];
      for (let cursor = folderTarget; within(style, cursor, baseRoot);) {
        chain.unshift(cursor);
        if (samePath(style, cursor, baseRoot)) break;
        const up = parentOf(style, cursor);
        if (up === cursor) break;
        cursor = up;
      }
      await Promise.all(
        chain.map((dir) => (folders[dir]?.entries ? Promise.resolve() : load(dir))),
      );
      setCurrent(folderTarget);
      setSelected(targetPath);
      requestAnimationFrame(() => {
        for (const dir of chain) {
          if (!samePath(style, dir, baseRoot)) treeRef.current?.open(dir);
        }
        treeRef.current?.openParents(targetPath);
        void treeRef.current?.scrollTo(targetPath, 'smart');
      });
    },
    [folders, load, style],
  );

  async function openFolder(path: string, missing: string) {
    try {
      await api().stat(place.id, path);
    } catch {
      setMessage(missing);
      return;
    }
    await go(path);
  }

  const pending = useRef<{
    place: string;
    path: string;
    line?: number;
    endLine?: number;
    at?: number;
    folderOnly?: boolean;
  } | null>(null);

  const reveal = useCallback(
    async (path: string, line?: number, endLine?: number, at?: number, folderOnly = false) => {
      let directory = true;
      try {
        directory = (await api().stat(place.id, path)).kind === 'directory';
      } catch (error) {
        setMessage((error as Error).message);
        return;
      }
      const scopeMatches =
        loadedScopeRef.current?.sessionKey === sessionKey &&
        loadedScopeRef.current?.placeId === place.id;
      const validRoot = scopeMatches ? root : null;

      if (directory || folderOnly) {
        setNarrowViewing(false);
        const targetFolder = directory ? path : parentOf(style, path);
        if (validRoot && within(style, path, validRoot) && !samePath(style, validRoot, path)) {
          await expandInCurrentTree(validRoot, path, !directory);
        } else {
          await go(targetFolder);
          setSelected(path);
        }
        return;
      }
      const preferredRoot = validRoot && within(style, path, validRoot) ? validRoot : start(place);
      if (preferredRoot && within(style, path, preferredRoot)) {
        if (!validRoot || !samePath(style, validRoot, preferredRoot)) await go(preferredRoot);
        await expandInCurrentTree(preferredRoot, path, true);
      } else {
        await go(parentOf(style, path));
      }
      openFile(path, { targetPlace: place.id, pin: false, line, endLine, at });
    },
    [expandInCurrentTree, go, openFile, place, root, sessionKey, start, style],
  );

  const revealInTree = useCallback(
    (targetPlaceId: string, targetPath: string, folderOnly: boolean) => {
      if (targetPlaceId !== placeId) {
        pending.current = { place: targetPlaceId, path: targetPath, folderOnly };
        switchPlace(targetPlaceId);
        return;
      }
      void reveal(targetPath, undefined, undefined, undefined, folderOnly);
    },
    [placeId, reveal, switchPlace],
  );

  // Goes where the bar's box says: into a folder, or to a file in its folder, opened. What cannot be gone to says why
  // under the box and stays in it. The folder is read before it is gone to: the service's protected folders can be
  // looked at but not read.
  const goTyped = useCallback(
    async (value: string) => {
      const at = ++typingAt.current;
      const path = pathFromTyped(place, value);
      const fail = (error: string) => at === typingAt.current && setTyping({ value, error });
      if (path === null)
        return fail(t(place.drives ? 'files:pathBox.wholeWindows' : 'files:pathBox.whole'));
      try {
        const directory =
          isDrives(place, path) || (await api().stat(place.id, path)).kind === 'directory';
        if (directory) await api().list(place.id, path);
        if (at !== typingAt.current) return;
        setTyping(null);
        if (directory) await go(path);
        else await reveal(path);
        focusTypeButton();
      } catch (error) {
        fail((error as Error).message);
      }
    },
    [focusTypeButton, go, place, reveal, t],
  );
  const startTyping = useCallback(() => {
    if (!root) return;
    typingAt.current++;
    setTyping({ value: typedPath(place, root) });
  }, [place, root]);
  const handledTypeAt = useRef(typeAt);
  useEffect(() => {
    if (!typeAt || handledTypeAt.current === typeAt || !root) return;
    handledTypeAt.current = typeAt;
    startTyping();
  }, [root, startTyping, typeAt]);

  // Handles conversation path-link requests once per unique `request.at`.
  useEffect(() => {
    if (!request || handledRequestAtRef.current === request.at) return;
    handledRequestAtRef.current = request.at;
    if (request.place !== placeId) {
      pending.current = {
        place: request.place,
        path: request.path,
        line: request.line,
        endLine: request.endLine,
        at: request.at,
      };
      switchPlace(request.place);
    } else if (handledScopeRef.current) {
      void reveal(request.path, request.line, request.endLine, request.at);
    } else {
      pending.current = {
        place: request.place,
        path: request.path,
        line: request.line,
        endLine: request.endLine,
        at: request.at,
      };
    }
  }, [placeId, request, reveal, switchPlace]);

  // Opens the initial folder on mount and whenever `(sessionKey, place.id)` changes. Opened before the session's
  // folder there was known (the computer the session is on, or the service's folders, still to come), the panel went
  // to the home folder: once the folder is known it goes there, unless the user went elsewhere meanwhile.
  useEffect(() => {
    const prev = handledScopeRef.current;
    const target = start(place);
    if (prev && prev.sessionKey === sessionKey && prev.placeId === place.id) {
      if (prev.target !== null || target === null) return;
      handledScopeRef.current = { ...prev, target };
      // Still on its way to the home folder, or there by itself.
      if (root === null || root === autoRoot.current) void go();
      return;
    }
    handledScopeRef.current = { sessionKey, placeId: place.id, target };
    const asked = pending.current;
    if (asked?.place === place.id) {
      pending.current = null;
      void reveal(asked.path, asked.line, asked.endLine, asked.at, asked.folderOnly);
      return;
    }
    void go();
  }, [go, place, reveal, root, sessionKey, start]);

  useEffect(() => {
    if (place.kind !== 'local' || !project) return setChanges(null);
    let live = true;
    void api()
      .changes(project)
      .then((found) => live && setChanges(found));
    return () => {
      live = false;
    };
  }, [place.kind, project, folders, working]);

  // The files open here are read again too.
  const workedIn = useRef<string | null>(null);
  useEffect(() => {
    const ended = !working && workedIn.current === sessionKey;
    workedIn.current = working ? sessionKey : null;
    if (!ended) return;
    for (const tab of tabsState.tabs)
      if (tab.place === 'local' && contents[tab.key]?.shown) void loadTabContent(tab);
  }, [contents, loadTabContent, sessionKey, tabsState.tabs, working]);

  useEffect(
    () =>
      api().onProgress((id, report) =>
        setTransfers((all) =>
          all.map((transfer) =>
            transfer.id === id ? { ...transfer, done: report.done, total: report.total } : transfer,
          ),
        ),
      ),
    [],
  );

  useEffect(() => {
    if (!transfers.some((transfer) => transfer.state === 'done' || transfer.state === 'cancelled'))
      return;
    const timer = setTimeout(
      () =>
        setTransfers((all) =>
          all.filter((transfer) => transfer.state === 'running' || transfer.state === 'failed'),
        ),
      KEEP_DONE_MS,
    );
    return () => clearTimeout(timer);
  }, [transfers]);

  const refresh = useCallback(() => {
    for (const directory of Object.keys(folders)) void load(directory);
    if (activeTab) void loadTabContent(activeTab);
  }, [activeTab, folders, load, loadTabContent]);

  const reloadAround = useCallback(
    (targetPlaceId: string, targetStyle: FilePlace['style'], paths: string[]) => {
      if (targetPlaceId !== place.id) return;
      for (const directory of new Set(paths.map((path) => parentOf(targetStyle, path))))
        void load(directory, targetPlaceId);
    },
    [load, place.id],
  );

  const askFor = <T,>(requestAsk: (resolve: (value: T) => void) => Ask) =>
    new Promise<T>((resolve) =>
      setAsk(
        requestAsk((value) => {
          setAsk(null);
          resolve(value);
        }),
      ),
    );

  const run = useCallback(
    ({ label, request: transferRequest }: Pick<Transfer, 'label' | 'request'>) => {
      const id = crypto.randomUUID();
      setTransfers((all) => [
        ...all,
        { id, label, request: transferRequest, done: 0, total: 0, state: 'running' },
      ]);
      const finish = (change: Partial<Transfer>) =>
        setTransfers((all) =>
          all.map((transfer) => (transfer.id === id ? { ...transfer, ...change } : transfer)),
        );
      // Whether it went through, for what waits on it.
      return api()
        .transfer(id, transferRequest)
        .then(
          (result) => {
            if (result.cancelled) {
              finish({ state: 'cancelled' });
              return false;
            }
            finish({ state: 'done', done: result.bytes, total: result.bytes });
            if (transferRequest.to.target === place.id) void load(transferRequest.to.dir);
            return true;
          },
          (error: Error) => {
            finish({ state: 'failed', error: error.message });
            return false;
          },
        );
    },
    [load, place.id],
  );

  const copy = useCallback(
    async (from: { place: string; paths: string[] }, to: { place: FilePlace; dir: string }) => {
      const source = places.find((p) => p.id === from.place);
      if (!source) return false;
      const roots = transferRoots(source, from.paths);
      const names = roots.map((path) => baseName(source.style, path));
      const duplicate = duplicateName(to.place, names);
      if (duplicate) {
        setMessage(t('files:move.duplicate', { name: duplicate }));
        return false;
      }
      if (
        source.id === to.place.id &&
        roots.some(
          (path) =>
            within(source.style, to.dir, path) ||
            samePath(source.style, parentOf(source.style, path), to.dir),
        )
      ) {
        setMessage(t('files:move.copyInto'));
        return false;
      }
      let conflict: 'replace' | 'skip' | 'resume' | 'exclusive' = 'exclusive';
      try {
        const taken = await api().exists(to.place.id, to.dir, names);
        const clashing = names.filter((_name, index) => taken[index]);
        if (clashing.length) {
          const answer = await askFor<'replace' | 'skip' | 'resume' | null>((resolve) => ({
            kind: 'conflict',
            names: clashing,
            resolve,
          }));
          if (!answer) return false;
          conflict = answer;
        }
      } catch (error) {
        setMessage((error as Error).message);
        return false;
      }
      const fromLabel = places.find((entry) => entry.id === from.place)?.label ?? '';
      return run({
        label: t('files:transfer.label', {
          what: names.length === 1 ? names[0] : t('files:items', { count: names.length }),
          from: fromLabel,
          to: to.place.label,
        }),
        request: {
          from: { target: from.place, paths: roots },
          to: { target: to.place.id, dir: to.dir },
          conflict,
        },
      });
    },
    [places, run, t],
  );

  const act = useCallback(
    async (
      change: () => Promise<unknown>,
      targetPlaceId: string,
      targetStyle: FilePlace['style'],
      around: string[],
    ): Promise<boolean> => {
      let ok = false;
      try {
        await change();
        setMessage(null);
        ok = true;
      } catch (error) {
        setMessage((error as Error).message);
      }
      reloadAround(targetPlaceId, targetStyle, around);
      return ok;
    },
    [reloadAround],
  );

  const makeFolder = useCallback(
    async (directory: string) => {
      const atPlace = place.id;
      const atStyle = style;
      const name = await askFor<string | null>((resolve) => ({
        kind: 'name',
        title: t('files:newFolder'),
        value: '',
        resolve,
      }));
      if (!name) return;
      const created = joinPath(atStyle, directory, name);
      await act(() => api().mkdir(atPlace, created), atPlace, atStyle, [created]);
    },
    [act, place.id, style, t],
  );

  const renameEntry = useCallback(
    async (path: string) => {
      const atSession = sessionKey;
      const atPlace = place.id;
      const atStyle = style;
      const name = await askFor<string | null>((resolve) => ({
        kind: 'name',
        title: t('files:rename'),
        value: baseName(atStyle, path),
        resolve,
      }));
      if (!name || name === baseName(atStyle, path)) return;
      const to = joinPath(atStyle, parentOf(atStyle, path), name);
      const ok = await act(() => api().rename(atPlace, path, to), atPlace, atStyle, [path]);
      if (!ok) return;
      renameOpenTabs(atSession, atStyle, atPlace, path, to);
      if (atSession === sessionKeyRef.current && samePath(atStyle, selected, path)) {
        setSelected(to);
      }
    },
    [act, place.id, renameOpenTabs, selected, sessionKey, style, t],
  );

  const removeEntries = useCallback(
    async (paths: string[]) => {
      const atSession = sessionKey;
      const atPlace = place.id;
      const atStyle = style;
      const atKind = place.kind;
      const yes = await askFor<boolean>((resolve) => ({
        kind: 'confirm',
        title: t('files:delete.title'),
        text:
          paths.length === 1
            ? t(atKind === 'local' ? 'files:delete.one' : 'files:delete.oneRemote', {
                name: baseName(atStyle, paths[0]!),
              })
            : t('files:delete.many', { count: paths.length }),
        resolve,
      }));
      if (!yes) return;
      const ok = await act(() => api().remove(atPlace, paths), atPlace, atStyle, paths);
      if (!ok) return;
      removeOpenTabs(atSession, atStyle, atPlace, paths);
    },
    [act, place.id, place.kind, removeOpenTabs, sessionKey, style, t],
  );

  // Only a successful rename moves an entry. A cross-device copy can be partial,
  // skipped or cancelled, so it must never authorize removal of the originals.
  const moveEntries = useCallback(
    async (placeId: string, paths: string[], dir: string) => {
      const atSession = sessionKey;
      const atStyle = styleOf(placeId);
      const target = places.find((entry) => entry.id === placeId);
      if (!target) return;
      const moving = transferRoots(target, paths).filter(
        (path) => !samePath(atStyle, parentOf(atStyle, path), dir),
      );
      if (!moving.length) return;
      if (!sameDisk(target, moving, dir)) {
        if (await copy({ place: placeId, paths: moving }, { place: target, dir }))
          setMessage(t('files:move.kept'));
        return;
      }
      if (moving.some((path) => within(atStyle, dir, path)))
        return setMessage(t('files:move.into'));
      const names = moving.map((path) => baseName(atStyle, path));
      const duplicate = duplicateName(target, names);
      if (duplicate) return setMessage(t('files:move.duplicate', { name: duplicate }));
      try {
        const taken = await api().exists(placeId, dir, names);
        const clash = names.find((_name, index) => taken[index]);
        if (clash) return setMessage(t('files:move.exists', { name: clash }));
      } catch (error) {
        return setMessage((error as Error).message);
      }
      const targets = names.map((name) => joinPath(atStyle, dir, name));
      // Those the system cannot rename to another of its disks.
      const across: string[] = [];
      const renamed: [string, string][] = [];
      const ok = await act(
        async () => {
          if (placeId === 'local' && moving.length > 1) {
            const results = await api().renameLocal(moving, targets);
            let failed;
            for (const [i, result] of results.entries()) {
              if (result === 'ok') renamed.push([moving[i]!, targets[i]!]);
              else if (result === 'EXDEV') across.push(moving[i]!);
              else failed ??= result;
            }
            if (failed) throw new Error(failed);
            return;
          }
          for (const [index, path] of moving.entries()) {
            try {
              await api().rename(placeId, path, targets[index]!);
              renamed.push([path, targets[index]!]);
            } catch (error) {
              if (!/EXDEV|cross-device|not same device/i.test((error as Error).message))
                throw error;
              across.push(path);
            }
          }
        },
        placeId,
        atStyle,
        [...moving, ...targets],
      );
      for (const [from, to] of renamed) renameOpenTabs(atSession, atStyle, placeId, from, to);
      if (!ok || !across.length) return;
      if (await copy({ place: placeId, paths: across }, { place: target, dir }))
        setMessage(t('files:move.kept'));
    },
    [act, copy, places, renameOpenTabs, sessionKey, styleOf, t],
  );
  // Entries put in a folder by a drag or a paste: moved, or copied. Between computers they are copied.
  const transfer = useCallback(
    (
      from: { place: string; paths: string[] },
      to: { place: FilePlace; dir: string },
      move: boolean,
    ) =>
      move && from.place === to.place.id
        ? moveEntries(from.place, from.paths, to.dir)
        : copy(from, to),
    [copy, moveEntries],
  );

  const upload = useCallback(
    async (directory: string) => {
      const paths = await window.desktop!.chooseFiles();
      if (paths.length) await copy({ place: 'local', paths }, { place, dir: directory });
    },
    [copy, place],
  );

  const downloadFrom = useCallback(
    async (fromPlaceId: string, paths: string[]) => {
      const folder = await api().chooseFolder();
      if (folder) await copy({ place: fromPlaceId, paths }, { place: places[0]!, dir: folder });
    },
    [copy, places],
  );

  // What was last put on the system clipboard from here, as files of this computer: pasted back into the panel, it
  // is copied from where it is, as the panel's own copy.
  const onClipboard = useRef<string[]>([]);
  // Do not act on a previous system cut if the user has copied something else.
  const receipt = useRef<Promise<string> | null>(null);
  const copySequence = useRef(0);
  // Copied files and folders go on the system clipboard too, as files, for a paste in any program. Those of another
  // computer are fetched to this one first. Cut ones of this computer go there marked to be moved, as Explorer marks
  // them; those of another computer are cut in the panel alone.
  const copyOut = useCallback(
    async (paths: string[], cut = false) => {
      const sequence = ++copySequence.current;
      paths = transferRoots(place, paths);
      receipt.current = null;
      onClipboard.current = [];
      setClipboard({ place: place.id, paths, cut });
      setCopied(false);
      try {
        let here = paths;
        if (cut && place.kind !== 'local') {
          onClipboard.current = [];
          return setMessage(null);
        }
        if (place.kind !== 'local') {
          const found = await Promise.all(paths.map((path) => api().stat(place.id, path)));
          if (found.some((item) => item.kind === 'directory'))
            return setMessage(t('files:clip.folderElsewhere'));
          if (found.reduce((sum, item) => sum + item.size, 0) > CLIP_FETCH_LIMIT)
            return setMessage(t('files:clip.tooLarge', { size: formatSize(CLIP_FETCH_LIMIT) }));
          const folder = await api().clipboardFolder();
          const names = paths.map((path) => baseName(style, path));
          const duplicate = duplicateName(places[0]!, names);
          if (duplicate) return setMessage(t('files:move.duplicate', { name: duplicate }));
          const fetched = await run({
            label: t('files:clip.fetching', { name: names.join(', ') }),
            request: {
              from: { target: place.id, paths },
              to: { target: 'local', dir: folder },
              conflict: 'exclusive',
            },
          });
          if (!fetched || copySequence.current !== sequence) return;
          here = names.map((name) => joinPath(places[0]!.style, folder, name));
        }
        const written = api().toClipboard(here, { cut });
        receipt.current = written;
        await written;
        if (receipt.current !== written || copySequence.current !== sequence) return;
        onClipboard.current = here;
        setMessage(null);
        setCopied(!cut);
      } catch (error) {
        if (sequence !== copySequence.current) return;
        setMessage(t('files:clip.failed', { error: (error as Error).message }));
      }
    },
    [place.id, place.kind, places, run, style, t],
  );
  // The panel's own copy pasted into a folder; a cut is moved there, once, and is then gone from the clipboard.
  const pasteHere = useCallback(
    async (directory: string) => {
      if (!clipboard) return;
      const pending = receipt.current;
      if (clipboard.place === 'local' || pending) {
        const matches =
          pending &&
          (await pending.then((token) => api().clipboardMatches(token)).catch(() => false));
        if (pending !== receipt.current) return;
        if (!matches) {
          setClipboard(null);
          setMessage(t('files:move.expired'));
          return;
        }
      }
      if (!clipboard.cut) return void (await copy(clipboard, { place, dir: directory }));
      setClipboard(null);
      receipt.current = null;
      onClipboard.current = [];
      await transfer(clipboard, { place, dir: directory }, true);
    },
    [clipboard, copy, place, transfer],
  );
  // A paste in the tree: files another program copied are uploaded into the folder, as when dropped there; the
  // panel's own copy is pasted as from its menu.
  const pasted = useCallback(
    (event: ClipboardEvent, directory: string) => {
      if (isDrives(place, directory)) return;
      const paths = [...event.clipboardData.files]
        .map((file) => window.desktop!.pathForFile(file))
        .filter(Boolean);
      const ours =
        paths.length === onClipboard.current.length &&
        paths.every((item, index) => samePath(places[0]!.style, item, onClipboard.current[index]!));
      const internal = clipboard?.place !== 'local' && !receipt.current;
      if (clipboard && !paths.length && !internal) {
        setClipboard(null);
        receipt.current = null;
        onClipboard.current = [];
        return;
      }
      if (clipboard && (ours || (!paths.length && internal))) {
        event.preventDefault();
        void pasteHere(directory);
      } else if (paths.length) {
        event.preventDefault();
        void copy({ place: 'local', paths }, { place, dir: directory });
      }
    },
    [clipboard, copy, pasteHere, place, places],
  );

  const listFolder = current && folders[current]?.entries ? current : root;
  const visiblePicks = useCallback(
    (shown: string[]) => {
      const keys = new Set(shown.map((p) => foldPath(style, p)));
      return picked.filter((p) => keys.has(foldPath(style, p)));
    },
    [picked, style],
  );
  const pickedHere = useCallback(
    (element: HTMLElement) => {
      if (element.closest('.file-list')) {
        return listFolder
          ? visiblePicks(
              (folders[listFolder]?.entries ?? []).map((entry) =>
                joinPath(style, listFolder, entry.name),
              ),
            )
          : [];
      }
      return visiblePicks(treeRef.current?.visibleNodes.map((node) => node.id) ?? []);
    },
    [listFolder, folders, style, visiblePicks],
  );

  // The entries dragged from the panel, while they are: a drop of the same files, or of the panel's own kind, is
  // theirs. A drag of this computer's files is the system's, so that they can be dropped in other programs too.
  const dragging = useRef<{ place: string; paths: string[] } | null>(null);
  // The folder a drag is over.
  const [dropAt, setDropAt] = useState<string | null>(null);
  const dragEntry = useCallback(
    (event: DragEvent, path: string) => {
      const picked = pickedHere(event.currentTarget as HTMLElement);
      const together = pickedKeys.has(foldPath(style, path)) && picked.length > 1;
      if (!together) setSelected(path);
      const paths = together
        ? picked.filter((item) => !isDrives(place, parentOf(style, item)))
        : [path];
      dragging.current = { place: place.id, paths };
      if (place.kind === 'local') {
        event.preventDefault();
        api().drag(paths);
      } else {
        event.dataTransfer.setData(PANEL_DRAG, place.id);
        event.dataTransfer.effectAllowed = 'copyMove';
      }
    },
    [pickedHere, pickedKeys, place, setSelected, style],
  );
  const dragOver = useCallback(
    (event: DragEvent, directory: string) => {
      const kinds = event.dataTransfer.types;
      if (isDrives(place, directory) || !(kinds.includes('Files') || kinds.includes(PANEL_DRAG)))
        return;
      event.preventDefault();
      event.stopPropagation();
      const inner = dragging.current;
      event.dataTransfer.dropEffect =
        inner && dragMoves(event, inner, place, directory) ? 'move' : 'copy';
      setDropAt(directory);
    },
    [place],
  );
  const dropped = useCallback(
    (event: DragEvent, directory: string) => {
      event.preventDefault();
      event.stopPropagation();
      setDropAt(null);
      const inner = dragging.current;
      dragging.current = null;
      if (isDrives(place, directory)) return;
      const paths = [...event.dataTransfer.files]
        .map((file) => window.desktop!.pathForFile(file))
        .filter(Boolean);
      const ours =
        inner &&
        (event.dataTransfer.types.includes(PANEL_DRAG) ||
          !paths.length ||
          (paths.length === inner.paths.length &&
            paths.every((item, index) => samePath(style, item, inner.paths[index]!))));
      if (ours)
        void transfer(inner, { place, dir: directory }, dragMoves(event, inner, place, directory));
      else if (paths.length) void copy({ place: 'local', paths }, { place, dir: directory });
    },
    [copy, place, style, transfer],
  );

  const entryMenu = useCallback(
    (event: ReactMouseEvent, path: string, directory: boolean) => {
      event.preventDefault();
      event.stopPropagation();
      const into = directory ? path : parentOf(style, path);
      const local = place.kind === 'local';
      // A whole drive is not copied, renamed or removed from here.
      const drive = isDrives(place, parentOf(style, path));
      // An entry not picked is picked alone; on one of several picked, the menu is for them all.
      const picked = pickedHere(event.currentTarget as HTMLElement);
      if (!pickedKeys.has(foldPath(style, path))) setSelected(path);
      else if (picked.length > 1) {
        const many = picked.filter((item) => !isDrives(place, parentOf(style, item)));
        setMenu({
          x: event.clientX,
          y: event.clientY,
          items: [
            ...(local
              ? []
              : [
                  {
                    label: t('files:download'),
                    icon: <Download />,
                    run: () => void downloadFrom(place.id, many),
                  },
                ]),
            { label: t('files:cut'), icon: <Scissors />, run: () => void copyOut(many, true) },
            { label: t('files:copy'), icon: <Files />, run: () => void copyOut(many) },
            {
              label: t('files:copyPath'),
              icon: <Copy />,
              run: () => void copyText(picked.join('\n')),
            },
            {
              label: t('files:delete.title'),
              icon: <Trash2 />,
              danger: true,
              separated: true,
              run: () => void removeEntries(many),
            },
          ],
        });
        return;
      }
      setMenu({
        x: event.clientX,
        y: event.clientY,
        items: [
          ...(directory
            ? []
            : [
                {
                  label: t('files:preview'),
                  icon: <Expand />,
                  run: () => openFile(path, { pin: false }),
                },
              ]),
          ...(local
            ? [
                {
                  label: t('files:openEditor'),
                  icon: <SquareArrowOutUpRight />,
                  run: () =>
                    void followLink({ kind: 'path', path }, (said) => said && setMessage(said)),
                },
                {
                  label: t('files:reveal'),
                  icon: <FolderSearch />,
                  run: () => void window.desktop!.actOnPath('reveal', path),
                },
              ]
            : drive
              ? []
              : [
                  {
                    label: t('files:download'),
                    icon: <Download />,
                    run: () => void downloadFrom(place.id, [path]),
                  },
                ]),
          ...(drive
            ? []
            : [
                {
                  label: t('files:cut'),
                  icon: <Scissors />,
                  separated: true,
                  run: () => void copyOut([path], true),
                },
                {
                  label: t('files:copy'),
                  icon: <Files />,
                  run: () => void copyOut([path]),
                },
              ]),
          ...(clipboard && directory
            ? [
                {
                  label: t('files:paste'),
                  icon: <ClipboardPaste />,
                  run: () => void pasteHere(into),
                },
              ]
            : []),
          { label: t('files:copyPath'), icon: <Copy />, run: () => void copyText(path) },
          {
            label: t('files:upload'),
            icon: <Upload />,
            separated: true,
            run: () => void upload(into),
          },
          { label: t('files:newFolder'), icon: <FolderPlus />, run: () => void makeFolder(into) },
          ...(drive
            ? []
            : [
                {
                  label: t('files:rename'),
                  icon: <Pencil />,
                  separated: true,
                  run: () => void renameEntry(path),
                },
                {
                  label: t('files:delete.title'),
                  icon: <Trash2 />,
                  danger: true,
                  run: () => void removeEntries([path]),
                },
              ]),
        ],
      });
    },
    [
      clipboard,
      copy,
      copyOut,
      downloadFrom,
      makeFolder,
      openFile,
      pasteHere,
      pickedHere,
      pickedKeys,
      place,
      removeEntries,
      renameEntry,
      setSelected,
      style,
      t,
      upload,
    ],
  );

  function blankMenu(event: ReactMouseEvent, directory: string) {
    event.preventDefault();
    // Nothing is put beside the drives.
    if (isDrives(place, directory))
      return setMenu({
        x: event.clientX,
        y: event.clientY,
        items: [{ label: t('files:refresh'), icon: <RefreshCw />, run: refresh }],
      });
    setMenu({
      x: event.clientX,
      y: event.clientY,
      items: [
        ...(clipboard
          ? [
              {
                label: t('files:paste'),
                icon: <ClipboardPaste />,
                run: () => void pasteHere(directory),
              },
            ]
          : []),
        { label: t('files:upload'), icon: <Upload />, run: () => void upload(directory) },
        {
          label: t('files:newFolder'),
          icon: <FolderPlus />,
          run: () => void makeFolder(directory),
        },
        { label: t('files:refresh'), icon: <RefreshCw />, run: refresh },
      ],
    });
  }

  const localStyle = styleOf('local');
  const changed = useMemo(() => {
    if (!changes || !project) return new Map<string, string>();
    return new Map(
      changes.map((change) => {
        const joined = joinPath(
          localStyle,
          project,
          change.path.replaceAll('/', localStyle === 'windows' ? '\\' : '/').replace(/[\\/]$/, ''),
        );
        return [foldPath(localStyle, joined), change.status];
      }),
    );
  }, [changes, localStyle, project]);

  const changedLookup = useCallback(
    (path: string) => changed.has(foldPath(localStyle, path)),
    [changed, localStyle],
  );

  const openTabPaths = useMemo(() => {
    const map = new Map<string, 'active' | 'open'>();
    for (const tab of tabsState.tabs) {
      if (tab.place !== place.id) continue;
      map.set(foldPath(style, tab.path), tab.key === tabsState.active ? 'active' : 'open');
    }
    return map;
  }, [place.id, style, tabsState]);

  const data = useMemo(() => {
    const build = (directory: string): Node[] =>
      sorted(folders[directory]?.entries ?? []).map((entry) => {
        const id = joinPath(style, directory, entry.name);
        return isDirectory(entry)
          ? { id, name: entry.name, entry, children: build(id) }
          : { id, name: entry.name, entry };
      });
    return root ? build(root) : [];
  }, [folders, root, style]);

  const narrow = layout === 'narrow';
  const previewing = narrow && narrowViewing && !!activeTab;
  const viewerVisible = !narrow || previewing;

  const selectFolder = useCallback(
    (directory: string) => {
      setCurrent(directory);
      setSelected(directory);
    },
    [setSelected],
  );
  // With the preview pane on, the file picked shows beside the list; off, as by default, a click only picks it and
  // a double click or Enter opens it.
  const { filePreview } = useLayout();
  const previewOn = filePreview && !narrow;
  const pickFile = useCallback(
    (path: string) => (previewOn ? openFile(path, { pin: false }) : setSelected(path)),
    [openFile, previewOn, setSelected],
  );

  const pinTreeFile = useCallback(
    (filePath: string) => {
      const key = tabKey(style, place.id, filePath);
      if (tabsState.tabs.some((tab) => tab.key === key)) {
        selectTab(key);
        pinOpenTab(key);
        setSelected(filePath);
        setCurrent(parentOf(style, filePath));
        setNarrowViewing(true);
      } else {
        openFile(filePath, { pin: true });
      }
    },
    [openFile, pinOpenTab, place.id, selectTab, style, tabsState.tabs],
  );

  const treeRowContextValue = useMemo<TreeRowContextValue>(
    () => ({
      style,
      placeKind: place.kind,
      drives: isDrives(place, root),
      picked: pickedKeys,
      cut: cutKeys,
      dropAt: dropAt && foldPath(style, dropAt),
      viewerVisible,
      changed,
      folders,
      openTabPaths,
      aliasMark,
      onDragEntry: dragEntry,
      onDragOverFolder: dragOver,
      onDragLeaveFolder: (directory) =>
        setDropAt((at) => (at && samePath(style, at, directory) ? null : at)),
      onDropOnFolder: dropped,
      onSelectFolder: selectFolder,
      onPickMore: (event, path) =>
        pickMore(event, path, () => treeRef.current?.visibleNodes.map((node) => node.id) ?? []),
      onPinFile: pinTreeFile,
      onContextMenu: entryMenu,
    }),
    [
      aliasMark,
      changed,
      dropped,
      entryMenu,
      folders,
      openTabPaths,
      cutKeys,
      dragEntry,
      dragOver,
      dropAt,
      pickMore,
      pickedKeys,
      pinTreeFile,
      place,
      root,
      selectFolder,
      style,
      viewerVisible,
    ],
  );

  const treeBox = useRef<HTMLDivElement>(null);
  const [treeHeight, setTreeHeight] = useState(300);
  useEffect(() => {
    const box = treeBox.current;
    if (!box) return;
    const observer = new ResizeObserver(() => setTreeHeight(Math.max(120, box.clientHeight - 6)));
    observer.observe(box);
    return () => observer.disconnect();
  }, [layout, narrowViewing, bg?.open]);

  const crumbList = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const list = crumbList.current;
    if (!list) return;
    list.scrollLeft = list.scrollWidth;
    setCrumbScrolled(list.scrollLeft > 2);
  }, [root, layout, previewing]);

  const rootFolder = root ? folders[root] : undefined;
  const outdated = place.kind === 'server' && !!info && !info.server;
  const unprotected =
    place.kind === 'server' && info && info.server && !info.protected && !noticeClosed;

  function triggerFind() {
    if (!activeTab) return;
    const content = contents[activeTab.key];
    if (!content?.shown || content.shown.kind === 'image' || content.shown.kind === 'binary')
      return;
    setNarrowViewing(true);
    setFindOpen(true);
    if (!showsCode(activeTab, content)) {
      patchOpenTab(activeTab.key, { source: true });
    }
    setFindFocusAt(() => ++nextFindFocusSeq);
  }

  function toggleWordWrap() {
    setWordWrap((prev) => {
      const next = !prev;
      localStorage.setItem(WRAP_STORAGE_KEY, next ? 'on' : 'off');
      return next;
    });
  }

  const canSearchActive =
    !!activeTab &&
    (contents[activeTab.key]?.shown?.kind === 'text' ||
      contents[activeTab.key]?.shown?.kind === 'markdown');

  function handlePanelKeyDownCapture(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (bg?.open || event.defaultPrevented) return;
    const mod = isMac ? event.metaKey : event.ctrlKey;
    if (mod && !event.altKey && !event.shiftKey && event.code === 'KeyF' && canSearchActive) {
      event.preventDefault();
      triggerFind();
    }
  }

  // The keys of a file manager, in the tree and the list alike: Ctrl+C copies what is picked, Ctrl+A picks all that
  // is shown, Delete removes, F2 renames, Backspace goes up a folder. True where the key was taken.
  function entryKeys(event: ReactKeyboardEvent, shown: () => string[], up: (() => void) | null) {
    const mod = isMac ? event.metaKey : event.ctrlKey;
    const alone = !event.altKey && !event.shiftKey;
    // A whole drive is not copied, renamed or removed from here.
    const paths = () =>
      visiblePicks(shown()).filter((path) => !isDrives(place, parentOf(style, path)));
    if (mod && alone && (event.code === 'KeyC' || event.code === 'KeyX')) {
      const entries = paths();
      if (entries.length) void copyOut(entries, event.code === 'KeyX');
    } else if (mod && alone && event.code === 'KeyA') {
      const all = shown();
      anchor.current = all[0] ?? null;
      setPicked(all);
    } else if (
      (!mod && alone && event.key === 'Delete') ||
      (isMac && mod && alone && event.key === 'Backspace')
    ) {
      const entries = paths();
      if (entries.length) void removeEntries(entries);
    } else if (!mod && alone && event.key === 'F2') {
      const entries = paths();
      if (entries.length === 1) void renameEntry(entries[0]!);
    } else if (!mod && alone && event.key === 'Backspace') {
      if (!up) return false;
      up();
    } else return false;
    event.preventDefault();
    return true;
  }

  const tabsBar = tabsState.tabs.length > 0 && (
    <FileTabs
      tabs={tabsState.tabs}
      activeKey={tabsState.active}
      currentPlaceId={place.id}
      places={places}
      styleOf={styleOf}
      changedLookup={changedLookup}
      narrow={narrow}
      narrowViewing={previewing}
      onToggleNarrowTree={() => setNarrowViewing((viewing) => !viewing)}
      onSelect={(key) => {
        selectTab(key);
        setNarrowViewing(true);
      }}
      onPin={pinOpenTab}
      onClose={closeOpenTab}
      onCloseOthers={closeOthers}
      onCloseRight={closeRight}
      onRevealInTree={(targetPlaceId, targetPath) => revealInTree(targetPlaceId, targetPath, true)}
      onOpenMenu={setMenu}
    />
  );

  const treeLocationBar = root && (
    <nav className="file-crumbs" aria-label={t('files:current')} ref={crumbBar}>
      <IconButton
        title={t('files:up')}
        disabled={parentOf(style, root) === root}
        onClick={() => void go(parentOf(style, root))}
      >
        <ArrowUp />
      </IconButton>
      {typing ? (
        <input
          className="file-path-input"
          autoFocus
          aria-label={t('files:pathBox.label')}
          aria-invalid={!!typing.error}
          aria-describedby={typing.error ? 'file-path-error' : undefined}
          placeholder={t(place.drives ? 'files:pathBox.hintWindows' : 'files:pathBox.hint')}
          spellCheck={false}
          value={typing.value}
          onFocus={(event) => event.currentTarget.select()}
          onChange={(event) => setTyping({ value: event.target.value })}
          onKeyDown={(event) => {
            if (event.key === 'Enter') {
              event.preventDefault();
              void goTyped(typing.value);
            } else if (event.key === 'Escape') {
              event.preventDefault();
              event.stopPropagation();
              typingAt.current++;
              setTyping(null);
              focusTypeButton();
            }
          }}
          onBlur={() => {
            typingAt.current++;
            setTyping(null);
          }}
        />
      ) : (
        <>
          <span
            className={`file-crumb-list ${crumbScrolled ? 'is-scrolled' : ''}`}
            ref={crumbList}
            onScroll={(event) => setCrumbScrolled(event.currentTarget.scrollLeft > 2)}
            // The bar's empty part is where a path is typed, as in a file manager.
            onClick={(event) => event.target === event.currentTarget && startTyping()}
          >
            {crumbs(style, root).map((step, index, all) => (
              <button
                type="button"
                key={step.path}
                className={index === all.length - 1 ? 'current' : ''}
                onClick={() => index < all.length - 1 && void go(step.path)}
              >
                <span>{isDrives(place, step.path) ? t('files:drives') : step.label}</span>
                {aliasMark(step.label)}
              </button>
            ))}
          </span>
          <IconButton
            className="file-path-open"
            title={t('files:pathBox.open')}
            onClick={startTyping}
          >
            <TextCursorInput />
          </IconButton>
        </>
      )}
      {place.kind === 'server' && sessionFolders && (
        <span className="file-crumb-folders">
          <IconButton
            title={t('files:folders.work')}
            onClick={() => void openFolder(sessionFolders.work, t('files:folders.none'))}
          >
            <FolderCode />
          </IconButton>
          <IconButton
            title={t('files:folders.records')}
            onClick={() => void openFolder(sessionFolders.records, t('files:folders.noRecords'))}
          >
            <Brain />
          </IconButton>
        </span>
      )}
    </nav>
  );

  const tree = (
    <div className="file-tree-pane">
      {treeLocationBar}
      {typing?.error && (
        <p id="file-path-error" className="file-path-error" role="alert">
          <AlertCircle />
          <span>{typing.error}</span>
        </p>
      )}
      <div className="file-filter-row">
        <label className="file-filter">
          <Search className="file-filter-icon" />
          <input
            placeholder={t('files:filterHint')}
            aria-label={t('files:filter')}
            value={filter}
            onChange={(event) => {
              setSelected(null);
              setFilter(event.target.value);
            }}
          />
          {filter && (
            <button
              type="button"
              className="file-filter-clear"
              aria-label={t('common:close')}
              onClick={() => {
                setSelected(null);
                setFilter('');
              }}
            >
              <X />
            </button>
          )}
        </label>
      </div>
      {changes && changes.length > 0 && project && root && within(style, root, project) && (
        <details className="file-changes" open>
          <summary>
            {t('files:changes')} <span>{changes.length}</span>
          </summary>
          <div>
            {changes.slice(0, 200).map((change) => {
              const path = joinPath(
                style,
                project,
                change.path.replaceAll('/', style === 'windows' ? '\\' : '/'),
              );
              const rawMark = openTabPaths.get(foldPath(style, path));
              const tabMark = rawMark === 'active' && !viewerVisible ? 'open' : rawMark;
              const isSelected = samePath(style, path, selected);
              return (
                <button
                  type="button"
                  key={change.path}
                  className={[
                    'file-row change',
                    isSelected ? 'selected' : '',
                    tabMark === 'active' ? 'active-tab' : tabMark === 'open' ? 'open-tab' : '',
                  ]
                    .filter(Boolean)
                    .join(' ')}
                  title={change.path}
                  onClick={(event) => {
                    if (!change.path.endsWith('/') && event.detail < 2) {
                      openFile(path, { pin: false, compare: true });
                    }
                  }}
                  onDoubleClick={() =>
                    !change.path.endsWith('/') && openFile(path, { pin: true, compare: true })
                  }
                  onContextMenu={(event) => entryMenu(event, path, change.path.endsWith('/'))}
                >
                  {iconOf(change.path, change.path.endsWith('/'))}
                  <span className="file-name">{baseName('posix', change.path)}</span>
                  <span className="file-dir">{change.path.split('/').slice(0, -1).join('/')}</span>
                  <span
                    className={`file-status status-${change.status === '?' ? 'new' : change.status}`}
                  >
                    {change.status === '?' ? 'U' : change.status}
                  </span>
                </button>
              );
            })}
          </div>
        </details>
      )}
      <div
        className="file-tree"
        ref={treeBox}
        onContextMenu={(event) => root && blankMenu(event, root)}
        onDragOver={(event) => root && dragOver(event, root)}
        onDrop={(event) => root && dropped(event, root)}
        onPaste={(event) => {
          if ((event.target as HTMLElement).closest('input, textarea')) return;
          // Into the folder picked, or the one the file picked is in.
          const at = selected ? treeRef.current?.get(selected) : null;
          const into = at ? (isDirectory(at.data.entry) ? at.id : parentOf(style, at.id)) : root;
          if (into) pasted(event, into);
        }}
        onKeyDown={(event) => {
          const target = event.target as HTMLElement;
          if (target.closest('input, textarea, select, button')) return;
          const shown = () => treeRef.current?.visibleNodes.map((node) => node.id) ?? [];
          const up =
            root && parentOf(style, root) !== root ? () => void go(parentOf(style, root)) : null;
          if (entryKeys(event, shown, up)) return;
          const focused = treeRef.current?.focusedNode;
          if (!focused) return;
          // The tree has moved its focus by now: what is picked follows it, or reaches to it with Shift.
          if (moveKeys.has(event.key)) {
            if (!(event.shiftKey && pickMore(event, focused.id, shown)))
              if (isDirectory(focused.data.entry)) setSelected(focused.id);
              else pickFile(focused.id);
            return;
          }
          if (event.key !== 'Enter') return;
          event.preventDefault();
          if (isDirectory(focused.data.entry)) {
            focused.toggle();
            selectFolder(focused.id);
          } else {
            openFile(focused.id, { pin: true });
          }
        }}
      >
        {rootFolder?.error ? (
          <div className="file-state error" role="alert">
            <span className="file-state-badge">
              <AlertCircle />
            </span>
            <p className="file-empty-note">{rootFolder.error}</p>
            <button type="button" className="button secondary compact" onClick={refresh}>
              <RefreshCw />
              <span>{t('files:refresh')}</span>
            </button>
          </div>
        ) : !rootFolder ? (
          <div className="file-state loading" role="status">
            <LoaderCircle className="file-spin" />
            <p className="file-empty-note">{t('files:reading')}</p>
          </div>
        ) : !data.length ? (
          <div className="file-state" role="note">
            <span className="file-state-badge">
              <FolderOpen />
            </span>
            <p className="file-empty-note">{t('files:empty')}</p>
            {root && (
              <div className="file-state-actions">
                <button
                  type="button"
                  className="button secondary compact"
                  onClick={() => void upload(root)}
                >
                  <Upload />
                  <span>{t('files:upload')}</span>
                </button>
                <button
                  type="button"
                  className="button secondary compact"
                  onClick={() => void makeFolder(root)}
                >
                  <FolderPlus />
                  <span>{t('files:newFolder')}</span>
                </button>
              </div>
            )}
          </div>
        ) : (
          <TreeRowContext.Provider value={treeRowContextValue}>
            <Tree<Node>
              ref={treeRef}
              data={data}
              selection={selected ?? undefined}
              width="100%"
              height={treeHeight}
              rowHeight={26}
              indent={16}
              openByDefault={false}
              disableDrag
              disableDrop
              disableEdit
              disableMultiSelection
              searchTerm={filter}
              searchMatch={(node, term) =>
                `${node.data.name} ${alias(node.data.name) ?? ''}`
                  .toLowerCase()
                  .includes(term.toLowerCase())
              }
              onActivate={(node) => {
                if (!isDirectory(node.data.entry)) pickFile(node.id);
              }}
              onToggle={(id) => {
                if (!folders[id]) void load(id);
              }}
            >
              {TreeRow}
            </Tree>
          </TreeRowContext.Provider>
        )}
      </div>
    </div>
  );

  const listShown = () =>
    listFolder
      ? sorted(folders[listFolder]?.entries ?? []).map((entry) =>
          joinPath(style, listFolder, entry.name),
        )
      : [];
  // Up from the list's folder: within the tree's root the list goes there and picks the folder it came from;
  // from the root itself the root goes up too.
  const listUp =
    listFolder && parentOf(style, listFolder) !== listFolder
      ? () => {
          if (samePath(style, listFolder, root)) return void go(parentOf(style, listFolder));
          setCurrent(parentOf(style, listFolder));
          setSelected(listFolder);
        }
      : null;
  const list = layout === 'page' && listFolder && (
    <div
      className="file-list"
      tabIndex={0}
      onPaste={(event) => {
        if (!(event.target as HTMLElement).closest('input, textarea')) pasted(event, listFolder);
      }}
      onKeyDown={(event) => {
        if ((event.target as HTMLElement).closest('input, textarea, select, button')) return;
        if (entryKeys(event, listShown, listUp)) return;
        const shown = listShown();
        const at = shown.findIndex((path) => samePath(style, path, selected));
        const entryAt = (index: number) => sorted(folders[listFolder]?.entries ?? [])[index];
        if (event.key === 'Enter' && at >= 0) {
          event.preventDefault();
          if (isDirectory(entryAt(at)!)) {
            setCurrent(shown[at]!);
            setSelected(null);
            if (!folders[shown[at]!]) void load(shown[at]!);
          } else openFile(shown[at]!, { pin: true });
          return;
        }
        if (!moveKeys.has(event.key) || !shown.length) return;
        event.preventDefault();
        const step = event.key === 'PageUp' || event.key === 'PageDown' ? 10 : 1;
        const to =
          event.key === 'Home'
            ? 0
            : event.key === 'End'
              ? shown.length - 1
              : event.key === 'ArrowUp' || event.key === 'PageUp'
                ? Math.max(0, at - step)
                : Math.min(shown.length - 1, at + step);
        if (!(event.shiftKey && pickMore(event, shown[to]!, () => shown)))
          if (isDirectory(entryAt(to)!)) setSelected(shown[to]!);
          else pickFile(shown[to]!);
        event.currentTarget.querySelectorAll('tbody tr')[to]?.scrollIntoView({ block: 'nearest' });
      }}
      onContextMenu={(event) => blankMenu(event, listFolder)}
      onDragOver={(event) => dragOver(event, listFolder)}
      onDrop={(event) => dropped(event, listFolder)}
    >
      <div className="file-list-caption" title={listFolder}>
        <FolderOpen className="file-icon folder" />
        <span className="file-name">{baseName(style, listFolder)}</span>
        {aliasMark(baseName(style, listFolder))}
      </div>
      <table>
        <thead>
          <tr>
            <th>{t('files:col.name')}</th>
            <th>{t('files:col.size')}</th>
            <th>{t('files:col.modified')}</th>
          </tr>
        </thead>
        <tbody>
          {sorted(folders[listFolder]?.entries ?? []).map((entry) => {
            const path = joinPath(style, listFolder, entry.name);
            const directory = isDirectory(entry);
            const tabMark = openTabPaths.get(foldPath(style, path));
            const isSelected = pickedKeys.has(foldPath(style, path));
            return (
              <tr
                key={entry.name}
                className={[
                  isSelected ? 'selected' : '',
                  cutKeys.has(foldPath(style, path)) ? 'cut' : '',
                  directory && dropAt && samePath(style, dropAt, path) ? 'drop-target' : '',
                  tabMark === 'active' ? 'active-tab' : tabMark === 'open' ? 'open-tab' : '',
                ]
                  .filter(Boolean)
                  .join(' ')}
                draggable
                onDragStart={(event) => dragEntry(event, path)}
                onDragOver={(event) => directory && dragOver(event, path)}
                onDragLeave={() =>
                  directory && setDropAt((at) => (at && samePath(style, at, path) ? null : at))
                }
                onDrop={(event) => directory && dropped(event, path)}
                onClick={(event) => {
                  if (event.detail > 1 || pickMore(event, path, listShown)) return;
                  if (directory) setSelected(path);
                  else pickFile(path);
                }}
                onDoubleClick={() => {
                  if (!directory) return openFile(path, { pin: true });
                  setCurrent(path);
                  setSelected(null);
                  if (!folders[path]) void load(path);
                }}
                onContextMenu={(event) => entryMenu(event, path, directory)}
              >
                <td>
                  <div>
                    {iconOf(entry.name, directory)}
                    <span>{entry.name}</span>
                    {directory && aliasMark(entry.name)}
                    {tabMark === 'open' && <span className="file-open-dot" aria-hidden="true" />}
                    {tabMark === 'active' && !isSelected && (
                      <span className="file-open-dot active" aria-hidden="true" />
                    )}
                  </div>
                </td>
                <td>{directory ? '' : formatSize(entry.size)}</td>
                <td>{formatTime(entry.mtime)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );

  const activePlaceObj = activeTab
    ? (places.find((entry) => entry.id === activeTab.place) ?? {
        id: activeTab.place,
        label: activeTab.place,
        kind: 'device' as const,
        style: styleOf(activeTab.place),
      })
    : null;
  const activeStyle = activeTab ? styleOf(activeTab.place) : style;
  const activeProject =
    activeTab && activePlaceObj
      ? activeTab.place === 'local'
        ? project
        : start(activePlaceObj)
      : null;
  const showingCode = activeTab !== null && showsCode(activeTab, activeContent);

  const previewPane = activeTab ? (
    <section className="file-preview" aria-label={t('files:previewLabel')}>
      {!narrow && tabsBar}
      <FileHeader
        tab={activeTab}
        tabStyle={activeStyle}
        projectPath={activeProject}
        content={activeContent}
        wordWrap={wordWrap}
        findOpen={findOpen}
        splitMenuOpen={Boolean(menu?.fromSplit)}
        onToggleSource={() =>
          patchOpenTab(activeTab.key, { pinned: true, source: !activeTab.source })
        }
        onToggleCompare={() =>
          patchOpenTab(activeTab.key, { pinned: true, whole: !activeTab.whole })
        }
        onToggleWordWrap={toggleWordWrap}
        onToggleFind={() => {
          if (findOpen && showingCode) setFindOpen(false);
          else triggerFind();
        }}
        onGotoLine={() => setGotoSignal((value) => value + 1)}
        onRevealFolder={(targetPlaceId, folderPath) =>
          revealInTree(targetPlaceId, folderPath, true)
        }
        onRevealFileInTree={(targetPlaceId, filePath) =>
          revealInTree(targetPlaceId, filePath, true)
        }
        onDownload={(fromPlaceId, paths) => void downloadFrom(fromPlaceId, paths)}
        onMessage={setMessage}
        onOpenMenu={setMenu}
      />
      <FileViewerBody
        sessionKey={sessionKey}
        tab={activeTab}
        tabStyle={activeStyle}
        content={activeContent}
        wordWrap={wordWrap}
        findOpen={findOpen}
        findFocusAt={findFocusAt}
        gotoSignal={gotoSignal}
        onFindOpenChange={setFindOpen}
        onClearTargetLine={() =>
          patchOpenTab(activeTab.key, { line: undefined, endLine: undefined })
        }
        onAsk={askFile && ((passage) => askFile(activeTab.place, activeTab.path, passage))}
        onRefresh={() => void loadTabContent(activeTab)}
        onLoadFull={() => void loadTabContent(activeTab, { full: true })}
        onDownload={(fromPlaceId, paths) => void downloadFrom(fromPlaceId, paths)}
        onMessage={setMessage}
      />
    </section>
  ) : !narrow ? (
    <section className="file-preview empty" aria-label={t('files:previewLabel')}>
      <span className="file-state-badge">
        <FolderOpen />
      </span>
      <b>{t('files:choosePreview')}</b>
    </section>
  ) : null;

  // Every other computer, and the service itself, is reached through the connection.
  const cutOff = (entry: FilePlace) =>
    bg?.connected === false && entry.kind !== 'local' && entry.id !== place.id;
  const placesBar =
    places.length === 1 ? (
      <span className="file-place-only">
        {placeIcon(place)}
        {place.label}
      </span>
    ) : !narrow ? (
      <div className="file-places" role="tablist" aria-label={t('files:place.label')}>
        {places.map((entry) => (
          <button
            type="button"
            role="tab"
            key={entry.id}
            aria-selected={entry.id === place.id}
            disabled={cutOff(entry)}
            className={entry.id === place.id ? 'active' : ''}
            onClick={() => switchPlace(entry.id)}
          >
            {placeIcon(entry)}
            <span>{entry.label}</span>
          </button>
        ))}
      </div>
    ) : (
      <label className="file-place-select">
        {placeIcon(place)}
        <select
          aria-label={t('files:place.label')}
          value={place.id}
          onChange={(event) => switchPlace(event.target.value)}
        >
          {places.map((entry) => (
            <option key={entry.id} value={entry.id} disabled={cutOff(entry)}>
              {entry.label}
            </option>
          ))}
        </select>
      </label>
    );

  const bgMode = Boolean(bg?.open);

  return (
    <div className={`file-panel layout-${layout}`} onKeyDownCapture={handlePanelKeyDownCapture}>
      {/* The tabs above (SideTabs.tsx) switch to the browser and the background services, and size and close the
          panel; this bar is the files' own. */}
      {!bgMode && (
        <header className="file-panel-head">
          {placesBar}
          <span className="grow" />
          <IconButton
            title={t('files:uploadFiles')}
            disabled={!root || isDrives(place, current ?? root)}
            onClick={() => root && void upload(current ?? root)}
          >
            <Upload />
          </IconButton>
          <IconButton
            title={t('files:newFolder')}
            disabled={!root || isDrives(place, current ?? root)}
            onClick={() => root && void makeFolder(current ?? root)}
          >
            <FolderPlus />
          </IconButton>
          <IconButton title={t('files:refresh')} onClick={refresh}>
            <RefreshCw />
          </IconButton>
          {!narrow && (
            <IconButton
              className={`preview-pane-toggle ${filePreview ? 'active' : ''}`}
              title={t('files:previewPane')}
              aria-pressed={filePreview}
              onClick={() => setLayout((all) => ({ ...all, filePreview: !all.filePreview }))}
            >
              <PanelRight />
            </IconButton>
          )}
        </header>
      )}
      {bgMode && bg ? (
        <BgTasksPane
          client={bg.client}
          devices={bg.devices}
          sessions={bg.sessions}
          hereId={bg.hereId}
          connected={bg.connected}
          canManage
          layout={layout}
          wordWrap={wordWrap}
          onToggleWordWrap={toggleWordWrap}
          request={bg.request}
        />
      ) : (
        <>
          {unprotected && (
            <div className="file-notice" role="note">
              <ShieldAlert />
              <span title={t('files:landlock.detail')}>{t('files:landlock.title')}</span>
              <IconButton
                title={t('files:landlock.dismiss')}
                onClick={() => {
                  localStorage.setItem(`files-notice:${noticeKey}`, 'closed');
                  setNoticeClosed(true);
                }}
              >
                <X />
              </IconButton>
            </div>
          )}
          {copied && (
            <div className="file-copied" role="status">
              <Check />
              <span>{t('files:clip.copied')}</span>
            </div>
          )}
          {message && (
            <div className="file-message" role="alert">
              <span>{message}</span>
              <IconButton title={t('files:closeNotice')} onClick={() => setMessage(null)}>
                <X />
              </IconButton>
            </div>
          )}
          {narrow && tabsBar}
          <div className={`file-panel-body ${previewing ? 'is-previewing' : ''}`}>
            {outdated ? (
              <div className="file-preview empty file-outdated" role="note">
                <span className="file-state-badge">
                  <ServerOff />
                </span>
                <b>{t('files:oldImage.title')}</b>
                <span className="file-empty-hint" title={t('files:oldImage.detail')}>
                  {t('files:oldImage.action')}
                </span>
              </div>
            ) : (
              <>
                {tree}
                {list}
                {(!narrow || previewing) && previewPane}
              </>
            )}
          </div>
          {transfers.length > 0 && (
            <ul className="file-transfers" aria-label={t('files:transfer.list')}>
              {transfers.map((transfer) => (
                <li key={transfer.id} className={`transfer-${transfer.state}`}>
                  {transfer.request.to.target === 'local' ? <Download /> : <Upload />}
                  <span className="transfer-label" title={transfer.error ?? transfer.label}>
                    {transfer.state === 'failed'
                      ? t('files:transfer.failedWith', {
                          label: transfer.label,
                          error: transfer.error ?? '',
                        })
                      : transfer.label}
                  </span>
                  {transfer.state === 'running' && (
                    <span className="transfer-bar">
                      <i
                        style={{
                          width: `${transfer.total ? (transfer.done / transfer.total) * 100 : 0}%`,
                        }}
                      />
                    </span>
                  )}
                  <span className="transfer-state">
                    {transfer.state === 'running'
                      ? transfer.total
                        ? `${formatSize(transfer.done)} / ${formatSize(transfer.total)}`
                        : t('files:transfer.preparing')
                      : transfer.state === 'done'
                        ? t('files:transfer.done')
                        : transfer.state === 'cancelled'
                          ? t('files:transfer.cancelled')
                          : t('files:transfer.failed')}
                  </span>
                  {transfer.state === 'running' ? (
                    <button
                      type="button"
                      className="link-button"
                      onClick={() => void api().cancel(transfer.id)}
                    >
                      {t('common:cancel')}
                    </button>
                  ) : transfer.state === 'failed' ? (
                    <>
                      <button
                        type="button"
                        className="link-button"
                        onClick={() => {
                          setTransfers((all) => all.filter((entry) => entry.id !== transfer.id));
                          run({
                            label: transfer.label,
                            request: { ...transfer.request, conflict: 'resume' },
                          });
                        }}
                      >
                        {t('files:transfer.resume')}
                      </button>
                      <IconButton
                        title={t('files:transfer.remove')}
                        onClick={() =>
                          setTransfers((all) => all.filter((entry) => entry.id !== transfer.id))
                        }
                      >
                        <X />
                      </IconButton>
                    </>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
        </>
      )}
      {menu && <Menu label={t('files:title')} {...menu} onClose={() => setMenu(null)} />}
      {ask?.kind === 'name' && <NameDialog ask={ask} />}
      {ask?.kind === 'confirm' && (
        <Modal title={ask.title} onClose={() => ask.resolve(false)}>
          <p className="delete-question">{ask.text}</p>
          <div className="dialog-actions">
            <button type="button" className="button secondary" onClick={() => ask.resolve(false)}>
              {t('common:cancel')}
            </button>
            <button type="button" className="button danger" onClick={() => ask.resolve(true)}>
              {t('files:delete.confirm')}
            </button>
          </div>
        </Modal>
      )}
      {ask?.kind === 'conflict' && (
        <Modal title={t('files:conflict.title')} onClose={() => ask.resolve(null)}>
          <p className="delete-question">
            {ask.names.length === 1
              ? t('files:conflict.one', { name: ask.names[0] })
              : t('files:conflict.many', {
                  names: ask.names.slice(0, 3),
                  count: ask.names.length,
                })}
          </p>
          <div className="dialog-actions">
            <button type="button" className="button secondary" onClick={() => ask.resolve(null)}>
              {t('common:cancel')}
            </button>
            <button type="button" className="button secondary" onClick={() => ask.resolve('skip')}>
              {t('files:conflict.skip')}
            </button>
            <button
              type="button"
              className="button secondary"
              onClick={() => ask.resolve('resume')}
            >
              {t('files:transfer.resume')}
            </button>
            <button type="button" className="button primary" onClick={() => ask.resolve('replace')}>
              {t('files:conflict.replace')}
            </button>
          </div>
        </Modal>
      )}
    </div>
  );
}

function NameDialog({ ask }: { ask: Extract<Ask, { kind: 'name' }> }) {
  const t = useT();
  const [value, setValue] = useState(ask.value);
  const valid = value.trim() && !/[\\/]/.test(value);
  return (
    <Modal title={ask.title} onClose={() => ask.resolve(null)}>
      <form
        className="dialog-form"
        onSubmit={(event) => {
          event.preventDefault();
          if (valid) ask.resolve(value.trim());
        }}
      >
        <label>
          {t('files:col.name')}
          <input
            autoFocus
            value={value}
            onChange={(event) => setValue(event.target.value)}
            onFocus={(event) => {
              const dot = event.target.value.lastIndexOf('.');
              event.target.setSelectionRange(0, dot > 0 ? dot : event.target.value.length);
            }}
          />
        </label>
        <div className="dialog-actions">
          <button type="button" className="button secondary" onClick={() => ask.resolve(null)}>
            {t('common:cancel')}
          </button>
          <button type="submit" className="button primary" disabled={!valid}>
            {t('files:ok')}
          </button>
        </div>
      </form>
    </Modal>
  );
}
