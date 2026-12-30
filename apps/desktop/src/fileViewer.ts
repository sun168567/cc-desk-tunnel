import { baseName, crumbs, parentOf, within } from './files.ts';
import type { FilePlace } from './files.ts';

// Pure logic for the file panel's viewer: language recognition, file icon classification, VS Code-style preview and
// pinned tabs, and project-relative breadcrumbs with middle-segment folding. Kept free of React and CodeMirror so
// that the main bundle stays light and every rule can be unit-tested directly under node:test.

export type CodeLanguage =
  | 'ts'
  | 'tsx'
  | 'js'
  | 'jsx'
  | 'json'
  | 'css'
  | 'scss'
  | 'html'
  | 'xml'
  | 'markdown'
  | 'python'
  | 'go'
  | 'rust'
  | 'java'
  | 'kotlin'
  | 'cpp'
  | 'csharp'
  | 'sql'
  | 'yaml'
  | 'toml'
  | 'shell'
  | 'powershell'
  | 'dockerfile'
  | 'ini';

const EXACT_LANGUAGE: Record<string, CodeLanguage> = {
  dockerfile: 'dockerfile',
  containerfile: 'dockerfile',
  'cargo.lock': 'toml',
  pipfile: 'toml',
  'poetry.lock': 'toml',
  'uv.lock': 'toml',
  bashrc: 'shell',
  '.bashrc': 'shell',
  '.bash_profile': 'shell',
  '.zshrc': 'shell',
  '.profile': 'shell',
  '.editorconfig': 'ini',
  '.gitconfig': 'ini',
  '.npmrc': 'ini',
  '.env': 'ini',
  '.prettierrc': 'json',
  '.eslintrc': 'json',
  '.babelrc': 'json',
  'tsconfig.json': 'json',
  'jsconfig.json': 'json',
};

const EXT_LANGUAGE: Record<string, CodeLanguage> = {
  ts: 'ts',
  mts: 'ts',
  cts: 'ts',
  tsx: 'tsx',
  js: 'js',
  mjs: 'js',
  cjs: 'js',
  jsx: 'jsx',
  json: 'json',
  jsonc: 'json',
  json5: 'json',
  webmanifest: 'json',
  css: 'css',
  scss: 'scss',
  sass: 'scss',
  less: 'scss',
  html: 'html',
  htm: 'html',
  xhtml: 'html',
  vue: 'html',
  svelte: 'html',
  xml: 'xml',
  svg: 'xml',
  plist: 'xml',
  csproj: 'xml',
  props: 'xml',
  targets: 'xml',
  xaml: 'xml',
  md: 'markdown',
  markdown: 'markdown',
  mdx: 'markdown',
  py: 'python',
  pyi: 'python',
  pyw: 'python',
  go: 'go',
  rs: 'rust',
  java: 'java',
  gradle: 'java',
  kt: 'kotlin',
  kts: 'kotlin',
  c: 'cpp',
  h: 'cpp',
  cc: 'cpp',
  cpp: 'cpp',
  cxx: 'cpp',
  hpp: 'cpp',
  hh: 'cpp',
  ino: 'cpp',
  cs: 'csharp',
  csx: 'csharp',
  sql: 'sql',
  yml: 'yaml',
  yaml: 'yaml',
  toml: 'toml',
  sh: 'shell',
  bash: 'shell',
  zsh: 'shell',
  ksh: 'shell',
  ps1: 'powershell',
  psm1: 'powershell',
  psd1: 'powershell',
  dockerfile: 'dockerfile',
  ini: 'ini',
  cfg: 'ini',
  conf: 'ini',
  properties: 'ini',
};

