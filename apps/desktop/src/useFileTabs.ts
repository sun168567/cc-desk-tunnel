import { useCallback, useEffect, useRef, useState } from 'react';
import { baseName, imageType, previewOf, within } from './files.ts';
import type { FilePlace, Preview } from './files.ts';
import {
  activateTab,
  closeOtherTabs,
  closeTab,
  closeTabsToRight,
  emptyTabs,
  openTab,
  pinTab,
  removeTabsUnder,
  renameTabs,
  tabKey,
  updateTab,
} from './fileViewer.ts';
import type { FileTab, TabsState } from './fileViewer.ts';

export type TabContent = {
  size: number;
  truncated: boolean;
  fullLoaded?: boolean;
  refreshing?: boolean;
  shown: Preview | null;
  // The text the last commit has, where it differs from the text shown; `gone` when the file is no longer there.
  committed?: string;
  gone?: boolean;
  error?: string;
};

const textOf = (shown: Preview | null | undefined) =>
  shown?.kind === 'text' || shown?.kind === 'markdown' ? shown.text : undefined;
const sameText = (a: string, b: string) =>
  a === b || a.replace(/\r\n?/g, '\n') === b.replace(/\r\n?/g, '\n');

// Whether a tab shows what changed in its file since the last commit, rather than the file.
export const comparing = (tab: FileTab, content: TabContent | undefined) =>
  content?.committed !== undefined && (Boolean(content.gone) || !tab.whole);
// Whether it shows lines of text, which can be wrapped, searched and gone to.
export const showsCode = (tab: FileTab, content: TabContent | undefined) =>
  content?.shown?.kind === 'text' ||
  (content?.shown?.kind === 'markdown' && (Boolean(tab.source) || comparing(tab, content)));

export type CachedEditorSnapshot = {
  state: unknown;
  scrollTop: number;
  scrollLeft: number;
  topLine: number;
  topOffset: number;
};

export const FULL_READ_LIMIT = 10 * 1024 * 1024;

// Keeps each session's open tabs and per-tab CodeMirror states in memory across session switches, panel toggles, and
// temporary switches to Markdown/image/binary tabs without touching disk.
const sessionTabStore = new Map<string, TabsState>();
const editorSnapshotStore = new Map<string, CachedEditorSnapshot>();
const appliedLineSigStore = new Map<string, string>();

// Monotonic across the entire app lifetime so closing and reopening a file can never collide with an in-flight read.
let nextReadId = 0;

export const editorCacheKey = (sessionKey: string, key: string) => `${sessionKey}\0${key}`;

export const getEditorSnapshot = (cacheKey: string) => editorSnapshotStore.get(cacheKey);

export const setEditorSnapshot = (cacheKey: string, snapshot: CachedEditorSnapshot) => {
  editorSnapshotStore.set(cacheKey, snapshot);
};

export const getAppliedLineSig = (cacheKey: string) => appliedLineSigStore.get(cacheKey);

export const setAppliedLineSig = (cacheKey: string, sig: string | null) => {
  if (sig === null) appliedLineSigStore.delete(cacheKey);
  else appliedLineSigStore.set(cacheKey, sig);
};

export function isEditorCacheKeyOpen(cacheKey: string): boolean {
  const sep = cacheKey.indexOf('\0');
  if (sep < 0) return false;
  const session = cacheKey.slice(0, sep);
  const key = cacheKey.slice(sep + 1);
  return Boolean(sessionTabStore.get(session)?.tabs.some((tab) => tab.key === key));
}

const revokeShown = (shown: Preview | null | undefined) => {
  if (shown?.kind === 'image') URL.revokeObjectURL(shown.url);
};

