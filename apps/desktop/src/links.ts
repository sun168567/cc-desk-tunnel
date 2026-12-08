import { createContext } from 'react';
import { deviceHosts, hostPath, isWindowsPath, platformOf } from '@cc-desk-tunnel/protocol';
import type { DevicePlatform } from '@cc-desk-tunnel/protocol';
import type { T } from './i18n.ts';

// Where the links of a conversation lead from: the session's project folder, whether this window can open what
// is in it (a desktop window on the computer the project is on), and whether it is a browser.
// `host` says which computer a host a reply writes before a path is (see `hostPath`): the service's, one of the
// user's computers, or none online.
export type Place = {
  projectPath: string;
  here: boolean;
  browser: boolean;
  host?: (name: string) => HostTarget | undefined;
};
// The computer a host names: the service (`server`) or one of the user's, which may be this one or the session's.
export type HostTarget = {
  id: string;
  name: string;
  platform: DevicePlatform;
  here?: boolean;
  session?: boolean;
};
export const LinkPlace = createContext<Place | null>(null);

export type Link =
  | { kind: 'web'; url: string }
  | { kind: 'path'; path: string; line?: number; endLine?: number; column?: number }
  // A path this window cannot open; it can still be copied.
  | {
      kind: 'elsewhere';
      path: string;
      reason: Elsewhere;
      line?: number;
      endLine?: number;
      column?: number;
      // The computer a host before the path named: one online, or the host as written.
      device?: { id?: string; name: string };
    };
// Why a path cannot be opened here: on a network share, not whole, on the server, on Windows, in a browser, on the
// session's computer elsewhere, on another computer its host names, or after a host of no computer online.
export type Elsewhere =
  'share' | 'partial' | 'server' | 'windows' | 'browser' | 'away' | 'other' | 'offline';
export const elsewhereText = (t: T, link: Extract<Link, { kind: 'elsewhere' }>) =>
  t(`session:link.elsewhere.${link.reason}`, { name: link.device?.name ?? '' });