// Picks the syntax grammar for a file by its name or extension; null leaves plain text with line numbers.
export function codeLanguageOf(filePath: string): CodeLanguage | null {
  const name = filePath.split(/[\\/]/).pop() ?? filePath;
  const lower = name.toLowerCase();
  if (EXACT_LANGUAGE[lower]) return EXACT_LANGUAGE[lower]!;
  if (/^(?:dockerfile|containerfile)\..+$/i.test(lower)) return 'dockerfile';
  if (/^\.env\..+$/i.test(lower)) return 'ini';
  const dot = lower.lastIndexOf('.');
  if (dot <= 0) return null;
  return EXT_LANGUAGE[lower.slice(dot + 1)] ?? null;
}

export type FileIconKind =
  | 'folder'
  | 'ts'
  | 'js'
  | 'json'
  | 'style'
  | 'markup'
  | 'markdown'
  | 'python'
  | 'go'
  | 'rust'
  | 'jvm'
  | 'systems'
  | 'sql'
  | 'config'
  | 'shell'
  | 'image'
  | 'archive'
  | 'text'
  | 'file';

export function fileIconKind(name: string, directory = false): FileIconKind {
  if (directory) return 'folder';
  if (/\.(png|jpe?g|gif|webp|bmp|ico|svg|avif)$/i.test(name)) return 'image';
  if (/\.(zip|tar|gz|tgz|bz2|xz|7z|rar|zst)$/i.test(name)) return 'archive';
  const language = codeLanguageOf(name);
  switch (language) {
    case 'ts':
    case 'tsx':
      return 'ts';
    case 'js':
    case 'jsx':
      return 'js';
    case 'json':
      return 'json';
    case 'css':
    case 'scss':
      return 'style';
    case 'html':
    case 'xml':
      return 'markup';
    case 'markdown':
      return 'markdown';
    case 'python':
      return 'python';
    case 'go':
      return 'go';
    case 'rust':
      return 'rust';
    case 'java':
    case 'kotlin':
      return 'jvm';
    case 'cpp':
    case 'csharp':
      return 'systems';
    case 'sql':
      return 'sql';
    case 'yaml':
    case 'toml':
    case 'ini':
      return 'config';
    case 'shell':
    case 'powershell':
    case 'dockerfile':
      return 'shell';
  }
  if (/\.(txt|log|rst|csv|tsv)$/i.test(name) || !name.includes('.')) return 'text';
  return 'file';
}

// Each tab remembers where its file lives (`place` + `path`) independently of which place the tree is browsing.
export type FileTab = {
  key: string;
  place: string;
  path: string;
  // False for a single-click preview tab (rendered italic and replaced by the next preview); true once pinned.
  pinned: boolean;
  line?: number;
  endLine?: number;
  // Bumped when a link asks for a line again on an already-open tab, so the viewer scrolls anew.
  lineAt?: number;
  // For Markdown: true shows CodeMirror source instead of rendered prose.
  source?: boolean;
  // For a file changed since the last commit: true shows the file itself instead of what changed in it.
  whole?: boolean;
};

// What is selected in a file: lines of its text, or a passage of the document it is shown as.
export type FilePassage = { from: number; to: number } | { text: string };

export type TabsState = {
  tabs: FileTab[];
  active: string | null;
};

export const emptyTabs = (): TabsState => ({ tabs: [], active: null });

export function tabKey(style: FilePlace['style'], place: string, path: string) {
  const normalized =
    (style === 'windows' ? path.toLowerCase() : path).replace(/[\\/]+$/, '') || path;
  return `${place}:${normalized}`;
}

