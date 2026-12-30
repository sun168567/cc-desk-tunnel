import { useSyncExternalStore } from 'react';
import { shared } from './shared.ts';

export const SIDEBAR_DEFAULT = 284;
export const SIDEBAR_MIN = 220;
export const SIDEBAR_MAX = 520;

// How this window is laid out. Each connection is a window with a profile of its own (see shared.ts), so its layout
// is kept in that profile's storage: opening, closing or widening the panel of one connection leaves the others as
// they were. The choices that are the user's and not a window's (the theme, the language, notifications…) are
// shared by all the connections of the computer, in prefs.ts.
export type Layout = {
  sidebarWidth: number;
  // The panel beside the conversation (files, the browser, background services): whether it is open, and how wide
  // the user made it.
  filePanel: { open: boolean; width: number };
  // Whether the sessions on the user's other computers are listed in the sidebar.
  elsewhereOpen: boolean;
  filePreview: boolean;
};

const storageKey = 'proxy-layout';
const defaults: Layout = {
  sidebarWidth: SIDEBAR_DEFAULT,
  filePanel: { open: false, width: 420 },
  elsewhereOpen: false,
  filePreview: false,
};

export function readLayout(saved: any): Layout {
  if (!saved || typeof saved !== 'object') return defaults;
  const width = saved.filePanel?.width;
  return {
    sidebarWidth:
      Number.isFinite(saved.sidebarWidth) && saved.sidebarWidth >= SIDEBAR_MIN
        ? Math.min(Math.round(saved.sidebarWidth), SIDEBAR_MAX)
        : SIDEBAR_DEFAULT,
    filePanel: {
      open: saved.filePanel?.open === true,
      width:
        Number.isFinite(width) && width >= 280 ? Math.min(width, 3000) : defaults.filePanel.width,
    },
    elsewhereOpen: saved.elsewhereOpen === true,
    filePreview: saved.filePreview === true,
  };
}

function stored(key: string): unknown {
  try {
    return JSON.parse(localStorage.getItem(key) ?? 'null');
  } catch {
    // Tests running outside a browser have no localStorage.
    return null;
  }
}
function save(layout: Layout) {
  try {
    localStorage.setItem(storageKey, JSON.stringify(layout));
  } catch {
    // As above.
  }
}

// Earlier versions kept the layout with the shared choices: a window without a layout of its own starts from its
// own last copy of those, or else from what the connections share, and keeps it from then on.
function load(): Layout {
  const own = stored(storageKey);
  if (own && typeof (own as Layout).filePreview === 'boolean') return readLayout(own);
  const prefs = readLayout(stored('proxy-prefs') ?? shared('prefs'));
  const earlier = own ? { ...readLayout(own), filePreview: prefs.filePreview } : prefs;
  save(earlier);
  return earlier;
}

let current = load();
const listeners = new Set<() => void>();
export const getLayout = () => current;
export function setLayout(change: (layout: Layout) => Layout) {
  current = change(current);
  save(current);
  for (const listener of listeners) listener();
}
// The side panel brought out, as a link or a request to show something there does.
export const openPanel = () =>
  setLayout((layout) =>
    layout.filePanel.open ? layout : { ...layout, filePanel: { ...layout.filePanel, open: true } },
  );
function onLayout(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
export const useLayout = () => useSyncExternalStore(onLayout, getLayout);
