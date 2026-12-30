import { platformOf } from '@cc-desk-tunnel/protocol';
import type { Device, Project, Session } from '@cc-desk-tunnel/protocol';
import type { ConnectedDevice } from './client.ts';
import type { T } from './i18n.ts';
import { projectName } from './paths.ts';

// What the file panel shows and where (see FilePanel.tsx): an entry of a directory as the desktop's main process
// lists it (electron/files.mjs), and the places it can look, each with the path style its paths are written in.
export type FileEntry = {
  name: string;
  kind: 'file' | 'directory' | 'link' | 'other';
  size: number;
  mtime: number;
  // What a link points to, when that could be told.
  target?: 'file' | 'directory' | null;
};
export type FilePlace = {
  // `local`, `server`, or a computer's ID: what the main process takes as the target.
  id: string;
  label: string;
  kind: 'local' | 'server' | 'device';
  // Windows paths here are written as Windows writes them; over SFTP a Windows computer's are `/C:/...`.
  style: 'windows' | 'posix';
  // A Windows computer, whose drives are one level above their roots: `\` here, `/` over SFTP (its OpenSSH lists
  // the drives that are ready there).
  drives?: boolean;
};
// What the service offers the file panel; `server` is false where its image has no SFTP server.
export type FilesInfo = {
  server: boolean;
  dataDir: string;
  home: string;
  protected: boolean;
  claude?: string;
};

export const isDirectory = (entry: FileEntry) =>
  entry.kind === 'directory' || (entry.kind === 'link' && entry.target === 'directory');

const separator = (style: FilePlace['style']) => (style === 'windows' ? '\\' : '/');
export function joinPath(style: FilePlace['style'], directory: string, name: string) {
  // A drive in the list of this Windows computer's drives.
  if (style === 'windows' && directory === '\\') return name + '\\';
  const mark = separator(style);
  return directory.endsWith(mark) || (style === 'posix' && directory.endsWith('/'))
    ? directory + name
    : directory + mark + name;
}
// The directory a path is in; a root is its own. Above a Windows drive's root is the list of drives, `\` (over SFTP a
// Windows computer's drive is `/C:`, under `/`).
export function parentOf(style: FilePlace['style'], path: string) {
  if (style === 'windows') {
    const trimmed = path.replace(/\\+$/, '');
    if (/^[A-Za-z]:$/.test(trimmed)) return '\\';
    const at = trimmed.lastIndexOf('\\');
    return at < 0
      ? path
      : at === 2 && trimmed[1] === ':'
        ? trimmed.slice(0, 3)
        : trimmed.slice(0, at);
  }
  const trimmed = path.replace(/\/+$/, '');
  const at = trimmed.lastIndexOf('/');
  return at <= 0 ? '/' : trimmed.slice(0, at);
}
// Whether a path is the list of a Windows computer's drives.
export const isDrives = (place: Pick<FilePlace, 'style' | 'drives'>, path: string | null) =>
  !!place.drives && path === (place.style === 'windows' ? '\\' : '/');
export const baseName = (style: FilePlace['style'], path: string) =>
  path
    .replace(style === 'windows' ? /\\+$/ : /\/+$/, '')
    .split(separator(style))
    .pop() || path;
// On systems without drive letters rename reports a mount boundary (EXDEV).
export function sameDisk(
  place: Pick<FilePlace, 'drives' | 'style'>,
  paths: string[],
  directory: string,
) {
  if (!place.drives && place.style !== 'windows') return true;
  const disk = (path: string) =>
    /^(\/\/[^/]+\/[^/]+|\/?[a-z]:)(?:\/|$)/i.exec(path.replaceAll('\\', '/'))?.[1]?.toLowerCase();
  const to = disk(directory);
  return !!to && paths.every((path) => disk(path) === to);
}

// An ancestor already includes its descendants in the transfer.
export function transferRoots(place: FilePlace, paths: string[]) {
  const fold = (p: string) => (place.drives ? p.toLowerCase() : p);
  const picked = new Set(paths.map(fold));
  return paths.filter((path) => {
    let parent = parentOf(place.style, path);
    while (parent !== path) {
      if (picked.has(fold(parent))) return false;
      path = parent;
      parent = parentOf(place.style, path);
    }
    return true;
  });
}
export function duplicateName(to: FilePlace, names: string[]) {
  const seen = new Set<string>();
  return names.find((name) => {
    const key = to.drives ? name.toLowerCase() : name;
    if (seen.has(key)) return true;
    seen.add(key);
    return false;
  });
}