export function openTab(
  state: TabsState,
  target: { style: FilePlace['style']; place: string; path: string },
  // `compare` asks for what changed in the file, a line for the file itself.
  options: { pin?: boolean; line?: number; endLine?: number; at?: number; compare?: boolean } = {},
): TabsState {
  const key = tabKey(target.style, target.place, target.path);
  const { pin = false, line, endLine, at, compare } = options;
  const existingIndex = state.tabs.findIndex((tab) => tab.key === key);
  if (existingIndex >= 0) {
    const existing = state.tabs[existingIndex]!;
    // An explicit re-open without a line clears any stale target-line highlight left over from an earlier link;
    // switching tabs via `activateTab` preserves it.
    const updated: FileTab = {
      ...existing,
      pinned: existing.pinned || pin,
      line,
      endLine: line !== undefined ? endLine : undefined,
      ...(line !== undefined
        ? { lineAt: at ?? (existing.lineAt ?? 0) + 1, source: true, whole: true }
        : compare
          ? { whole: false }
          : {}),
    };
    const tabs = state.tabs.map((tab, index) => (index === existingIndex ? updated : tab));
    return { tabs, active: key };
  }
  const fresh: FileTab = {
    key,
    place: target.place,
    path: target.path,
    pinned: pin,
    ...(line !== undefined ? { line, endLine, lineAt: at ?? 1, source: true, whole: true } : {}),
  };
  if (!pin) {
    // VS Code's preview rule: a single-click open replaces the one unpinned tab in place rather than piling up tabs.
    const previewIndex = state.tabs.findIndex((tab) => !tab.pinned);
    if (previewIndex >= 0) {
      const tabs = state.tabs.map((tab, index) => (index === previewIndex ? fresh : tab));
      return { tabs, active: key };
    }
  }
  const activeIndex = state.active ? state.tabs.findIndex((tab) => tab.key === state.active) : -1;
  if (activeIndex >= 0) {
    const tabs = [
      ...state.tabs.slice(0, activeIndex + 1),
      fresh,
      ...state.tabs.slice(activeIndex + 1),
    ];
    return { tabs, active: key };
  }
  return { tabs: [...state.tabs, fresh], active: key };
}

export function activateTab(state: TabsState, key: string): TabsState {
  if (!state.tabs.some((tab) => tab.key === key)) return state;
  return state.active === key ? state : { ...state, active: key };
}

export function pinTab(state: TabsState, key: string): TabsState {
  const target = state.tabs.find((tab) => tab.key === key);
  if (!target || target.pinned) return state;
  return {
    ...state,
    tabs: state.tabs.map((tab) => (tab.key === key ? { ...tab, pinned: true } : tab)),
  };
}

export function updateTab(
  state: TabsState,
  key: string,
  patch: Partial<Pick<FileTab, 'pinned' | 'line' | 'endLine' | 'lineAt' | 'source' | 'whole'>>,
): TabsState {
  if (!state.tabs.some((tab) => tab.key === key)) return state;
  return {
    ...state,
    tabs: state.tabs.map((tab) => (tab.key === key ? { ...tab, ...patch } : tab)),
  };
}

export function closeTab(state: TabsState, key: string): TabsState {
  const index = state.tabs.findIndex((tab) => tab.key === key);
  if (index < 0) return state;
  const tabs = state.tabs.filter((tab) => tab.key !== key);
  if (state.active !== key) return { tabs, active: state.active };
  const neighbor = tabs[index] ?? tabs[index - 1] ?? null;
  return { tabs, active: neighbor?.key ?? null };
}

export function closeOtherTabs(state: TabsState, key: string): TabsState {
  const kept = state.tabs.find((tab) => tab.key === key);
  return kept ? { tabs: [kept], active: kept.key } : state;
}

export function closeTabsToRight(state: TabsState, key: string): TabsState {
  const index = state.tabs.findIndex((tab) => tab.key === key);
  if (index < 0) return state;
  const tabs = state.tabs.slice(0, index + 1);
  const activeKept = tabs.some((tab) => tab.key === state.active);
  return { tabs, active: activeKept ? state.active : key };
}

export function renameTabs(
  state: TabsState,
  style: FilePlace['style'],
  place: string,
  fromPath: string,
  toPath: string,
): TabsState {
  let changed = false;
  let active = state.active;
  const tabs = state.tabs.map((tab) => {
    if (tab.place !== place || !within(style, tab.path, fromPath)) return tab;
    changed = true;
    const suffix = tab.path.slice(fromPath.length);
    const nextPath = toPath + suffix;
    const nextKey = tabKey(style, place, nextPath);
    if (active === tab.key) active = nextKey;
    return { ...tab, key: nextKey, path: nextPath };
  });
  return changed ? { tabs, active } : state;
}

