import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  DragEvent,
  KeyboardEvent as ReactKeyboardEvent,
  MouseEvent as ReactMouseEvent,
  ReactNode,
} from 'react';
import { Tree } from 'react-arborist';
import type { NodeRendererProps, TreeApi } from 'react-arborist';
import {
  AlertCircle,
  ArrowLeft,
  ArrowUp,
  BookOpen,
  Brain,
  ChevronDown,
  ChevronRight,
  ClipboardPaste,
  Code2,
  Copy,
  CornerDownLeft,
  Database,
  Download,
  Ellipsis,
  Expand,
  File,
  FileArchive,
  FileCode,
  FileCode2,
  FileImage,
  FileJson2,
  FileSpreadsheet,
  FileTerminal,
  FileText,
  FileType,
  Folder,
  FolderCode,
  FolderOpen,
  FolderPlus,
  FolderSearch,
  Laptop,
  LoaderCircle,
  Maximize2,
  Minimize2,
  Monitor,
  Pencil,
  RefreshCw,
  Search,
  Server,
  ServerOff,
  ShieldAlert,
  SquareArrowOutUpRight,
  Trash2,
  Upload,
  WrapText,
  X,
} from 'lucide-react';
import { useT } from './i18n.ts';
import RichText from './RichText.tsx';
import './file-panel.css';
import { copyText } from './copy.tsx';
import {
  baseName,
  crumbs,
  formatSize,
  formatTime,
  isDirectory,
  joinPath,
  parentOf,
  previewOf,
  within,
} from './files.ts';
import type { FileEntry, FilePlace, FilesInfo, Preview } from './files.ts';
import {
  activateTab,
  closeOtherTabs,
  closeTab,
  closeTabsToRight,
  collapseBreadcrumbs,
  emptyTabs,
  fileBreadcrumbs,
  fileIconKind,
  openTab,
  pinTab,
  removeTabsUnder,
  renameTabs,
  tabKey,
  updateTab,
} from './fileViewer.ts';
import type { FileTab, TabsState } from './fileViewer.ts';
import { LinkPlace } from './links.ts';
import { followLink, linkMenu } from './linkActions.ts';
import { isMac } from './platform.ts';
import { IconButton, Menu, Modal } from './ui.tsx';
import type { MenuItem, MenuPosition } from './ui.tsx';
import HelpLink from './HelpLink.tsx';

const CodeViewer = lazy(() => import('./CodeViewer.tsx'));

// The file panel: the files of this computer, of the service and of the user's other connected computers, in a
// tree with a tabbed IDE-style viewer beside it, and what is copied between them. Everything is done by the
// desktop's main process (window.desktop.files, see electron/files.mjs): this computer's files directly, the others
// over SFTP.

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
type TabContent = {
  size: number;
  truncated: boolean;
  fullLoaded?: boolean;
  shown: Preview | null;
  error?: string;
};
export type PanelLayout = 'narrow' | 'wide' | 'page';

const api = () => window.desktop!.files;
// How long a finished copy stays in the list under the panel.
const KEEP_DONE_MS = 6000;
const FULL_READ_LIMIT = 10 * 1024 * 1024;
const WRAP_STORAGE_KEY = 'files:wordWrap';

// Keeps each session's open tabs in memory across session switches and panel toggles without touching disk.
const sessionTabStore = new Map<string, TabsState>();

const sorted = (entries: FileEntry[]) =>
  [...entries].sort(
    (a, b) =>
      Number(isDirectory(b)) - Number(isDirectory(a)) ||
      a.name.localeCompare(b.name, 'zh-CN', { numeric: true, sensitivity: 'base' }),
  );

function iconOf(name: string, directory = false, open = false) {
  const kind = fileIconKind(name, directory);
  if (kind === 'folder')
    return open ? (
      <FolderOpen className="file-icon folder" />
    ) : (
      <Folder className="file-icon folder" />
    );
  switch (kind) {
    case 'image':
      return <FileImage className="file-icon image" />;
    case 'archive':
      return <FileArchive className="file-icon archive" />;
    case 'ts':
      return <FileCode2 className="file-icon ts" />;
    case 'js':
      return <FileCode2 className="file-icon js" />;
    case 'json':
      return <FileJson2 className="file-icon json" />;
    case 'style':
      return <FileType className="file-icon style" />;
    case 'markup':
      return <Code2 className="file-icon markup" />;
    case 'markdown':
      return <FileText className="file-icon markdown" />;
    case 'python':
      return <FileCode className="file-icon python" />;
    case 'go':
      return <FileCode className="file-icon go" />;
    case 'rust':
      return <FileCode className="file-icon rust" />;
    case 'jvm':
      return <FileCode className="file-icon jvm" />;
    case 'systems':
      return <FileCode className="file-icon systems" />;
    case 'sql':
      return <Database className="file-icon sql" />;
    case 'config':
      return <FileSpreadsheet className="file-icon config" />;
    case 'shell':
      return <FileTerminal className="file-icon shell" />;
    case 'text':
      return <FileText className="file-icon text" />;
    default:
      return <File className="file-icon" />;
  }
}

const placeIcon = (place: FilePlace) =>
  place.kind === 'local' ? <Laptop /> : place.kind === 'server' ? <Server /> : <Monitor />;

