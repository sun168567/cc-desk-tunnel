import { createHash } from 'node:crypto';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

// One memory for the same project wherever it is: Claude Code keeps its auto memory by the directory it works in,
// which the service gives each folder of each computer (see `nativeDirectory`), so the same project on two computers
// had two. Projects of a group share a directory of the service's own instead, `memory/<group>/` in its data
// directory, which the settings every session's CLI starts with name (`autoMemoryDirectory`, read from `--settings`
// as from any settings file). Claude Code itself still reads, writes and loads the memory; the service only says
// where it is, and once, as a project joins, brings in what Claude Code kept for it before.

// The index of a memory, of which Claude Code reads the first 200 lines or 25 KB at the start of a session.
const INDEX = 'MEMORY.md';
const INDEX_LINES = 200;
const INDEX_BYTES = 25_000;

export function memoryDirectory(dataDir: string, group: string) {
  return resolve(dataDir, 'memory', group);
}

// Where Claude Code keeps the memory of a directory it works in unless told otherwise, as CLI 2.1.321 does: under its
// configuration directory, named after the directory's path with every character but letters and digits made `-`.
// Observed, not documented: it is only ever read here, to bring in what was there, and a wrong guess finds nothing.
export function defaultMemoryDirectory(
  cwd: string,
  configDir = process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'),
) {
  return join(configDir, 'projects', resolve(cwd).replace(/[^a-zA-Z0-9]/g, '-'), 'memory');
}

// The settings a session's CLI starts with, telling it the memory it shares with other projects.
export function withMemory<T extends Record<string, unknown>>(settings: T, directory?: string): T {
  return directory ? { ...settings, autoMemoryDirectory: directory } : settings;
}

// Whether the index of a memory is longer than Claude Code reads at the start of a session.
export function overfull(directory: string) {
  let text: string;
  try {
    text = readFileSync(join(directory, INDEX), 'utf8');
  } catch {
    return false;
  }
  const lines = text.split('\n').length - (text.endsWith('\n') ? 1 : 0);
  return lines > INDEX_LINES || Buffer.byteLength(text) > INDEX_BYTES;
}

// A new memory that starts as a copy of another, for a project the user takes out of a group.
export function copyMemory(from: string, into: string) {
  mkdirSync(into, { recursive: true, mode: 0o700 });
  if (existsSync(from))
    cpSync(from, into, { recursive: true, preserveTimestamps: true, force: false });
}

// Brings the memory in `from` into the one in `into`, leaving `from` as it is. Every file comes along: one of the same
// content already there, under any name, is skipped; one whose name is taken by other content goes to whichever is
// newer by the `modified` time Claude Code writes in it (or the file's own), the other kept beside it under a new
// name and added to the index. The index takes the lines of `from` that link to a file it does not link to yet, and
// those without a link it lacks; where a file of `from` took a name, the line `from` had for it takes the place of the
// one here, which is of the file now beside it. Doing it again changes nothing.
export function mergeMemory(from: string, into: string) {
  let names: string[];
  try {
    names = filesIn(from).sort();
  } catch {
    return;
  }
  mkdirSync(into, { recursive: true, mode: 0o700 });
  const held = new Set(filesIn(into).map((name) => digest(join(into, name))));
  const ours = read(join(into, INDEX));
  const theirs = read(join(from, INDEX));
  // Index lines for the copies kept under another name.
  const beside: string[] = [];
  // The lines of `from` for its files that took a name here.
  const taken = new Map<string, string>();
  for (const name of names) {
    if (name === INDEX) continue;
    const source = join(from, name);
    const target = join(into, name);
    const content = digest(source);
    if (held.has(content)) continue;
    held.add(content);
    if (!existsSync(target)) {
      mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
      cpSync(source, target, { preserveTimestamps: true });
      continue;
    }
    const aside = freeName(into, name);
    if (modified(source) > modified(target)) {
      renameSync(target, join(into, aside));
      cpSync(source, target, { preserveTimestamps: true });
      beside.push(indexLine(ours, name, aside, join(into, aside)));
      const line = linesOf(theirs ?? '').find((each) => links(each).includes(name));
      if (line) taken.set(name, line);
    } else {
      cpSync(source, join(into, aside), { preserveTimestamps: true });
      beside.push(indexLine(theirs, name, aside, join(into, aside)));
    }
  }
  // Without an index of its own, the group takes that of `from` as it is.
  const lines = linesOf(ours ?? theirs ?? '').map(
    (line) => links(line).flatMap((name) => taken.get(name) ?? [])[0] ?? line,
  );
  const linked = new Set(lines.flatMap(links));
  const present = new Set(lines.map((line) => line.trim()));
  const before = lines.length;
  for (const line of [...(ours === undefined ? [] : linesOf(theirs ?? '')), ...beside]) {
    const targets = links(line);
    if (
      targets.length
        ? targets.every((target) => linked.has(target))
        : !line.trim() || present.has(line.trim())
    )
      continue;
    lines.push(line);
    for (const target of targets) linked.add(target);
    present.add(line.trim());
  }
  if (taken.size || lines.length !== before || (ours === undefined && theirs !== undefined))
    writeFileSync(join(into, INDEX), `${lines.join('\n')}\n`, { mode: 0o600 });
}