export function removeTabsUnder(
  state: TabsState,
  style: FilePlace['style'],
  place: string,
  paths: string[],
): TabsState {
  let next = state;
  for (const tab of state.tabs) {
    if (tab.place === place && paths.some((removed) => within(style, tab.path, removed)))
      next = closeTab(next, tab.key);
  }
  return next;
}

export type BreadcrumbStep = {
  label: string;
  path: string;
  directory: boolean;
};

// When the file sits inside the session's project folder, start the trail at the project folder rather than the
// filesystem root; outside the project, show the full path. Every step before the file itself is a clickable folder.
export function fileBreadcrumbs(
  style: FilePlace['style'],
  filePath: string,
  projectPath?: string | null,
): BreadcrumbStep[] {
  if (
    projectPath &&
    within(style, filePath, projectPath) &&
    parentOf(style, filePath) !== filePath
  ) {
    const trimmedProject = projectPath.replace(/[\\/]+$/, '') || projectPath;
    const steps: BreadcrumbStep[] = [];
    for (let current = filePath; ;) {
      const atProject =
        (style === 'windows' ? current.toLowerCase() : current) ===
        (style === 'windows' ? trimmedProject.toLowerCase() : trimmedProject);
      steps.unshift({
        label: baseName(style, current),
        path: current,
        directory: current !== filePath,
      });
      if (atProject) break;
      const up = parentOf(style, current);
      if (up === current) break;
      current = up;
    }
    return steps;
  }
  // From the drive on: the list of drives above it is the file panel's.
  const all = crumbs(style, filePath).filter((step) => style !== 'windows' || step.path !== '\\');
  return all.map((step, index) => ({
    label: step.label,
    path: step.path,
    directory: index < all.length - 1,
  }));
}

export type CollapsedBreadcrumbs = {
  head: BreadcrumbStep[];
  collapsed: BreadcrumbStep[];
  tail: BreadcrumbStep[];
};

const ELLIPSIS_WIDTH = 30;
const MIN_FILE_WIDTH = 64;

// Folds middle folder segments into `collapsed` ("…") using measured pixel widths `measure`. When `availableWidth`
// is too narrow even for `[first] › … › [file]` while keeping at least 64px for the filename, folds every parent
// folder into `collapsed` ("… › file") rather than squeezing the filename out of view.
export function collapseBreadcrumbs(
  steps: readonly BreadcrumbStep[],
  availableWidth: number,
  measure: (step: BreadcrumbStep, isFile: boolean) => number,
): CollapsedBreadcrumbs {
  if (steps.length <= 1) return { head: [...steps], collapsed: [], tail: [] };
  const costs = steps.map((step, index) => measure(step, index === steps.length - 1));
  const total = costs.reduce((sum, cost) => sum + cost, 0);
  if (total <= availableWidth) return { head: [...steps], collapsed: [], tail: [] };

  const last = steps.length - 1;
  const fileFloor = Math.max(
    MIN_FILE_WIDTH,
    Math.min(costs[last]!, availableWidth - ELLIPSIS_WIDTH),
  );
  if (steps.length === 2 || costs[0]! + ELLIPSIS_WIDTH + fileFloor > availableWidth) {
    return {
      head: [],
      collapsed: steps.slice(0, last),
      tail: [steps[last]!],
    };
  }

  let used = costs[0]! + ELLIPSIS_WIDTH + costs[last]!;
  let tailStart = last;
  for (let index = last - 1; index >= 2; index--) {
    if (used + costs[index]! > availableWidth) break;
    used += costs[index]!;
    tailStart = index;
  }
  return {
    head: [steps[0]!],
    collapsed: steps.slice(1, tailStart),
    tail: steps.slice(tailStart),
  };
}
