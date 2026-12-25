import { useSyncExternalStore } from 'react';
import type { Session } from '@cc-desk-tunnel/protocol';

// What all of this computer's connections have in common. Each connection is a window of its own with its own
// profile (see electron/connections.cjs); these values live outside the profiles, and a change made in one
// window reaches the others within seconds. A browser has one window and shares nothing.
// `label`: the name the user gave, or else the service's address; empty for a window that has not signed in yet.
// `identity`: what its service last called itself (see `serviceIdentitySchema`), as its window last saw it.
export type Connection = {
  id: string;
  name: string;
  label: string;
  identity?: import('@cc-desk-tunnel/protocol').ServiceIdentity;
};
// A connection that has signed in somewhere: `saved` when its token is remembered, `open` when its window runs.
// `url` is empty for a connection an earlier version made that kept no address.
export type Account = Connection & {
  url: string;
  fingerprint: string;
  mode: 'local' | 'remote';
  saved: boolean;
  autoLogin: boolean;
  usedAt: number;
  current: boolean;
  open: boolean;
};
// A running session of a connection and the folder on this computer it works in.
export type Run = { id: string; folder: string };
// How many of this computer's sessions quitting the program ends: at work, or waiting for the plan quota to go on.
export type Ending = { working: number; waiting: number };
export type Shared = {
  prefs?: unknown;
  connections: Connection[];
  // What the other connections have running now, by their names.
  busy: { name: string; runs: Run[] }[];
};

const desktop = typeof window === 'undefined' ? undefined : window.desktop;
const boot = desktop?.boot;
const values: Shared = { connections: [], busy: [], ...boot?.shared };
const listeners = new Set<() => void>();
desktop?.onSharedChanged((key, value) => {
  values[key] = value as never;
  for (const listener of listeners) listener();
});
function onShared(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
// Tells of a value another window changed, not of this window's own changes.
export function onSharedChange<K extends keyof Shared>(key: K, take: (value: Shared[K]) => void) {
  return desktop?.onSharedChanged((changed, value) => {
    if (changed === key) take(value as Shared[K]);
  });
}
export const shared = <K extends keyof Shared>(key: K) => values[key];
export const useShared = <K extends keyof Shared>(key: K) =>
  useSyncExternalStore(onShared, () => values[key]);
export function saveShared(key: 'prefs', value: unknown) {
  values[key] = value;
  void desktop?.saveShared(key, value).catch(() => {});
}
// A connection had these values to itself before they were shared, and brings them along: the first to start, an
// earlier version's first connection after its move (see `adopt` in electron/connections.cjs). A sign-in window
// has none of its own.
export function shareOnce(key: 'prefs', value: unknown) {
  if (boot && !boot.launcher && values[key] === undefined) saveShared(key, value);
}
// Two addresses are one service when they name the same place; see `serviceKey` in electron/connections.cjs.
export function serviceKey(url: string) {
  const text = url.trim();
  try {
    return new URL(text).href;
  } catch {
    return text;
  }
}
// The connection's name or service, once there are several to tell apart.
export function useConnectionName() {
  const connections = useShared('connections');
  return connections.filter((entry) => entry.label).length > 1
    ? (connections.find((entry) => entry.id === boot?.connection)?.label ?? '')
    : '';
}

// Of the sessions of this computer, those that stop once it leaves the service. One open in a terminal is held by that
// terminal's own connection. Whether something else keeps the computer connected is not known here.
export function endedByLeaving(sessions: Session[]): Ending {
  const own = sessions.filter((session) => session.activeRun?.surface !== 'terminal');
  return {
    working: own.filter((session) => session.activeRun).length,
    waiting: own.filter((session) => !session.activeRun && session.usageLimit?.continues).length,
  };
}