export default function FilePanel({
  places,
  start,
  sessionKey,
  info,
  layout,
  setPage,
  close,
  noticeKey,
  project,
  request,
  aliasOf,
  sessionFolders,
}: {
  places: FilePlace[];
  // Where the panel opens in a place for the selected session, or null for wherever the place starts.
  start: (place: FilePlace) => string | null;
  // Changes when another session is selected, which the panel then follows.
  sessionKey: string;
  info: FilesInfo | null;
  layout: PanelLayout;
  setPage: (page: boolean) => void;
  close: () => void;
  // Names the service, so that its notice once closed stays closed.
  noticeKey: string;
  // The selected session's project on this computer, whose changes git tells.
  project: string | null;
  // A path to show, from a link in the conversation; a new `at` asks again.
  request?: { place: string; path: string; line?: number; endLine?: number; at: number } | null;
  // What a directory of the service's is for, where its name does not tell (see `nativeLabels`).
  aliasOf: (name: string) => string | undefined;
  // On the service, the selected session's working directory and where Claude Code keeps its memory and records.
  sessionFolders?: { work: string; records: string } | null;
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
  const alias = (name: string) => (place.kind === 'server' ? aliasOf(name) : undefined);
  const aliasMark = (name: string) => {
    const label = alias(name);
    return label && <small className="file-alias">{label}</small>;
  };

  const [root, setRoot] = useState<string | null>(null);
  const [folders, setFolders] = useState<Record<string, Folder>>({});
  const [selected, setSelected] = useState<string | null>(null);
  // The folder the list shows, as a page, and where new things go: the one last opened or of the file selected.
  const [current, setCurrent] = useState<string | null>(null);

  // Per-session tabs and loaded file contents.
  const [tabsState, setTabsState] = useState<TabsState>(
    () => sessionTabStore.get(sessionKey) ?? emptyTabs(),
  );
  const [contents, setContents] = useState<Record<string, TabContent>>({});
  const contentsRef = useRef(contents);
  contentsRef.current = contents;

  // In narrow mode the single column shows either the folder tree or the active tab's viewer.
  const [narrowViewing, setNarrowViewing] = useState(false);

  const [wordWrap, setWordWrap] = useState(() => localStorage.getItem(WRAP_STORAGE_KEY) !== 'off');
  const [findOpen, setFindOpen] = useState(false);
  const [findFocusAt, setFindFocusAt] = useState(0);
  const [gotoSignal, setGotoSignal] = useState(0);

  const [filter, setFilter] = useState('');
  const [transfers, setTransfers] = useState<Transfer[]>([]);
  const [clipboard, setClipboard] = useState<{ place: string; paths: string[] } | null>(null);
  const [menu, setMenu] = useState<(MenuPosition & { heading?: string; items: MenuItem[] }) | null>(
    null,
  );
  const [ask, setAsk] = useState<Ask | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [changes, setChanges] = useState<{ path: string; status: string }[] | null>(null);
  const [noticeClosed, setNoticeClosed] = useState(
    () => localStorage.getItem(`files-notice:${noticeKey}`) === 'closed',
  );
  const generation = useRef(0);
  const treeRef = useRef<TreeApi<Node> | null>(null);

  const updateSessionTabs = useCallback(
    (updater: (prev: TabsState) => TabsState) => {
      setTabsState((prev) => {
        const next = updater(prev);
        sessionTabStore.set(sessionKey, next);
        return next;
      });
    },
    [sessionKey],
  );

  // Switches tab state when another session is selected, keeping each session's tabs in memory.
  const lastSessionRef = useRef(sessionKey);
  useEffect(() => {
    if (lastSessionRef.current === sessionKey) return;
    lastSessionRef.current = sessionKey;
    setTabsState(sessionTabStore.get(sessionKey) ?? emptyTabs());
    setNarrowViewing(false);
    setFindOpen(false);
  }, [sessionKey]);

  // Releases object URLs created for image previews when tabs close or unmount.
  useEffect(() => {
    const openKeys = new Set(tabsState.tabs.map((tab) => tab.key));
    setContents((all) => {
      let changed = false;
      const kept: Record<string, TabContent> = {};
      for (const [key, item] of Object.entries(all)) {
        if (openKeys.has(key)) {
          kept[key] = item;
        } else {
          if (item.shown?.kind === 'image') URL.revokeObjectURL(item.shown.url);
          changed = true;
        }
      }
      return changed ? kept : all;
    });
  }, [tabsState.tabs]);

  useEffect(
    () => () => {
      for (const item of Object.values(contentsRef.current)) {
        if (item.shown?.kind === 'image') URL.revokeObjectURL(item.shown.url);
      }
    },
    [],
  );

  const activeTab = useMemo(
    () => tabsState.tabs.find((tab) => tab.key === tabsState.active) ?? null,
    [tabsState],
  );
  const activeContent = activeTab ? contents[activeTab.key] : undefined;

  // Keeps the tree's selection aligned with whichever tab on this place is active, avoiding orphaned selection bars.
  useEffect(() => {
    if (activeTab && activeTab.place === place.id) {
      setSelected(activeTab.path);
    }
  }, [activeTab?.key, activeTab?.path, activeTab?.place, place.id]);

  const loadTabContent = useCallback(
    async (tab: Pick<FileTab, 'key' | 'place' | 'path'>, limit?: number, fullLoaded = false) => {
      const targetStyle = styleOf(tab.place);
      setContents((all) => {
        const prev = all[tab.key];
        if (prev?.shown?.kind === 'image') URL.revokeObjectURL(prev.shown.url);
        return {
          ...all,
          [tab.key]: { size: prev?.size ?? 0, truncated: false, shown: null },
        };
      });
      try {
        const read = await api().read(tab.place, tab.path, limit);
        const shown = previewOf(baseName(targetStyle, tab.path), read.bytes);
        setContents((all) => {
          const prev = all[tab.key];
          if (prev?.shown?.kind === 'image') URL.revokeObjectURL(prev.shown.url);
          return {
            ...all,
            [tab.key]: {
              size: read.size,
              truncated: read.truncated,
              fullLoaded,
              shown,
            },
          };
        });
      } catch (error) {
        setContents((all) => ({
          ...all,
          [tab.key]: {
            size: 0,
            truncated: false,
            shown: null,
            error: (error as Error).message,
          },
        }));
      }
    },
    [styleOf],
  );

  useEffect(() => {
    if (activeTab && !contents[activeTab.key]) {
      void loadTabContent(activeTab);
    }
  }, [activeTab, contents, loadTabContent]);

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

  // Opens a place at a folder: the session's, or where the place starts. Tabs stay untouched.
  const go = useCallback(
    async (directory?: string | null) => {
      generation.current++;
      setFolders({});
      setSelected(null);
      setMessage(null);
      // A service whose image has no SFTP server has nothing to list; the panel says so instead.
      if (place.kind === 'server' && info && !info.server) {
        setRoot(null);
        return;
      }
      let where = directory ?? start(place);
      if (!where)
        try {
          where = await api().home(place.id);
        } catch (error) {
          setRoot(null);
          setMessage((error as Error).message);
          return;
        }
      setRoot(where);
      setCurrent(where);
      void load(where);
    },
    [place, start, load, info],
  );

  // Opens a file in a preview or pinned tab, and selects it in the tree when the tree is on the same place.
  const openFile = useCallback(
    (
      path: string,
      options: {
        targetPlace?: string;
        pin?: boolean;
        line?: number;
        endLine?: number;
        at?: number;
        reload?: boolean;
      } = {},
    ) => {
      const targetPlace = options.targetPlace ?? place.id;
      const targetStyle = styleOf(targetPlace);
      if (targetPlace === place.id) {
        setSelected(path);
        setCurrent(parentOf(targetStyle, path));
      }
      const key = tabKey(targetStyle, targetPlace, path);
      updateSessionTabs((prev) =>
        openTab(
          prev,
          { style: targetStyle, place: targetPlace, path },
          {
            pin: options.pin,
            line: options.line,
            endLine: options.endLine,
            at: options.at,
          },
        ),
      );
      setNarrowViewing(true);
      if (options.reload || !contentsRef.current[key]) {
        void loadTabContent({ key, place: targetPlace, path });
      }
    },
    [place.id, styleOf, updateSessionTabs, loadTabContent],
  );

  // Expands ancestors inside the existing root when possible instead of throwing away the project root.
  const expandInCurrentTree = useCallback(
    async (baseRoot: string, targetPath: string, isFile: boolean) => {
      const folderTarget = isFile ? parentOf(style, targetPath) : targetPath;
      const chain: string[] = [];
      for (let cursor = folderTarget; within(style, cursor, baseRoot);) {
        chain.unshift(cursor);
        if (
          (style === 'windows' ? cursor.toLowerCase() : cursor) ===
          (style === 'windows' ? baseRoot.toLowerCase() : baseRoot)
        )
          break;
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
          if (dir !== baseRoot) treeRef.current?.open(dir);
        }
        treeRef.current?.openParents(targetPath);
        void treeRef.current?.scrollTo(targetPath, 'smart');
      });
    },
    [folders, load, style],
  );

  // One of the session's folders on the service; Claude Code makes the one of its records only when it has some.
  async function openFolder(path: string, missing: string) {
    try {
      await api().stat(place.id, path);
    } catch {
      setMessage(missing);
      return;
    }
    await go(path);
  }

  // A path asked for opens its folder, and a file in a preview tab at its line/range; one in another place waits.
  const pending = useRef<{
    place: string;
    path: string;
    line?: number;
    endLine?: number;
    at?: number;
    folderOnly?: boolean;
  } | null>(null);
  const opened = useRef(false);

  async function reveal(
    path: string,
    line?: number,
    endLine?: number,
    at?: number,
    folderOnly = false,
  ) {
    let directory = true;
    try {
      directory = (await api().stat(place.id, path)).kind === 'directory';
    } catch (error) {
      setMessage((error as Error).message);
      return;
    }
    if (directory || folderOnly) {
      setNarrowViewing(false);
      const targetFolder = directory ? path : parentOf(style, path);
      if (root && within(style, path, root) && root !== path) {
        await expandInCurrentTree(root, path, !directory);
      } else {
        await go(targetFolder);
        setSelected(path);
      }
      return;
    }
    const preferredRoot = root && within(style, path, root) ? root : start(place);
    if (preferredRoot && within(style, path, preferredRoot)) {
      if (root !== preferredRoot) await go(preferredRoot);
      await expandInCurrentTree(preferredRoot, path, true);
    } else {
      await go(parentOf(style, path));
    }
    openFile(path, { targetPlace: place.id, pin: false, line, endLine, at });
  }

  // Reveals a breadcrumb folder or a tab's file in the tree, switching place only when explicitly asked.
  function revealInTree(targetPlaceId: string, targetPath: string, folderOnly: boolean) {
    if (targetPlaceId !== placeId) {
      pending.current = { place: targetPlaceId, path: targetPath, folderOnly };
      setPlaceId(targetPlaceId);
      return;
    }
    void reveal(targetPath, undefined, undefined, undefined, folderOnly);
  }

  useEffect(() => {
    if (!request) return;
    pending.current = {
      place: request.place,
      path: request.path,
      line: request.line,
      endLine: request.endLine,
      at: request.at,
    };
    if (request.place !== placeId) setPlaceId(request.place);
    else if (opened.current) {
      pending.current = null;
      void reveal(request.path, request.line, request.endLine, request.at);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [request?.at]);

  useEffect(() => {
    opened.current = true;
    const asked = pending.current;
    if (asked?.place === place.id) {
      pending.current = null;
      void reveal(asked.path, asked.line, asked.endLine, asked.at, asked.folderOnly);
      return;
    }
    void go();
    // A new session or place opens where it belongs; nothing else moves the panel.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionKey, place.id]);

  useEffect(() => {
    if (place.kind !== 'local' || !project) return setChanges(null);
    let live = true;
    void api()
      .changes(project)
      .then((found) => live && setChanges(found));
    return () => {
      live = false;
    };
  }, [place.kind, project, folders]);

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

  // Finished copies leave the list after a while; failed ones stay to be resumed.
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

  const refresh = () => {
    for (const directory of Object.keys(folders)) void load(directory);
    if (activeTab) void loadTabContent(activeTab);
  };

  const reloadAround = (paths: string[]) => {
    for (const directory of new Set(paths.map((path) => parentOf(style, path))))
      void load(directory);
  };

  const askFor = <T,>(requestAsk: (resolve: (value: T) => void) => Ask) =>
    new Promise<T>((resolve) =>
      setAsk(
        requestAsk((value) => {
          setAsk(null);
          resolve(value);
        }),
      ),
    );

  // Copies into a folder of a place, asking first when names there are taken.
  async function copy(
    from: { place: string; paths: string[] },
    to: { place: FilePlace; dir: string },
  ) {
    const names = from.paths.map((path) => baseName(styleOf(from.place), path));
    let conflict: 'replace' | 'skip' | 'resume' = 'replace';
    try {
      const taken = await api().exists(to.place.id, to.dir, names);
      const clashing = names.filter((_name, index) => taken[index]);
      if (clashing.length) {
        const answer = await askFor<'replace' | 'skip' | 'resume' | null>((resolve) => ({
          kind: 'conflict',
          names: clashing,
          resolve,
        }));
        if (!answer) return;
        conflict = answer;
      }
    } catch (error) {
      setMessage((error as Error).message);
      return;
    }
    const fromLabel = places.find((entry) => entry.id === from.place)?.label ?? '';
    run({
      label: t('files:transfer.label', {
        what: names.length === 1 ? names[0] : t('files:items', { count: names.length }),
        from: fromLabel,
        to: to.place.label,
      }),
      request: {
        from: { target: from.place, paths: from.paths },
        to: { target: to.place.id, dir: to.dir },
        conflict,
      },
    });
  }

  function run({ label, request: transferRequest }: Pick<Transfer, 'label' | 'request'>) {
    const id = crypto.randomUUID();
    setTransfers((all) => [
      ...all,
      { id, label, request: transferRequest, done: 0, total: 0, state: 'running' },
    ]);
    const finish = (change: Partial<Transfer>) =>
      setTransfers((all) =>
        all.map((transfer) => (transfer.id === id ? { ...transfer, ...change } : transfer)),
      );
    api()
      .transfer(id, transferRequest)
      .then(
        (result) => {
          if (result.cancelled) return finish({ state: 'cancelled' });
          finish({ state: 'done', done: result.bytes, total: result.bytes });
          if (transferRequest.to.target === place.id) void load(transferRequest.to.dir);
        },
        (error: Error) => finish({ state: 'failed', error: error.message }),
      );
  }

  async function makeFolder(directory: string) {
    const name = await askFor<string | null>((resolve) => ({
      kind: 'name',
      title: t('files:newFolder'),
      value: '',
      resolve,
    }));
    if (!name) return;
    await act(
      () => api().mkdir(place.id, joinPath(style, directory, name)),
      [joinPath(style, directory, name)],
    );
  }

  async function renameEntry(path: string) {
    const name = await askFor<string | null>((resolve) => ({
      kind: 'name',
      title: t('files:rename'),
      value: baseName(style, path),
      resolve,
    }));
    if (!name || name === baseName(style, path)) return;
    const to = joinPath(style, parentOf(style, path), name);
    await act(() => api().rename(place.id, path, to), [path]);
    updateSessionTabs((prev) => renameTabs(prev, style, place.id, path, to));
    if (selected === path) setSelected(to);
  }

  async function removeEntries(paths: string[]) {
    const yes = await askFor<boolean>((resolve) => ({
      kind: 'confirm',
      title: t('files:delete.title'),
      text:
        paths.length === 1
          ? t(place.kind === 'local' ? 'files:delete.one' : 'files:delete.oneRemote', {
              name: baseName(style, paths[0]!),
            })
          : t('files:delete.many', { count: paths.length }),
      resolve,
    }));
    if (!yes) return;
    await act(() => api().remove(place.id, paths), paths);
    updateSessionTabs((prev) => removeTabsUnder(prev, style, place.id, paths));
  }

  async function act(change: () => Promise<unknown>, around: string[]) {
    try {
      await change();
      setMessage(null);
    } catch (error) {
      setMessage((error as Error).message);
    }
    reloadAround(around);
  }

  async function upload(directory: string) {
    const paths = await window.desktop!.chooseFiles();
    if (paths.length) await copy({ place: 'local', paths }, { place, dir: directory });
  }

  async function downloadFrom(fromPlaceId: string, paths: string[]) {
    const folder = await api().chooseFolder();
    if (folder) await copy({ place: fromPlaceId, paths }, { place: places[0]!, dir: folder });
  }

  function dropped(event: DragEvent, directory: string) {
    event.preventDefault();
    event.stopPropagation();
    const paths = [...event.dataTransfer.files]
      .map((file) => window.desktop!.pathForFile(file))
      .filter(Boolean);
    if (paths.length) void copy({ place: 'local', paths }, { place, dir: directory });
  }

  function entryMenu(event: ReactMouseEvent, path: string, directory: boolean) {
    event.preventDefault();
    event.stopPropagation();
    const into = directory ? path : parentOf(style, path);
    const local = place.kind === 'local';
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
          : [
              {
                label: t('files:download'),
                icon: <Download />,
                run: () => void downloadFrom(place.id, [path]),
              },
            ]),
        {
          label: t('files:copy'),
          icon: <Copy />,
          separated: true,
          run: () => setClipboard({ place: place.id, paths: [path] }),
        },
        ...(clipboard && directory
          ? [
              {
                label: t('files:paste'),
                icon: <ClipboardPaste />,
                run: () => void copy(clipboard, { place, dir: into }),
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
      ],
    });
  }

  function blankMenu(event: ReactMouseEvent, directory: string) {
    event.preventDefault();
    setMenu({
      x: event.clientX,
      y: event.clientY,
      items: [
        ...(clipboard
          ? [
              {
                label: t('files:paste'),
                icon: <ClipboardPaste />,
                run: () => void copy(clipboard, { place, dir: directory }),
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

  function tabContextMenu(event: ReactMouseEvent, tab: FileTab, index: number) {
    event.preventDefault();
    event.stopPropagation();
    setMenu({
      x: event.clientX,
      y: event.clientY,
      items: [
        {
          label: t('files:tab.close'),
          icon: <X />,
          run: () => updateSessionTabs((prev) => closeTab(prev, tab.key)),
        },
        {
          label: t('files:tab.closeOthers'),
          disabled: tabsState.tabs.length <= 1,
          run: () => updateSessionTabs((prev) => closeOtherTabs(prev, tab.key)),
        },
        {
          label: t('files:tab.closeRight'),
          disabled: index >= tabsState.tabs.length - 1,
          run: () => updateSessionTabs((prev) => closeTabsToRight(prev, tab.key)),
        },
        {
          label: t('files:copyPath'),
          icon: <Copy />,
          separated: true,
          run: () => void copyText(tab.path),
        },
        {
          label: t('files:tab.revealInTree'),
          icon: <FolderSearch />,
          run: () => revealInTree(tab.place, tab.path, true),
        },
      ],
    });
  }

  // Reuses linkActions.ts for local files and offers SFTP equivalents on remote tabs.
  async function openSplitMenu(event: ReactMouseEvent<HTMLButtonElement>, tab: FileTab) {
    const rect = event.currentTarget.getBoundingClientRect();
    const content = contents[tab.key];
    const isCode =
      content?.shown?.kind === 'text' ||
      (content?.shown?.kind === 'markdown' && Boolean(tab.source));
    const treeItem: MenuItem = {
      label: t('files:tab.revealInTree'),
      icon: <FolderSearch />,
      run: () => revealInTree(tab.place, tab.path, true),
    };
    const gotoItem: MenuItem[] = isCode
      ? [
          {
            label: t('files:goto.open'),
            icon: <CornerDownLeft />,
            hint: isMac ? '⌘G' : 'Ctrl+G',
            run: () => setGotoSignal((value) => value + 1),
          },
        ]
      : [];

    if (tab.place === 'local') {
      const built = await linkMenu(
        { kind: 'path', path: tab.path, line: tab.line, endLine: tab.endLine },
        (said) => said && setMessage(said),
        (text) => void copyText(text),
      );
      const iconForLabel = (label: string): ReactNode => {
        if (label === t('session:link.reveal')) return <FolderSearch />;
        if (label === t('session:link.copyPath')) return <Copy />;
        if (label === t('session:link.copyContent')) return <FileText />;
        if (label === t('session:link.saveAs')) return <Download />;
        if (
          label === t('session:link.open') ||
          label === t('session:link.openDefault') ||
          label === t('session:link.openWith') ||
          label === t('session:link.openFolder')
        )
          return <SquareArrowOutUpRight />;
        return <Code2 />;
      };
      setMenu({
        x: rect.right,
        y: rect.bottom + 4,
        heading: built.heading,
        items: [
          ...built.items.map((item) => ({ ...item, icon: item.icon ?? iconForLabel(item.label) })),
          { ...treeItem, separated: true },
          ...gotoItem,
        ],
      });
      return;
    }

    const textBody =
      content?.shown?.kind === 'text' || content?.shown?.kind === 'markdown'
        ? content.shown.text
        : null;
    setMenu({
      x: rect.right,
      y: rect.bottom + 4,
      items: [
        {
          label: t('files:downloadHere'),
          icon: <Download />,
          run: () => void downloadFrom(tab.place, [tab.path]),
        },
        {
          label: t('files:copyPath'),
          icon: <Copy />,
          separated: true,
          run: () => void copyText(tab.path),
        },
        ...(textBody !== null
          ? [
              {
                label: t('session:link.copyContent'),
                icon: <Copy />,
                run: () => void copyText(textBody),
              },
            ]
          : []),
        { ...treeItem, separated: true },
        ...gotoItem,
      ],
    });
  }

  const changed = useMemo(() => {
    if (!changes || !project) return new Map<string, string>();
    return new Map(
      changes.map((change) => [
        joinPath(
          style,
          project,
          change.path.replaceAll('/', style === 'windows' ? '\\' : '/').replace(/[\\/]$/, ''),
        ),
        change.status,
      ]),
    );
  }, [changes, project, style]);

  // Tracks which files on the current place are open in tabs so the tree highlights them.
  const openTabPaths = useMemo(() => {
    const map = new Map<string, 'active' | 'open'>();
    for (const tab of tabsState.tabs) {
      if (tab.place !== place.id) continue;
      const key = style === 'windows' ? tab.path.toLowerCase() : tab.path;
      map.set(key, tab.key === tabsState.active ? 'active' : 'open');
    }
    return map;
  }, [tabsState, place.id, style]);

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

  const rowContextRef = useRef({
    style,
    placeKind: place.kind,
    selected,
    changed,
    folders,
    openTabPaths,
    aliasMark,
    dropped,
    openFile,
    setCurrent,
    entryMenu,
  });
  rowContextRef.current = {
    style,
    placeKind: place.kind,
    selected,
    changed,
    folders,
    openTabPaths,
    aliasMark,
    dropped,
    openFile,
    setCurrent,
    entryMenu,
  };

  const Row = useCallback(({ node, style: position }: NodeRendererProps<Node>) => {
    const ctx = rowContextRef.current;
    const directory = isDirectory(node.data.entry);
    const status = ctx.changed.get(node.id);
    const folder = ctx.folders[node.id];
    const lookupKey = ctx.style === 'windows' ? node.id.toLowerCase() : node.id;
    const tabMark = ctx.openTabPaths.get(lookupKey);
    const indentPx = Number.parseFloat(String(position.paddingLeft ?? 0)) || 0;
    return (
      <div
        style={{ ...position, paddingLeft: `${indentPx + 6}px` }}
        className={[
          'file-row',
          node.id === ctx.selected ? 'selected' : '',
          tabMark === 'active' ? 'active-tab' : tabMark === 'open' ? 'open-tab' : '',
          node.isFocused ? 'focused' : '',
        ]
          .filter(Boolean)
          .join(' ')}
        role="treeitem"
        aria-expanded={directory ? node.isOpen : undefined}
        aria-selected={node.id === ctx.selected || tabMark === 'active'}
        draggable={ctx.placeKind === 'local' && !directory}
        title={node.id}
        onDragStart={(event) => {
          event.preventDefault();
          api().drag(node.id);
        }}
        onDragOver={(event) => {
          if (directory && event.dataTransfer.types.includes('Files')) event.preventDefault();
        }}
        onDrop={(event) => directory && ctx.dropped(event, node.id)}
        onClick={(event) => {
          if (directory) {
            node.toggle();
            ctx.setCurrent(node.id);
          } else {
            ctx.openFile(node.id, { pin: event.detail >= 2 });
          }
        }}
        onDoubleClick={() => {
          if (!directory) ctx.openFile(node.id, { pin: true });
        }}
        onContextMenu={(event) => ctx.entryMenu(event, node.id, directory)}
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
        {iconOf(node.data.name, directory, node.isOpen)}
        <span className="file-name">{node.data.name}</span>
        {directory && ctx.aliasMark(node.data.name)}
        {directory && node.isOpen && folder?.error && (
          <small className="file-error">{folder.error}</small>
        )}
        {tabMark === 'open' && !status && <span className="file-open-dot" aria-hidden="true" />}
        {status && (
          <span className={`file-status status-${status === '?' ? 'new' : status}`}>
            {status === '?' ? 'U' : status}
          </span>
        )}
      </div>
    );
  }, []);

  const treeBox = useRef<HTMLDivElement>(null);
  const [treeHeight, setTreeHeight] = useState(300);
  useEffect(() => {
    const box = treeBox.current;
    if (!box) return;
    const observer = new ResizeObserver(() => setTreeHeight(Math.max(120, box.clientHeight - 6)));
    observer.observe(box);
    return () => observer.disconnect();
  }, [layout, narrowViewing]);

  const crumbList = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const list = crumbList.current;
    if (list) list.scrollLeft = list.scrollWidth;
  }, [root, layout]);

  // Keeps the active tab scrolled into view when opening or switching tabs.
  const tabBarRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!activeTab || !tabBarRef.current) return;
    const activeEl = tabBarRef.current.querySelector<HTMLElement>('.file-tab.active');
    activeEl?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [activeTab?.key, tabsState.tabs.length]);

  // Measures the file header's breadcrumb width so middle segments collapse into "…" cleanly.
  const viewerCrumbsRef = useRef<HTMLElement>(null);
  const [viewerCrumbsWidth, setViewerCrumbsWidth] = useState(360);
  useEffect(() => {
    const box = viewerCrumbsRef.current;
    if (!box) return;
    setViewerCrumbsWidth(box.clientWidth || 360);
    const observer = new ResizeObserver(() => {
      if (box.clientWidth > 0) setViewerCrumbsWidth(box.clientWidth);
    });
    observer.observe(box);
    return () => observer.disconnect();
  }, [activeTab?.key, layout, narrowViewing]);

  const rootFolder = root ? folders[root] : undefined;
  const narrow = layout === 'narrow';
  const previewing = narrow && narrowViewing && !!activeTab;
  // The service's image is older than the file panel: it has no SFTP server.
  const outdated = place.kind === 'server' && !!info && !info.server;
  const unprotected =
    place.kind === 'server' && info && info.server && !info.protected && !noticeClosed;

  function triggerFind() {
    if (!activeTab) return;
    const content = contents[activeTab.key];
    if (!content?.shown || content.shown.kind === 'image' || content.shown.kind === 'binary')
      return;
    if (content.shown.kind === 'markdown' && !activeTab.source) {
      updateSessionTabs((prev) => updateTab(prev, activeTab.key, { pinned: true, source: true }));
    } else {
      updateSessionTabs((prev) => pinTab(prev, activeTab.key));
    }
    setFindOpen(true);
    setFindFocusAt((value) => value + 1);
  }

  function toggleWordWrap() {
    setWordWrap((prev) => {
      const next = !prev;
      localStorage.setItem(WRAP_STORAGE_KEY, next ? 'on' : 'off');
      return next;
    });
  }

  // Intercepts Ctrl/Cmd+F when focus is inside the file panel (or when expanded to a full page) so it searches the
  // open file rather than the conversation behind it.
  const canSearchActive =
    !!activeTab &&
    (contents[activeTab.key]?.shown?.kind === 'text' ||
      contents[activeTab.key]?.shown?.kind === 'markdown');

  useEffect(() => {
    if (layout !== 'page' || !canSearchActive) return;
    const onWindowKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || document.querySelector('dialog[open]')) return;
      const mod = isMac ? event.metaKey : event.ctrlKey;
      if (mod && !event.altKey && !event.shiftKey && event.code === 'KeyF') {
        event.preventDefault();
        triggerFind();
      }
    };
    window.addEventListener('keydown', onWindowKey, true);
    return () => window.removeEventListener('keydown', onWindowKey, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [layout, canSearchActive, activeTab?.key, activeTab?.source]);

  function handlePanelKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (event.defaultPrevented) return;
    const mod = isMac ? event.metaKey : event.ctrlKey;
    if (mod && !event.altKey && !event.shiftKey && event.code === 'KeyF' && canSearchActive) {
      event.preventDefault();
      triggerFind();
    }
  }

  const tree = (
    <div className="file-tree-pane">
      <label className="file-filter">
        <Search className="file-filter-icon" />
        <input
          placeholder={t('files:filterHint')}
          aria-label={t('files:filter')}
          value={filter}
          onChange={(event) => setFilter(event.target.value)}
        />
        {filter && (
          <button
            type="button"
            className="file-filter-clear"
            aria-label={t('common:close')}
            onClick={() => setFilter('')}
          >
            <X />
          </button>
        )}
      </label>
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
              const lookupKey = style === 'windows' ? path.toLowerCase() : path;
              const tabMark = openTabPaths.get(lookupKey);
              return (
                <button
                  type="button"
                  key={change.path}
                  className={[
                    'file-row change',
                    path === selected ? 'selected' : '',
                    tabMark === 'active' ? 'active-tab' : tabMark === 'open' ? 'open-tab' : '',
                  ]
                    .filter(Boolean)
                    .join(' ')}
                  title={change.path}
                  onClick={() => !change.path.endsWith('/') && openFile(path, { pin: false })}
                  onDoubleClick={() => !change.path.endsWith('/') && openFile(path, { pin: true })}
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
        onDragOver={(event) => event.dataTransfer.types.includes('Files') && event.preventDefault()}
        onDrop={(event) => root && dropped(event, root)}
        onKeyDown={(event) => {
          if (event.key !== 'Enter') return;
          const target = event.target as HTMLElement;
          if (target.closest('input, textarea, select, button')) return;
          const focused = treeRef.current?.focusedNode;
          if (!focused) return;
          event.preventDefault();
          if (isDirectory(focused.data.entry)) {
            focused.toggle();
            setCurrent(focused.id);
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
          <Tree<Node>
            ref={treeRef}
            data={data}
            width="100%"
            height={treeHeight}
            rowHeight={24}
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
              if (!isDirectory(node.data.entry)) openFile(node.id, { pin: false });
            }}
            onToggle={(id) => {
              if (!folders[id]) void load(id);
            }}
          >
            {Row}
          </Tree>
        )}
      </div>
    </div>
  );

  const listFolder = current && folders[current]?.entries ? current : root;
  const list = layout === 'page' && listFolder && (
    <div
      className="file-list"
      onContextMenu={(event) => blankMenu(event, listFolder)}
      onDragOver={(event) => event.dataTransfer.types.includes('Files') && event.preventDefault()}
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
            const lookupKey = style === 'windows' ? path.toLowerCase() : path;
            const tabMark = openTabPaths.get(lookupKey);
            return (
              <tr
                key={entry.name}
                className={
                  path === selected || tabMark === 'active'
                    ? 'selected'
                    : tabMark === 'open'
                      ? 'open-tab'
                      : ''
                }
                onClick={(event) =>
                  directory
                    ? (setCurrent(path), folders[path] || void load(path))
                    : openFile(path, { pin: event.detail >= 2 })
                }
                onDoubleClick={() => !directory && openFile(path, { pin: true })}
                onContextMenu={(event) => entryMenu(event, path, directory)}
              >
                <td>
                  <div>
                    {iconOf(entry.name, directory)}
                    <span>{entry.name}</span>
                    {directory && aliasMark(entry.name)}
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
  const breadcrumbSteps = useMemo(
    () => (activeTab ? fileBreadcrumbs(activeStyle, activeTab.path, activeProject) : []),
    [activeTab, activeStyle, activeProject],
  );
  const collapsedCrumbs = useMemo(
    () => collapseBreadcrumbs(breadcrumbSteps, viewerCrumbsWidth),
    [breadcrumbSteps, viewerCrumbsWidth],
  );
  const showingCode =
    activeContent?.shown?.kind === 'text' ||
    (activeContent?.shown?.kind === 'markdown' && Boolean(activeTab?.source));

  const renderCrumbStep = (step: (typeof breadcrumbSteps)[number], isLast: boolean) =>
    isLast ? (
      <span className="file-viewer-crumb current" key={step.path} title={step.path}>
        {iconOf(step.label)}
        <b className="file-viewer-crumb-name">{step.label}</b>
      </span>
    ) : (
      <button
        type="button"
        className="file-viewer-crumb"
        key={step.path}
        title={step.path}
        onClick={() => activeTab && revealInTree(activeTab.place, step.path, true)}
      >
        <span>{step.label}</span>
      </button>
    );

  const previewPane = activeTab ? (
    <section className="file-preview" aria-label={t('files:previewLabel')}>
      <div
        className="file-tabs"
        role="tablist"
        aria-label={t('files:tab.list')}
        ref={tabBarRef}
        onWheel={(event) => {
          if (event.deltaY && !event.deltaX && tabBarRef.current) {
            tabBarRef.current.scrollLeft += event.deltaY;
          }
        }}
      >
        {tabsState.tabs.map((tab, index) => {
          const tabStyle = styleOf(tab.place);
          const name = baseName(tabStyle, tab.path);
          const isActive = tab.key === activeTab.key;
          const tabPlace = places.find((entry) => entry.id === tab.place);
          const foreign = tab.place !== place.id;
          const modified = tab.place === 'local' && Boolean(changed.get(tab.path));
          return (
            <div
              key={tab.key}
              role="tab"
              tabIndex={isActive ? 0 : -1}
              aria-selected={isActive}
              className={`file-tab ${isActive ? 'active' : ''} ${tab.pinned ? 'pinned' : 'preview'}`}
              title={foreign && tabPlace ? `${tabPlace.label} · ${tab.path}` : tab.path}
              onMouseDown={(event) => {
                if (event.button === 1) event.preventDefault();
              }}
              onAuxClick={(event) => {
                if (event.button === 1) {
                  event.preventDefault();
                  updateSessionTabs((prev) => closeTab(prev, tab.key));
                }
              }}
              onClick={(event) =>
                updateSessionTabs((prev) =>
                  event.detail >= 2
                    ? pinTab(activateTab(prev, tab.key), tab.key)
                    : activateTab(prev, tab.key),
                )
              }
              onDoubleClick={() => updateSessionTabs((prev) => pinTab(prev, tab.key))}
              onKeyDown={(event) => {
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault();
                  updateSessionTabs((prev) => activateTab(prev, tab.key));
                }
              }}
              onContextMenu={(event) => tabContextMenu(event, tab, index)}
            >
              {iconOf(name)}
              <span className="file-tab-name">{name}</span>
              {modified && <span className="file-tab-modified" title={t('files:changed')} />}
              {foreign && tabPlace && (
                <span
                  className="file-tab-device"
                  title={t('files:tab.onDevice', { place: tabPlace.label })}
                >
                  {placeIcon(tabPlace)}
                </span>
              )}
              <button
                type="button"
                className="file-tab-close"
                title={t('files:tab.close')}
                aria-label={`${t('files:tab.close')} ${name}`}
                onClick={(event) => {
                  event.stopPropagation();
                  updateSessionTabs((prev) => closeTab(prev, tab.key));
                }}
              >
                <X />
              </button>
            </div>
          );
        })}
      </div>

      <header className="file-preview-head">
        {narrow && (
          <IconButton title={t('files:backToFolder')} onClick={() => setNarrowViewing(false)}>
            <ArrowLeft />
          </IconButton>
        )}
        <nav
          className="file-viewer-crumbs"
          aria-label={t('files:crumbs.path')}
          ref={viewerCrumbsRef}
        >
          {collapsedCrumbs.head.map((step, index) =>
            renderCrumbStep(
              step,
              collapsedCrumbs.collapsed.length === 0 &&
                collapsedCrumbs.tail.length === 0 &&
                index === collapsedCrumbs.head.length - 1,
            ),
          )}
          {collapsedCrumbs.collapsed.length > 0 && (
            <button
              type="button"
              className="file-viewer-crumb ellipsis"
              title={t('files:crumbs.more')}
              aria-label={t('files:crumbs.more')}
              onClick={(event) => {
                const rect = event.currentTarget.getBoundingClientRect();
                setMenu({
                  x: rect.left,
                  y: rect.bottom + 4,
                  items: collapsedCrumbs.collapsed.map((step) => ({
                    label: step.label,
                    icon: <Folder className="file-icon folder" />,
                    run: () => revealInTree(activeTab.place, step.path, true),
                  })),
                });
              }}
            >
              <Ellipsis />
            </button>
          )}
          {collapsedCrumbs.tail.map((step, index) =>
            renderCrumbStep(step, index === collapsedCrumbs.tail.length - 1),
          )}
        </nav>

        <div className="file-viewer-actions">
          {activeContent?.shown?.kind === 'markdown' && (
            <IconButton
              title={activeTab.source ? t('files:rendered') : t('files:source')}
              className={activeTab.source ? 'active' : ''}
              onClick={() =>
                updateSessionTabs((prev) =>
                  updateTab(prev, activeTab.key, { pinned: true, source: !activeTab.source }),
                )
              }
            >
              {activeTab.source ? <BookOpen /> : <Code2 />}
            </IconButton>
          )}
          {showingCode && (
            <IconButton
              title={t('files:wordWrap')}
              className={wordWrap ? 'active' : ''}
              onClick={toggleWordWrap}
            >
              <WrapText />
            </IconButton>
          )}
          {canSearchActive && (
            <IconButton
              title={t('files:find.open')}
              className={findOpen && showingCode ? 'active' : ''}
              onClick={() => {
                if (findOpen && showingCode) setFindOpen(false);
                else triggerFind();
              }}
            >
              <Search />
            </IconButton>
          )}
          <div className="file-open-split">
            {activeTab.place === 'local' ? (
              <button
                type="button"
                className="icon-button split-main"
                title={t('files:openDefault')}
                aria-label={t('files:openDefault')}
                onClick={() =>
                  void followLink(
                    {
                      kind: 'path',
                      path: activeTab.path,
                      line: activeTab.line,
                      endLine: activeTab.endLine,
                    },
                    (said) => said && setMessage(said),
                  )
                }
              >
                <SquareArrowOutUpRight />
              </button>
            ) : (
              <button
                type="button"
                className="icon-button split-main"
                title={t('files:downloadHere')}
                aria-label={t('files:downloadHere')}
                onClick={() => void downloadFrom(activeTab.place, [activeTab.path])}
              >
                <Download />
              </button>
            )}
            <button
              type="button"
              className="icon-button split-arrow"
              title={t('files:openMore')}
              aria-label={t('files:openMore')}
              onClick={(event) => void openSplitMenu(event, activeTab)}
            >
              <ChevronDown />
            </button>
          </div>
        </div>
      </header>

      {activeContent?.truncated && activeContent.shown?.kind !== 'image' && (
        <div className="file-truncated">
          <span>
            {t('files:truncated')}
            {activeContent.size ? ` (${formatSize(activeContent.size)})` : ''}
          </span>
          {!activeContent.fullLoaded && activeContent.size <= FULL_READ_LIMIT && (
            <button
              type="button"
              className="link-button"
              onClick={() => void loadTabContent(activeTab, FULL_READ_LIMIT, true)}
            >
              {t('files:loadFull')}
            </button>
          )}
        </div>
      )}

      <div className={`file-preview-body ${showingCode ? 'is-code' : ''}`}>
        {renderViewerBody(activeTab, activeContent)}
      </div>
    </section>
  ) : layout !== 'narrow' ? (
    <section className="file-preview empty" aria-label={t('files:previewLabel')}>
      <span className="file-state-badge">
        <FolderOpen />
      </span>
      <b>{t('files:choosePreview')}</b>
      <span className="file-empty-hint">{t('files:choosePreviewHint')}</span>
    </section>
  ) : null;

  function renderViewerBody(tab: FileTab, content: TabContent | undefined): ReactNode {
    const tabStyle = styleOf(tab.place);
    const fileName = baseName(tabStyle, tab.path);
    if (content?.error)
      return (
        <div className="file-state error" role="alert">
          <span className="file-state-badge">
            <AlertCircle />
          </span>
          <p className="file-empty-note">{content.error}</p>
          <button
            type="button"
            className="button secondary compact"
            onClick={() => void loadTabContent(tab)}
          >
            <RefreshCw />
            <span>{t('files:refresh')}</span>
          </button>
        </div>
      );
    if (!content?.shown)
      return (
        <div className="file-state loading" role="status">
          <LoaderCircle className="file-spin" />
          <p className="file-empty-note">{t('files:reading')}</p>
        </div>
      );
    const shown = content.shown;
    if (shown.kind === 'image')
      return (
        <div className="file-image-stage">
          <img className="file-image" src={shown.url} alt={fileName} />
          <span className="file-image-caption">
            {fileName} · {formatSize(content.size)}
          </span>
        </div>
      );
    if (shown.kind === 'binary')
      return (
        <div className="file-state" role="note">
          <span className="file-state-badge">{iconOf(fileName)}</span>
          <b>{t('files:noPreview')}</b>
          <span className="file-empty-hint">
            {t('files:binaryHint')}
            {content.size ? ` · ${formatSize(content.size)}` : ''}
          </span>
          <div className="file-state-actions">
            {tab.place === 'local' ? (
              <button
                type="button"
                className="button secondary compact"
                onClick={() =>
                  void followLink(
                    { kind: 'path', path: tab.path },
                    (said) => said && setMessage(said),
                  )
                }
              >
                <SquareArrowOutUpRight />
                <span>{t('files:openDefault')}</span>
              </button>
            ) : (
              <button
                type="button"
                className="button secondary compact"
                onClick={() => void downloadFrom(tab.place, [tab.path])}
              >
                <Download />
                <span>{t('files:downloadHere')}</span>
              </button>
            )}
          </div>
        </div>
      );
    if (shown.kind === 'markdown' && !tab.source) {
      const localContext =
        tab.place === 'local'
          ? { projectPath: parentOf(tabStyle, tab.path), here: true, browser: false }
          : null;
      return (
        <div className="file-markdown message-content">
          <LinkPlace.Provider value={localContext}>
            <RichText text={shown.text} />
          </LinkPlace.Provider>
        </div>
      );
    }
    return (
      <Suspense
        fallback={
          <div className="file-state loading" role="status">
            <LoaderCircle className="file-spin" />
            <p className="file-empty-note">{t('files:reading')}</p>
          </div>
        }
      >
        <CodeViewer
          path={tab.path}
          text={shown.text}
          wordWrap={wordWrap}
          line={tab.line}
          endLine={tab.endLine}
          lineAt={tab.lineAt}
          findOpen={findOpen}
          findFocusAt={findFocusAt}
          gotoSignal={gotoSignal}
          onFindOpenChange={setFindOpen}
          onInteract={() => updateSessionTabs((prev) => pinTab(prev, tab.key))}
          onSelectRange={(nextLine, nextEnd) =>
            updateSessionTabs((prev) =>
              updateTab(prev, tab.key, {
                pinned: true,
                line: nextLine,
                endLine: nextEnd,
                lineAt: (tab.lineAt ?? 0) + 1,
              }),
            )
          }
        />
      </Suspense>
    );
  }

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
            className={entry.id === place.id ? 'active' : ''}
            onClick={() => setPlaceId(entry.id)}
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
          onChange={(event) => setPlaceId(event.target.value)}
        >
          {places.map((entry) => (
            <option key={entry.id} value={entry.id}>
              {entry.label}
            </option>
          ))}
        </select>
      </label>
    );

  return (
    <div className={`file-panel layout-${layout}`} onKeyDown={handlePanelKeyDown}>
      <header className="file-panel-head">
        {placesBar}
        <span className="grow" />
        <HelpLink article="files" title={t('files:help')} />
        <IconButton
          title={t('files:uploadFiles')}
          disabled={!root}
          onClick={() => root && void upload(current ?? root)}
        >
          <Upload />
        </IconButton>
        <IconButton
          title={t('files:newFolder')}
          disabled={!root}
          onClick={() => root && void makeFolder(current ?? root)}
        >
          <FolderPlus />
        </IconButton>
        <IconButton title={t('files:refresh')} onClick={refresh}>
          <RefreshCw />
        </IconButton>
        <IconButton
          title={layout === 'page' ? t('files:toSide') : t('files:toPage')}
          onClick={() => setPage(layout !== 'page')}
        >
          {layout === 'page' ? <Minimize2 /> : <Maximize2 />}
        </IconButton>
        <IconButton title={t('files:close')} onClick={close}>
          <X />
        </IconButton>
      </header>
      {root && !previewing && (
        <nav className="file-crumbs" aria-label={t('files:current')}>
          <IconButton
            title={t('files:up')}
            disabled={parentOf(style, root) === root}
            onClick={() => void go(parentOf(style, root))}
          >
            <ArrowUp />
          </IconButton>
          <span className="file-crumb-list" ref={crumbList}>
            {crumbs(style, root).map((step, index, all) => (
              <button
                type="button"
                key={step.path}
                className={index === all.length - 1 ? 'current' : ''}
                onClick={() => index < all.length - 1 && void go(step.path)}
              >
                <span>{step.label}</span>
                {aliasMark(step.label)}
              </button>
            ))}
          </span>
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
                onClick={() =>
                  void openFolder(sessionFolders.records, t('files:folders.noRecords'))
                }
              >
                <Brain />
              </IconButton>
            </span>
          )}
        </nav>
      )}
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
      {message && (
        <div className="file-message" role="alert">
          <span>{message}</span>
          <IconButton title={t('files:closeNotice')} onClick={() => setMessage(null)}>
            <X />
          </IconButton>
        </div>
      )}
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