// A line, a column, or a range of lines at the end of a path: a.ts:12, a.ts:12:3, a.ts:12-20, a.ts#L12, a.ts#L12C3, a.ts#L12-L20.
const position = /(?:#L(\d+)(?:C(\d+))?(?:-L?(\d+)(?:C\d+)?)?|:(\d+)(?::(\d+))?(?:-L?(\d+))?)$/;

function decoded(text: string) {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

// file:///C:/a%20b/c.md is C:\a b\c.md; file://host/share is a path on another computer's share.
function fromFileUrl(written: string) {
  try {
    const url = new URL(written);
    const path = decoded(url.pathname);
    if (url.host && url.host !== 'localhost') return `\\\\${url.host}${path.replaceAll('/', '\\')}`;
    return /^\/[a-z]:\//i.test(path) ? path.slice(1) : path;
  } catch {
    return null;
  }
}

// A path written relative to the project folder, as replies about a project often are.
function joined(base: string, relative: string) {
  const windows = isWindowsPath(base);
  const parts = base.split(windows ? /[\\/]/ : '/').filter((part, index) => !index || part);
  for (const part of relative.split(/[\\/]/)) {
    if (part === '..' && parts.length > 1) parts.pop();
    else if (part && part !== '.' && part !== '..') parts.push(part);
  }
  return parts.join(windows ? '\\' : '/') || '/';
}

// What a link in a reply leads to, as written in its Markdown (which may have percent-encoded it). A web address
// opens anywhere. A path is on the computer the session's project is on, unless it is plainly of another system:
// a reply may name a file on the service, where Claude Code runs, which is no file of the user's.
export function linkTarget(href: string, place: Place | null): Link | null {
  const written = href.trim();
  if (/^(?:https?|mailto):/i.test(written)) {
    try {
      return { kind: 'web', url: new URL(written).href };
    } catch {
      return null;
    }
  }
  if (!place || !written || written.startsWith('#')) return null;
  const found = position.exec(written);
  let bare = found ? written.slice(0, found.index) : written;
  // After a host, a path is on that computer; `device`, or the session's computer by its name, is where it would be
  // without one.
  const hosted = hostPath(bare);
  let on: HostTarget | undefined;
  let unknown = false;
  if (hosted) {
    bare = hosted.path;
    const target = hosted.host === 'device' ? undefined : place.host?.(hosted.host);
    unknown = hosted.host !== 'device' && !target;
    on = target?.session ? undefined : target;
  }
  let path = /^file:/i.test(bare) ? fromFileUrl(bare) : decoded(bare);
  // Another kind of address; a drive letter is one letter.
  if (!path || /^[a-z][a-z\d+.-]+:/i.test(path)) return null;
  const [rawLine, column, rawEnd] = [
    found?.[1] ?? found?.[4],
    found?.[2] ?? found?.[5],
    found?.[3] ?? found?.[6],
  ].map((value) => Number(value) || undefined);
  const line = rawLine && rawEnd && rawEnd < rawLine ? rawEnd : rawLine;
  const endLine = rawLine && rawEnd && rawEnd !== rawLine ? Math.max(rawLine, rawEnd) : undefined;
  // A path elsewhere keeps its line, for the file panel to show it at.
  const elsewhere = (reason: Elsewhere, device?: { id?: string; name: string }): Link => ({
    kind: 'elsewhere',
    path: path!,
    reason,
    ...(line ? { line } : {}),
    ...(endLine ? { endLine } : {}),
    ...(column ? { column } : {}),
    ...(device ? { device } : {}),
  });
  if (/^[\\/]{2}/.test(path)) return elsewhere('share');
  if (/^[~\\]/.test(path)) return elsewhere('partial');
  if (unknown) return elsewhere('offline', { name: hosted!.host });
  if (on) {
    // Another computer has no project here to be relative to.
    if (on.platform === 'win32' && /^[a-z]:\//i.test(path)) path = path.replaceAll('/', '\\');
    if (!isWindowsPath(path) && !path.startsWith('/')) return elsewhere('partial');
    if (on.id === 'server') return elsewhere('server');
    if (!on.here) return elsewhere('other', { id: on.id, name: on.name });
    if (place.browser) return elsewhere('browser');
    return { kind: 'path', path, line, column };
  }
  const windows = isWindowsPath(place.projectPath);
  if (/^[a-z]:\//i.test(path) && windows) path = path.replaceAll('/', '\\');
  if (!isWindowsPath(path) && !path.startsWith('/')) path = joined(place.projectPath, path);
  if (isWindowsPath(path) !== windows) return elsewhere(windows ? 'server' : 'windows');
  if (!place.here) return elsewhere(place.browser ? 'browser' : 'away');
  return { kind: 'path', path, line, column, ...(endLine ? { endLine } : {}) };
}

// The hosts a reply may write before a path, by the computers online as the service names them (`deviceHosts`):
// `server` is the service's, and the session's own computer is marked, its path being one without a host.
export function hostTargets(
  devices: { id: string; name: string; platform?: DevicePlatform; server?: boolean }[],
  here: string | undefined,
  session: string | undefined,
) {
  const names = deviceHosts(devices.filter((device) => !device.server));
  return (host: string): HostTarget | undefined => {
    if (host === 'server') return { id: 'server', name: host, platform: 'linux' };
    const device = devices.find((entry) => !entry.server && names.get(entry.id) === host);
    if (!device) return undefined;
    return {
      id: device.id,
      name: device.name,
      platform: platformOf(device),
      ...(device.id === here ? { here: true } : {}),
      ...(device.id === session ? { session: true } : {}),
    };
  };
}

// What a path a reply writes as code is, its link found by the conversation rather than written (see pathCode.ts):
// a link; one to a file of this computer, shown once the file is found there (`check`); or none, for a path of the
// other kind of system than the session's computer's with no host before it, which the session was told to write
// after one (the service's own after `server`) and so is mostly no file of the user's: a container's, an example.
export function codeLink(code: string, place: Place | null): 'link' | 'check' | null {
  const link = linkTarget(code, place);
  if (!link || link.kind === 'web') return null;
  if (link.kind === 'path') return 'check';
  const host = hostPath(code)?.host;
  if ((!host || host === 'device') && (link.reason === 'server' || link.reason === 'windows'))
    return null;
  return 'link';
}

export type FilesWhere = 'here' | 'session' | 'server' | { device: string };
// Which computer's files the file panel shows a link's path among: this one's, the session's, the service's (a
// path of the service's own beside a project on Windows, or after its host), or another its host names. Others it
// cannot find: a share, a partial path, a path of Windows beside a project elsewhere, or one in a browser.
export function filesWhere(link: Link): FilesWhere | undefined {
  if (link.kind === 'path') return 'here';
  if (link.kind !== 'elsewhere') return undefined;
  if (link.reason === 'other' && link.device?.id) return { device: link.device.id };
  return link.reason === 'away' ? 'session' : link.reason === 'server' ? 'server' : undefined;
}

// A picture on this computer reaches the page by an address the desktop serves (see file-links.cjs).
export const isPicture = (path: string) => /\.(?:png|jpe?g|gif|webp|bmp|avif|ico|svg)$/i.test(path);
export const localPicture = (path: string) => `local-image://file/${encodeURIComponent(path)}`;