// The steps of a path, each with the path up to it, for the bar above the tree.
export function crumbs(style: FilePlace['style'], path: string) {
  const steps: { label: string; path: string }[] = [];
  for (let current = path; ;) {
    const up = parentOf(style, current);
    steps.unshift({
      label: up === current ? current.replace(/[\\/]+$/, '') || '/' : baseName(style, current),
      path: current,
    });
    if (up === current) break;
    current = up;
  }
  return steps;
}
export const within = (style: FilePlace['style'], path: string, directory: string) => {
  const fold = (value: string) => (style === 'windows' ? value.toLowerCase() : value);
  const base = fold(directory).replace(/[\\/]+$/, '');
  const inner = fold(path);
  // Everything is within a root: `/`, or the list of a Windows computer's drives.
  return !base || inner === base || inner.startsWith(base + separator(style));
};

// A path as the user writes it in the panel's bar, and back: a Windows computer's as Windows writes them, over SFTP
// too, the list of its drives as nothing. What is typed may be pasted from anywhere: in quotes, with either slash on
// Windows, with `.` and `..`. Only a whole path is taken (null otherwise): a drive's on Windows, from `/` elsewhere.
export function typedPath(place: Pick<FilePlace, 'style' | 'drives'>, path: string) {
  if (isDrives(place, path)) return '';
  if (place.style === 'windows' || !place.drives) return path;
  const windows = path.slice(1).replaceAll('/', '\\');
  return /^[A-Za-z]:$/.test(windows) ? windows + '\\' : windows;
}
export function pathFromTyped(place: Pick<FilePlace, 'style' | 'drives'>, typed: string) {
  let text = typed.trim();
  if (/^(["']).*\1$/.test(text) && text.length > 1) text = text.slice(1, -1).trim();
  if (place.drives) text = text.replaceAll('\\', '/');
  // A drive as Windows writes it, and over SFTP: `D:/x` or `/D:/x`.
  const drive = place.drives ? /^\/?([A-Za-z]:)(?=\/|$)/.exec(text) : null;
  if (drive) text = text.slice(drive[0].length);
  else if (!text.startsWith('/')) return null;
  const parts: string[] = [];
  for (const part of text.split('/'))
    if (part === '..') parts.pop();
    else if (part && part !== '.') parts.push(part);
  // On a Windows computer only the list of drives is at `/`.
  if (place.drives && !drive && parts.length) return null;
  if (place.style === 'windows')
    return drive ? `${drive[1]!.toUpperCase()}\\${parts.join('\\')}` : '\\';
  return drive
    ? `/${drive[1]!.toUpperCase()}${parts.map((part) => '/' + part).join('')}`
    : '/' + parts.join('/');
}

// A Windows path as a Windows computer's OpenSSH names it over SFTP.
// The same path as that computer writes it.
export const nativePath = (path: string, platform: string) =>
  platform === 'win32' && /^\/[A-Za-z]:/.test(path) ? path.slice(1).replaceAll('/', '\\') : path;
export const sftpPath = (path: string, platform: string) =>
  platform === 'win32' ? '/' + path.replaceAll('\\', '/') : path;

// The places the panel can look from this window: this computer, the service where it offers its files, and the
// user's other computers that are connected and reachable.
export function filePlaces(
  t: T,
  here: Device | null,
  devices: ConnectedDevice[],
  files: FilesInfo | null,
): FilePlace[] {
  const local = platformOf(here) === 'win32' ? 'windows' : 'posix';
  return [
    {
      id: 'local',
      label: t('files:place.local'),
      kind: 'local',
      style: local,
      drives: local === 'windows',
    },
    // Shown without an SFTP server too, where the panel says what the service lacks.
    ...(files
      ? [
          {
            id: 'server',
            label: t('common:device.server'),
            kind: 'server' as const,
            style: 'posix' as const,
          },
        ]
      : []),
    // Other computers are reached through the service, which offers files at all only with `files`.
    ...devices
      .filter((device) => files && device.ready && !device.server && device.id !== here?.id)
      .map((device) => ({
        id: device.id,
        label: device.name,
        kind: 'device' as const,
        style: 'posix' as const,
        drives: platformOf(device) === 'win32',
      })),
  ];
}
// Where the panel opens for a session in a place: its project folder on the computer it is on, and on the service
// the directory Claude works in for it. Elsewhere, wherever the place starts (null).
export function sessionFolder(
  session: Session | undefined,
  place: FilePlace,
  here: Device | null,
  onThis: boolean,
  files: FilesInfo | null,
  serverDevice: string | undefined,
): string | null {
  if (!session) return null;
  if (place.kind === 'server') {
    if (session.device?.id === serverDevice) return session.projectPath;
    return files ? `${files.dataDir}/native/${session.nativeRoot ?? session.id}` : null;
  }
  if (place.kind === 'local') return onThis ? session.projectPath : null;
  if (session.device?.id !== place.id) return null;
  return sftpPath(session.projectPath, platformOf(session.device));
}

// On the service, the two folders of a session: the directory Claude Code works in for it, and the one where the
// CLI keeps what it knows of that directory, its memory and the sessions' own records, under its configuration
// directory by the path with every other character a dash. None before the service says where they are.
export function serverFolders(session: Session | undefined, files: FilesInfo | null) {
  if (!session || !files?.server || !files.claude) return null;
  const work = `${files.dataDir}/native/${session.nativeRoot ?? session.id}`;
  return { work, records: `${files.claude}/projects/${work.replace(/[^a-zA-Z0-9]/g, '-')}` };
}

// The service names a directory Claude Code works in by an ID, `native/<root>`, and the CLI keeps what it knows of
// it under `~/.claude/projects/` by its path, `…-native-<root>`. What one is for, the project or the session it
// works for, goes beside the name, which stays as it is.
export function nativeLabels(projects: Project[], sessions: Session[]) {
  const labels = new Map<string, string>();
  for (const session of sessions) labels.set(session.nativeRoot ?? session.id, session.title);
  for (const project of projects)
    labels.set(project.root, `${projectName(project)} · ${project.device.name}`);
  return (name: string) => {
    const root = /(?:^|native-)([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})$/i.exec(name)?.[1];
    return root ? labels.get(root.toLowerCase()) : undefined;
  };
}

export function formatSize(bytes: number) {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`;
}
export function formatTime(ms: number) {
  const date = new Date(ms);
  const now = new Date();
  const two = (value: number) => String(value).padStart(2, '0');
  const time = `${two(date.getHours())}:${two(date.getMinutes())}`;
  if (date.toDateString() === now.toDateString()) return time;
  const day = `${two(date.getMonth() + 1)}-${two(date.getDate())}`;
  return date.getFullYear() === now.getFullYear()
    ? `${day} ${time}`
    : `${date.getFullYear()}-${day}`;
}

const images = /\.(png|jpe?g|gif|webp|bmp|ico|svg|avif)$/i;
const markdown = /\.(md|markdown|mdx)$/i;
const mime: Record<string, string> = {
  svg: 'image/svg+xml',
  jpg: 'image/jpeg',
  ico: 'image/x-icon',
};
export const imageType = (name: string) => {
  const ext = name.split('.').pop()!.toLowerCase();
  return images.test(name) ? (mime[ext] ?? `image/${ext}`) : null;
};
export type Preview =
  { kind: 'image'; url: string } | { kind: 'markdown' | 'text'; text: string } | { kind: 'binary' };
// How a file is shown: a picture by its name; text when its bytes are UTF-8 without NULs; anything else not.
export function previewOf(name: string, bytes: Uint8Array): Preview {
  const type = imageType(name);
  if (type)
    return { kind: 'image', url: URL.createObjectURL(new Blob([bytes as BlobPart], { type })) };
  if (bytes.subarray(0, 8000).includes(0)) return { kind: 'binary' };
  const decode = (part: Uint8Array) => new TextDecoder('utf-8', { fatal: true }).decode(part);
  let text: string;
  try {
    text = decode(bytes);
  } catch {
    // A file read part way may end in the middle of a character.
    try {
      text = decode(bytes.subarray(0, Math.max(0, bytes.length - 3)));
    } catch {
      return { kind: 'binary' };
    }
  }
  return { kind: markdown.test(name) ? 'markdown' : 'text', text };
}
