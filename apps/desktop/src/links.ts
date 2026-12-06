import { createContext } from 'react';
import { isWindowsPath } from '@cc-desk-tunnel/protocol';
import type { T } from './i18n.ts';

// Where the links of a conversation lead from: the session's project folder, whether this window can open what
// is in it (a desktop window on the computer the project is on), and whether it is a browser.
export type Place = { projectPath: string; here: boolean; browser: boolean };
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
    };
// Why a path cannot be opened here: on a network share, not whole, on the server, on Windows, in a browser, or on
// another computer.
export type Elsewhere = 'share' | 'partial' | 'server' | 'windows' | 'browser' | 'away';
export const elsewhereText = (t: T, reason: Elsewhere) => t(`session:link.elsewhere.${reason}`);

// A line, a column, or a range of lines at the end of a path: a.ts:12, a.ts:12:3, a.ts:12-20, a.ts#L12, a.ts#L12C3, a.ts#L12-L20.
const position = /(?:#L(\d+)(?:C(\d+))?(?:-L?(\d+)(?:C\d+)?)?|:(\d+)(?::(\d+))?(?:-L?(\d+))?)$/;

// Reads a line number or range typed into "Go to line" (`42`, `:42-50`, `L42-L50`, `#L10-20`).
export function parseLineRange(input: string): { line: number; endLine?: number } | null {
  const match = /^[#:]?L?(\d+)(?:C\d+|:\d+)?(?:\s*[-–]\s*L?(\d+)(?:C\d+)?)?$/i.exec(input.trim());
  if (!match) return null;
  const first = Number(match[1]);
  const second = match[2] ? Number(match[2]) : undefined;
  if (!first) return null;
  if (!second || second === first) return { line: first };
  return { line: Math.min(first, second), endLine: Math.max(first, second) };
}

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
  const bare = found ? written.slice(0, found.index) : written;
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
  const elsewhere = (reason: Elsewhere): Link => ({
    kind: 'elsewhere',
    path: path!,
    reason,
    ...(line ? { line } : {}),
    ...(endLine ? { endLine } : {}),
    ...(column ? { column } : {}),
  });
  if (/^[\\/]{2}/.test(path)) return elsewhere('share');
  if (/^[~\\]/.test(path)) return elsewhere('partial');
  const windows = isWindowsPath(place.projectPath);
  if (/^[a-z]:\//i.test(path) && windows) path = path.replaceAll('/', '\\');
  if (!isWindowsPath(path) && !path.startsWith('/')) path = joined(place.projectPath, path);
  if (isWindowsPath(path) !== windows) return elsewhere(windows ? 'server' : 'windows');
  if (!place.here) return elsewhere(place.browser ? 'browser' : 'away');
  return { kind: 'path', path, line, column, ...(endLine ? { endLine } : {}) };
}

export type FilesWhere = 'here' | 'session' | 'server';
// Which computer's files the file panel shows a link's path among: this one's, the session's, or the service's (a
// path of the service's own beside a project on Windows). Others it cannot find: a share, a partial path, a path of
// Windows beside a project elsewhere, or one in a browser.
export function filesWhere(link: Link): FilesWhere | undefined {
  if (link.kind === 'path') return 'here';
  if (link.kind !== 'elsewhere') return undefined;
  return link.reason === 'away' ? 'session' : link.reason === 'server' ? 'server' : undefined;
}

// A picture on this computer reaches the page by an address the desktop serves (see file-links.cjs).
export const isPicture = (path: string) => /\.(?:png|jpe?g|gif|webp|bmp|avif|ico|svg)$/i.test(path);
export const localPicture = (path: string) => `local-image://file/${encodeURIComponent(path)}`;