export function useFileTabs(sessionKey: string, styleOf: (placeId: string) => FilePlace['style']) {
  const [tabsState, setTabsState] = useState<TabsState>(
    () => sessionTabStore.get(sessionKey) ?? emptyTabs(),
  );
  const [contents, setContents] = useState<Record<string, TabContent>>({});
  const contentsRef = useRef(contents);
  const latestSessionRef = useRef(sessionKey);
  const prevSessionRef = useRef(sessionKey);
  const readSeqRef = useRef(new Map<string, number>());

  useEffect(() => {
    latestSessionRef.current = sessionKey;
  }, [sessionKey]);

  useEffect(() => {
    contentsRef.current = contents;
  }, [contents]);

  // Restores the target session's in-memory tabs when switching sessions and drops any unfinished placeholders from
  // the outgoing session so shared paths never spin forever.
  useEffect(() => {
    if (prevSessionRef.current === sessionKey) return;
    prevSessionRef.current = sessionKey;
    latestSessionRef.current = sessionKey;
    readSeqRef.current.clear();
    setContents((all) => {
      let changed = false;
      const kept: Record<string, TabContent> = {};
      for (const [key, item] of Object.entries(all)) {
        if (!item.shown && !item.error) {
          changed = true;
        } else {
          kept[key] = item.refreshing ? { ...item, refreshing: false } : item;
          if (item.refreshing) changed = true;
        }
      }
      return changed ? kept : all;
    });
    setTabsState(sessionTabStore.get(sessionKey) ?? emptyTabs());
  }, [sessionKey]);

  const writeTabsFor = useCallback(
    (targetSession: string, updater: (prev: TabsState) => TabsState) => {
      const current = sessionTabStore.get(targetSession) ?? emptyTabs();
      const next = updater(current);
      sessionTabStore.set(targetSession, next);
      const nextKeys = new Set(next.tabs.map((tab) => tab.key));
      for (const prevTab of current.tabs) {
        if (!nextKeys.has(prevTab.key)) {
          const deadCacheKey = editorCacheKey(targetSession, prevTab.key);
          editorSnapshotStore.delete(deadCacheKey);
          appliedLineSigStore.delete(deadCacheKey);
        }
      }
      if (targetSession === latestSessionRef.current) setTabsState(next);
      return next;
    },
    [],
  );

  const updateCurrentTabs = useCallback(
    (updater: (prev: TabsState) => TabsState) => writeTabsFor(sessionKey, updater),
    [sessionKey, writeTabsFor],
  );

  // Drops cached contents and revokes image blob URLs as soon as tabs close in the active session.
  useEffect(() => {
    const openKeys = new Set(tabsState.tabs.map((tab) => tab.key));
    setContents((all) => {
      let changed = false;
      const kept: Record<string, TabContent> = {};
      for (const [key, item] of Object.entries(all)) {
        if (openKeys.has(key)) {
          kept[key] = item;
        } else {
          revokeShown(item.shown);
          readSeqRef.current.delete(key);
          changed = true;
        }
      }
      return changed ? kept : all;
    });
  }, [tabsState.tabs]);

  useEffect(
    () => () => {
      for (const item of Object.values(contentsRef.current)) revokeShown(item.shown);
    },
    [],
  );

  const loadTabContent = useCallback(
    async (
      tab: Pick<FileTab, 'key' | 'place' | 'path'>,
      options: { full?: boolean; targetSession?: string } = {},
    ) => {
      const targetSession = options.targetSession ?? latestSessionRef.current;
      const prevContent = contentsRef.current[tab.key];
      const full = options.full ?? Boolean(prevContent?.fullLoaded);
      // A picture read in part shows in part, and it has no “load all”: it is read up to the most the panel reads.
      const limit = full || imageType(tab.path) ? FULL_READ_LIMIT : undefined;
      const seq = ++nextReadId;
      readSeqRef.current.set(tab.key, seq);

      if (targetSession === latestSessionRef.current) {
        setContents((all) => {
          const prev = all[tab.key];
          if (prev?.shown) {
            // Keeps existing content mounted during refresh so CodeViewer updates in place without unmounting.
            return {
              ...all,
              [tab.key]: {
                ...prev,
                fullLoaded: full,
                refreshing: true,
                error: undefined,
              },
            };
          }
          return {
            ...all,
            [tab.key]: {
              size: prev?.size ?? 0,
              truncated: false,
              fullLoaded: full,
              refreshing: true,
              shown: null,
            },
          };
        });
      }

      const stillValid = () =>
        readSeqRef.current.get(tab.key) === seq &&
        targetSession === latestSessionRef.current &&
        Boolean(sessionTabStore.get(targetSession)?.tabs.some((entry) => entry.key === tab.key));

      const cleanupDiscarded = () => {
        if (readSeqRef.current.get(tab.key) !== seq) return;
        readSeqRef.current.delete(tab.key);
        setContents((all) => {
          const current = all[tab.key];
          if (!current) return all;
          if (!current.shown && !current.error) {
            const rest = { ...all };
            delete rest[tab.key];
            return rest;
          }
          return current.refreshing
            ? { ...all, [tab.key]: { ...current, refreshing: false } }
            : all;
        });
      };

      try {
        const files = window.desktop!.files;
        const name = baseName(styleOf(tab.place), tab.path);
        const [read, commit] = await Promise.all([
          files.read(tab.place, tab.path, limit).catch((error: Error) => error),
          tab.place === 'local' && !imageType(tab.path)
            ? files.committed(tab.path).catch(() => null)
            : null,
        ]);
        const before = commit ? textOf(previewOf(name, commit.bytes)) : undefined;
        const gone = read instanceof Error && Boolean(commit?.gone) && before !== undefined;
        if (read instanceof Error && !gone) throw read;
        const { size, truncated, bytes } =
          read instanceof Error ? { size: 0, truncated: false, bytes: new Uint8Array() } : read;
        const shown = previewOf(name, bytes);
        const now = textOf(shown);
        const changed =
          before !== undefined && now !== undefined && !truncated && !sameText(before, now);
        if (!stillValid()) {
          revokeShown(shown);
          cleanupDiscarded();
          return;
        }
        setContents((all) => {
          revokeShown(all[tab.key]?.shown);
          return {
            ...all,
            [tab.key]: {
              size,
              truncated,
              fullLoaded: full,
              refreshing: false,
              shown,
              ...(changed ? { committed: before } : {}),
              ...(gone ? { gone } : {}),
            },
          };
        });
      } catch (error) {
        if (!stillValid()) {
          cleanupDiscarded();
          return;
        }
        setContents((all) => {
          revokeShown(all[tab.key]?.shown);
          return {
            ...all,
            [tab.key]: {
              size: 0,
              truncated: false,
              fullLoaded: full,
              refreshing: false,
              shown: null,
              error: (error as Error).message,
            },
          };
        });
      }
    },
    [styleOf],
  );

  const activeTab = tabsState.tabs.find((tab) => tab.key === tabsState.active) ?? null;
  const activeContent = activeTab ? contents[activeTab.key] : undefined;

  // Loads on demand when switching to a tab whose content is not yet loaded or whose placeholder was discarded.
  useEffect(() => {
    if (
      activeTab &&
      (!activeContent ||
        (!activeContent.shown && !activeContent.error && !activeContent.refreshing))
    ) {
      void loadTabContent(activeTab);
    }
  }, [activeContent, activeTab, loadTabContent]);

  // Every explicit file open re-reads fresh content; switching tabs (`selectTab`) reuses cached content.
  const openFileTab = useCallback(
    (placeId: string, path: string, options: Parameters<typeof openTab>[2] = {}) => {
      const targetStyle = styleOf(placeId);
      const key = tabKey(targetStyle, placeId, path);
      writeTabsFor(sessionKey, (prev) =>
        openTab(prev, { style: targetStyle, place: placeId, path }, options),
      );
      void loadTabContent({ key, place: placeId, path }, { targetSession: sessionKey });
    },
    [loadTabContent, sessionKey, styleOf, writeTabsFor],
  );

  return {
    tabsState,
    activeTab,
    activeContent,
    contents,
    openFileTab,
    loadTabContent,
    selectTab: useCallback(
      (key: string) => {
        updateCurrentTabs((prev) => activateTab(prev, key));
      },
      [updateCurrentTabs],
    ),
    pinOpenTab: useCallback(
      (key: string) => {
        updateCurrentTabs((prev) => pinTab(prev, key));
      },
      [updateCurrentTabs],
    ),
    patchOpenTab: useCallback(
      (key: string, patch: Parameters<typeof updateTab>[2]) => {
        updateCurrentTabs((prev) => updateTab(prev, key, patch));
      },
      [updateCurrentTabs],
    ),
    closeOpenTab: useCallback(
      (key: string) => {
        updateCurrentTabs((prev) => closeTab(prev, key));
      },
      [updateCurrentTabs],
    ),
    closeOthers: useCallback(
      (key: string) => {
        updateCurrentTabs((prev) => closeOtherTabs(prev, key));
      },
      [updateCurrentTabs],
    ),
    closeRight: useCallback(
      (key: string) => {
        updateCurrentTabs((prev) => closeTabsToRight(prev, key));
      },
      [updateCurrentTabs],
    ),
    renameOpenTabs: useCallback(
      (
        targetSession: string,
        style: FilePlace['style'],
        placeId: string,
        fromPath: string,
        toPath: string,
      ) => {
        const current = sessionTabStore.get(targetSession);
        if (current) {
          for (const tab of current.tabs) {
            if (tab.place !== placeId || !within(style, tab.path, fromPath)) continue;
            const nextPath = toPath + tab.path.slice(fromPath.length);
            const fromCache = editorCacheKey(targetSession, tab.key);
            const toCache = editorCacheKey(targetSession, tabKey(style, placeId, nextPath));
            const saved = editorSnapshotStore.get(fromCache);
            if (saved) editorSnapshotStore.set(toCache, saved);
            const sig = appliedLineSigStore.get(fromCache);
            if (sig) appliedLineSigStore.set(toCache, sig);
          }
        }
        writeTabsFor(targetSession, (prev) => renameTabs(prev, style, placeId, fromPath, toPath));
      },
      [writeTabsFor],
    ),
    removeOpenTabs: useCallback(
      (targetSession: string, style: FilePlace['style'], placeId: string, paths: string[]) =>
        writeTabsFor(targetSession, (prev) => removeTabsUnder(prev, style, placeId, paths)),
      [writeTabsFor],
    ),
  };
}