function read(path: string) {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
}
function linesOf(text: string) {
  return text ? text.replace(/\r?\n$/, '').split(/\r?\n/) : [];
}
// The files below a directory, by their paths from it.
function filesIn(directory: string, prefix = ''): string[] {
  return readdirSync(join(directory, prefix), { withFileTypes: true }).flatMap((entry) => {
    const name = prefix ? `${prefix}/${entry.name}` : entry.name;
    return entry.isDirectory() ? filesIn(directory, name) : entry.isFile() ? [name] : [];
  });
}
function digest(path: string) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}
// The links of an index line, as Markdown writes them: `[title](file.md)`.
function links(line: string) {
  return [...line.matchAll(/\]\(\s*<?([^)\s>]+)>?\s*\)/g)].map((match) =>
    match[1]!.replace(/^\.\//, ''),
  );
}
// When a memory file was last changed: the `modified` time Claude Code writes in its front matter, or the file's own.
function modified(path: string) {
  const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(read(path) ?? '')?.[1];
  const said = front && /^\s*modified:\s*['"]?([^'"\r\n]+?)['"]?\s*$/m.exec(front)?.[1];
  const time = said ? Date.parse(said) : Number.NaN;
  return Number.isNaN(time) ? statSync(path).mtimeMs : time;
}
// `name` with a number added before its extension, the first one not taken.
function freeName(directory: string, name: string) {
  const dot = name.lastIndexOf('.');
  const [stem, extension] =
    dot > name.lastIndexOf('/') + 1 ? [name.slice(0, dot), name.slice(dot)] : [name, ''];
  for (let number = 2; ; number++) {
    const free = `${stem}-${number}${extension}`;
    if (!existsSync(join(directory, free))) return free;
  }
}
// The index line for a copy kept as `aside`: that of the file it was named as, in the index it came with, or one made
// of the name and description in its front matter.
function indexLine(index: string | undefined, name: string, aside: string, path: string) {
  const line = linesOf(index ?? '').find((each) => links(each).includes(name));
  if (line)
    return line.replace(/\]\(\s*<?(?:\.\/)?([^)\s>]+)>?\s*\)/g, (whole, target) =>
      target === name ? `](${aside})` : whole,
    );
  const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(read(path) ?? '')?.[1] ?? '';
  const field = (key: string) =>
    new RegExp(`^${key}:\\s*['"]?(.+?)['"]?\\s*$`, 'm').exec(front)?.[1];
  const description = field('description');
  return `- [${field('name') ?? aside}](${aside})${description ? ` — ${description}` : ''}`;
}
