import { useCallback, useEffect, useRef, useState } from 'react';
import { baseName, previewOf } from './files.ts';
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
  shown: Preview | null;
  error?: string;
};

export const FULL_READ_LIMIT = 10 * 1024 * 1024;

// Keeps each session's open tabs in memory across session switches and panel toggles without touching disk.
const sessionTabStore = new Map<string, TabsState>();

const revokeShown = (shown: Preview | null | undefined) => {
  if (shown?.kind === 'image') URL.revokeObjectURL(shown.url);
};

// Manages per-session open tabs and their loaded contents, guarding async SFTP/disk reads with per-key sequence
// numbers so stale or closed-tab responses are discarded and blob URLs never leak.
export function useFileTabs(sessionKey: string, styleOf: (placeId: string) => FilePlace['style']) {
  const [tabsState, setTabsState] = useState<TabsState>(
    () => sessionTabStore.get(sessionKey) ?? emptyTabs(),
  );
  const [contents, setContents] = useState<Record<string, TabContent>>({});
  const contentsRef = useRef(contents);
  const sessionKeyRef = useRef(sessionKey);
  const readSeqRef = useRef(new Map<string, number>());

  useEffect(() => {
    contentsRef.current = contents;
  }, [contents]);

  // Restores the target session's in-memory tabs when switching sessions.
  useEffect(() => {
    if (sessionKeyRef.current === sessionKey) return;
    sessionKeyRef.current = sessionKey;
    setTabsState(sessionTabStore.get(sessionKey) ?? emptyTabs());
  }, [sessionKey]);

  const writeTabsFor = useCallback(
    (targetSession: string, updater: (prev: TabsState) => TabsState) => {
      const current = sessionTabStore.get(targetSession) ?? emptyTabs();
      const next = updater(current);
      sessionTabStore.set(targetSession, next);
      if (targetSession === sessionKeyRef.current) setTabsState(next);
      return next;
    },
    [],
  );

  const updateCurrentTabs = useCallback(
    (updater: (prev: TabsState) => TabsState) => {
      setTabsState((prev) => {
        const next = updater(prev);
        sessionTabStore.set(sessionKey, next);
        return next;
      });
    },
    [sessionKey],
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
      const targetSession = options.targetSession ?? sessionKeyRef.current;
      const prevContent = contentsRef.current[tab.key];
      const full = options.full ?? Boolean(prevContent?.fullLoaded);
      const limit = full ? FULL_READ_LIMIT : undefined;
      const seq = (readSeqRef.current.get(tab.key) ?? 0) + 1;
      readSeqRef.current.set(tab.key, seq);

      if (targetSession === sessionKeyRef.current) {
        setContents((all) => {
          const prev = all[tab.key];
          revokeShown(prev?.shown);
          return {
            ...all,
            [tab.key]: {
              size: prev?.size ?? 0,
              truncated: false,
              fullLoaded: full,
              shown: null,
            },
          };
        });
      }

      const stillValid = () =>
        readSeqRef.current.get(tab.key) === seq &&
        targetSession === sessionKeyRef.current &&
        Boolean(sessionTabStore.get(targetSession)?.tabs.some((entry) => entry.key === tab.key));

      try {
        const read = await window.desktop!.files.read(tab.place, tab.path, limit);
        const targetStyle = styleOf(tab.place);
        const shown = previewOf(baseName(targetStyle, tab.path), read.bytes);
        if (!stillValid()) {
          revokeShown(shown);
          return;
        }
        setContents((all) => {
          revokeShown(all[tab.key]?.shown);
          return {
            ...all,
            [tab.key]: {
              size: read.size,
              truncated: read.truncated,
              fullLoaded: full,
              shown,
            },
          };
        });
      } catch (error) {
        if (!stillValid()) return;
        setContents((all) => {
          revokeShown(all[tab.key]?.shown);
          return {
            ...all,
            [tab.key]: {
              size: 0,
              truncated: false,
              fullLoaded: full,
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

  // Loads on demand when switching back to a session whose active tab was not yet read into `contents`.
  useEffect(() => {
    if (activeTab && !contents[activeTab.key]) {
      void loadTabContent(activeTab);
    }
  }, [activeTab, contents, loadTabContent]);

  // Every explicit file open (tree click/dblclick/Enter, list click, conversation link) re-reads fresh content;
  // only tab switching (`selectTab`) reuses the cached content.
  const openFileTab = useCallback(
    (
      placeId: string,
      path: string,
      options: { pin?: boolean; line?: number; endLine?: number; at?: number } = {},
    ) => {
      const targetStyle = styleOf(placeId);
      const key = tabKey(targetStyle, placeId, path);
      sessionKeyRef.current = sessionKey;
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
      (key: string) => updateCurrentTabs((prev) => activateTab(prev, key)),
      [updateCurrentTabs],
    ),
    pinOpenTab: useCallback(
      (key: string) => updateCurrentTabs((prev) => pinTab(prev, key)),
      [updateCurrentTabs],
    ),
    patchOpenTab: useCallback(
      (key: string, patch: Parameters<typeof updateTab>[2]) =>
        updateCurrentTabs((prev) => updateTab(prev, key, patch)),
      [updateCurrentTabs],
    ),
    closeOpenTab: useCallback(
      (key: string) => updateCurrentTabs((prev) => closeTab(prev, key)),
      [updateCurrentTabs],
    ),
    closeOthers: useCallback(
      (key: string) => updateCurrentTabs((prev) => closeOtherTabs(prev, key)),
      [updateCurrentTabs],
    ),
    closeRight: useCallback(
      (key: string) => updateCurrentTabs((prev) => closeTabsToRight(prev, key)),
      [updateCurrentTabs],
    ),
    renameOpenTabs: useCallback(
      (
        targetSession: string,
        style: FilePlace['style'],
        placeId: string,
        fromPath: string,
        toPath: string,
      ) =>
        writeTabsFor(targetSession, (prev) => renameTabs(prev, style, placeId, fromPath, toPath)),
      [writeTabsFor],
    ),
    removeOpenTabs: useCallback(
      (targetSession: string, style: FilePlace['style'], placeId: string, paths: string[]) =>
        writeTabsFor(targetSession, (prev) => removeTabsUnder(prev, style, placeId, paths)),
      [writeTabsFor],
    ),
  };
}
