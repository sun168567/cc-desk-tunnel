// The files opened in the panel lately, newest first, for the new tab's page (NewTabPage.tsx). Each window keeps its
// own, in its connection's storage, as it keeps the panel's size (layout.ts).
const KEY = 'proxy-recent-files';
const KEPT = 20;

export type RecentFile = { place: string; path: string; at: number };

export function recentFiles(): RecentFile[] {
  try {
    const saved: unknown = JSON.parse(localStorage.getItem(KEY) ?? '[]');
    return Array.isArray(saved)
      ? saved.filter(
          (item): item is RecentFile =>
            !!item &&
            typeof item.place === 'string' &&
            typeof item.path === 'string' &&
            typeof item.at === 'number',
        )
      : [];
  } catch {
    return [];
  }
}

export function noteRecentFile(place: string, path: string, at = Date.now()) {
  const kept = recentFiles().filter((item) => item.place !== place || item.path !== path);
  localStorage.setItem(KEY, JSON.stringify([{ place, path, at }, ...kept].slice(0, KEPT)));
}
