import { posix, win32 } from 'node:path';
import { deviceHosts, hostPath, SHELL_NAMES, toolPictures } from '@cc-desk-tunnel/protocol';

const kinds = new Map(
  [
    ['read', ['Read', 'NotebookRead']],
    ['edit', ['Edit', 'MultiEdit', 'Write', 'NotebookEdit']],
    ['delete', ['Delete', 'Remove']],
    ['move', ['Move', 'Rename']],
    ['search', ['Grep', 'Glob', 'LS', 'ToolSearch', 'WebSearch']],
    [
      'execute',
      ['Bash', 'PowerShell', 'BashOutput', 'Monitor', 'TaskOutput', 'TaskStop', 'KillShell'],
    ],
    ['think', ['Task', 'Agent', 'TodoWrite', 'TaskCreate', 'TaskUpdate', 'TaskList', 'TaskGet']],
    ['fetch', ['WebFetch']],
    ['switch_mode', ['EnterPlanMode', 'ExitPlanMode']],
  ].flatMap(([kind, names]) => names.map((name) => [name, kind])),
);

const commandKinds = new Map(
  [
    ['read', ['cat', 'head', 'tail', 'nl', 'stat', 'wc']],
    ['edit', ['tee', 'touch', 'mkdir', 'cp']],
    ['delete', ['rm', 'rmdir', 'unlink']],
    ['move', ['mv']],
    ['search', ['rg', 'grep', 'find', 'ls']],
  ].flatMap(([kind, names]) => names.map((name) => [name, kind])),
);

const OUTPUT_LIMIT = 20_000;
// Read only literal shell words and leaders of simple commands. Nothing here runs the command or expands it.
const shellTokens =
  /(?:'[^']*'|"(?:\\[^\n]|[^"\\])*"|\\[^\n]|[^\s'"\\;&|<>()])+|<<-|<<<|<<|>>|&&|\|\||[;&|<>()]|[^\s]/g;
const shellSyntax = /^(?:<<-|<<<|<<|>>|&&|\|\||[;&|<>()])$/;
const literalPart = /'([^']*)'|"((?:\\[^\n]|[^"\\])*)"|\\([^\n])|([^'"\\]+)/g;

function literal(token) {
  if (!token || shellSyntax.test(token)) return undefined;
  let value = '';
  let length = 0;
  for (const [part, single, double, escaped, bare] of token.matchAll(literalPart)) {
    if (
      (double !== undefined && /[$`]/.test(double.replace(/\\./g, ''))) ||
      (bare !== undefined && /[$`~*?\[\]{}]/.test(bare))
    )
      return undefined;
    value += single ?? double?.replace(/\\(["$`\\])/g, '$1') ?? escaped ?? bare ?? part;
    length += part.length;
  }
  if (length === token.length) return value;
}

function parseInput(input) {
  try {
    const parsed = JSON.parse(input);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
  } catch {}
  return input ? { input } : {};
}

function localProject({ session, deviceId, devices = [] }) {
  const root = session?.projectPath;
  if (!root || !deviceId || session.device?.id !== deviceId) return undefined;
  const path = session.device.platform === 'win32' || /^[A-Za-z]:[\\/]/.test(root) ? win32 : posix;
  if (!path.isAbsolute(root)) return undefined;
  const host = deviceHosts(devices).get(deviceId);
  const names = ['device', ...(host ? [host] : [])];
  return {
    path,
    root,
    names,
    hosts: new Set(
      names.flatMap((name) => [name, ...SHELL_NAMES.map((shell) => `${name}-${shell}`)]),
    ),
    nativeRoot: session.nativeRoot ?? session.id,
  };
}

function devicePath(project, value, cwd) {
  if (typeof value !== 'string' || !value || /[\0\r\n]/.test(value)) return undefined;
  if (project.path === win32) {
    value = value.replace(/^\/(?=[A-Za-z]:[\\/])/, '');
    value = value.replace(/^\/([A-Za-z])(?=\/)/, '$1:');
    if (/^[A-Za-z]:(?![\\/])/.test(value)) return undefined;
    if (/^[\\/](?![\\/])/.test(value)) return undefined;
  }
  if (project.path.isAbsolute(value)) return project.path.normalize(value);
  if (cwd) return project.path.resolve(cwd, value);
}

function serverPath(project, value) {
  if (!project || typeof value !== 'string' || /[\0\r\n]/.test(value)) return undefined;
  const placed = hostPath(value);
  if (placed && project.names.includes(placed.host)) return devicePath(project, placed.path);
  const marker = `/native/${project.nativeRoot}/`;
  const normalized = posix.normalize(placed?.host === 'server' ? placed.path : value);
  const at = posix.isAbsolute(normalized) ? normalized.indexOf(marker) : -1;
  if ((placed || posix.isAbsolute(normalized)) && at < 0) return undefined;
  // This is the set the desktop syncs under native/<root>. The two projects otherwise have distinct files.
  const relative = at < 0 ? normalized : normalized.slice(at + marker.length);
  if (
    /^(?:CLAUDE(?:\.local)?\.md$|\.claude\/(?:CLAUDE\.md$|(?:rules|skills|commands|agents)(?:\/|$)))/.test(
      relative,
    )
  )
    return project.path.join(project.root, relative);
}

// Return the remote script supplied to one of ccdt's SSH aliases, including its usual quoted heredoc form.
function deviceScript(command, project) {
  if (!project || typeof command !== 'string' || command.length > 64 * 1024) return undefined;
  const lines = command.trimStart().split('\n');
  const first = lines.shift()?.trim();
  const match = /^ssh(?:[ \t]+-(?:[qTvt]+|-))*[ \t]+([\w-]+)(?:[ \t]+|(?=<)|$)(.*)$/.exec(first);
  if (!match || !project.hosts.has(match[1])) return undefined;
  if (match[1].endsWith('-pwsh') || (project.path === win32 && project.names.includes(match[1])))
    return undefined;
  const rest = match[2].trim();
  const document = /^(<<-?)[ \t]*(?:'([\w-]+)'|"([\w-]+)"|([\w-]+))$/.exec(rest);
  if (document) {
    const delimiter = document[2] ?? document[3] ?? document[4];
    const end = lines.findIndex(
      (line) => (document[1] === '<<-' ? line.replace(/^\t+/, '') : line) === delimiter,
    );
    if (end < 0) return undefined;
    const body = lines.slice(0, end).join('\n');
    if (document[4] && /[$`\\]/.test(body)) return undefined;
    return { script: body, mixed: lines.slice(end + 1).some((line) => line.trim()) };
  }
  // A shell-suffixed host gets its script on stdin only. With the base host a quoted argument is one command line.
  if (lines.some((line) => line.trim()) || !project.names.includes(match[1])) return undefined;
  const words = rest.match(shellTokens) ?? [];
  if (!words.length || words.some((word) => literal(word) === undefined)) return undefined;
  return { script: words.map(literal).join(' '), mixed: false };
}

function commandFiles(words) {
  const name = literal(words[0]);
  const args = words.slice(1);
  const outputAt = args.findIndex((token) => token === '>' || token === '>>');
  if (outputAt >= 0) {
    const path = literal(args[outputAt + 1]);
    return path && path !== '/dev/null'
      ? { kind: 'edit', paths: [path] }
      : { kind: 'execute', paths: [] };
  }
  const documentAt = args.findIndex((token) => token === '<<' || token === '<<-');
  const inputs = documentAt < 0 ? args : args.slice(0, documentAt);
  const options = inputs.filter((token) => token.startsWith('-'));
  const operands = inputs.filter((token) => !token.startsWith('-')).map(literal);
  const execute = { kind: 'execute', paths: [] };
  if (name === 'sed') {
    const edit = options.some((flag) =>
      /^(?:-i(?:\.[\w-]+)?|--in-place(?:=\.[\w-]+)?)$/.test(flag),
    );
    const sedArguments = operands[0] === '' ? operands.slice(1) : operands;
    const paths = sedArguments.slice(1);
    if (edit && options.length === 1) return { kind: 'edit', paths };
    const printLines =
      options.length === 1 && options[0] === '-n' && /^\d+(?:,\d+)?p$/.test(sedArguments[0] ?? '');
    return printLines ? { kind: 'read', paths } : execute;
  }
  const kind = commandKinds.get(name) ?? 'execute';
  if (kind === 'execute') return execute;
  if (name === 'grep' || name === 'rg') {
    const simple = options.every((option) => /^(?:--|-[inqFvrHls]+)$/.test(option));
    return simple ? { kind, paths: operands.slice(1) } : execute;
  }
  if (name === 'find') return options.length ? execute : { kind, paths: operands };
  if (
    ['head', 'tail'].includes(name) &&
    /^-[nc]$/.test(inputs[0] ?? '') &&
    /^\d+$/.test(inputs[1] ?? '')
  )
    return { kind, paths: operands.slice(1) };
  if (options.some((flag) => !/^(?:--|-(?:[A-Za-z]))$/.test(flag))) return execute;
  if (['head', 'tail', 'nl', 'stat', 'wc'].includes(name) && options.some((flag) => flag !== '--'))
    return execute;
  return { kind, paths: name === 'cp' ? operands.slice(-1) : operands };
}

function shellFiles(command, project) {
  const remote = deviceScript(command, project);
  if (!remote) return {};
  let cwd;
  const paths = new Set();
  const actions = new Set();
  const delimiters = [];
  for (const line of remote.script.split('\n')) {
    if (delimiters.length) {
      const { end, tabs, quoted } = delimiters[0];
      if ((tabs ? line.replace(/^\t+/, '') : line) === end) delimiters.shift();
      else if (!quoted && /[$`\\]/.test(line)) return {};
      continue;
    }
    const tokens = line.match(shellTokens) ?? [];
    let words = [];
    const commentAt = tokens.findIndex((token) => token.startsWith('#'));
    const code = commentAt < 0 ? tokens : tokens.slice(0, commentAt);
    for (const [index, token] of [...code, ';'].entries()) {
      if (['(', ')', '<', '<<<', '||', '&'].includes(token)) return {};
      if (!shellSyntax.test(token) && literal(token) === undefined) return {};
      if (token === '<<' || token === '<<-') {
        const end = literal(tokens[index + 1]);
        if (!end) return {};
        delimiters.push({ end, tabs: token === '<<-', quoted: end !== tokens[index + 1] });
      }
      if (![';', '&&', '||', '|', '&'].includes(token)) {
        words.push(token);
        continue;
      }
      const name = literal(words[0]);
      if (name === 'cd') {
        const args = words.slice(words[1] === '--' ? 2 : 1);
        cwd =
          args.length === 1 && args[0] !== '-'
            ? devicePath(project, literal(args[0]), cwd)
            : undefined;
      } else if (words.length && name !== 'set') {
        const result = commandFiles(words);
        actions.add(result.kind);
        for (const value of result.paths) {
          const path = devicePath(project, value, cwd);
          if (path && paths.size < 32) paths.add(path);
        }
        if (['source', '.', 'eval', 'pushd', 'popd'].includes(name)) cwd = undefined;
      }
      words = [];
    }
  }
  if (delimiters.length) return {};
  const [kind] = actions;
  return {
    kind: !remote.mixed && actions.size === 1 ? kind : 'execute',
    paths: [...paths],
  };
}

const firstText = (...values) => values.find((value) => typeof value === 'string' && value.trim());

export function toolCall(name, input, context) {
  const rawInput = parseInput(input);
  const project = localProject(context ?? {});
  const shell = name === 'Bash' ? shellFiles(rawInput.command, project) : {};
  const kind = shell.kind ?? kinds.get(name) ?? 'other';
  const pathKeys = [
    'file_path',
    'filePath',
    'notebook_path',
    'path',
    'source',
    'old_path',
    'destination',
    'new_path',
  ];
  const fileFields = pathKeys.filter((key) => typeof rawInput[key] === 'string');
  const paths = shell.paths ?? [];
  const serverInput = {};
  const projected = { ...rawInput };
  if (context && name !== 'Bash' && ['read', 'edit', 'move', 'delete', 'search'].includes(kind)) {
    for (const key of fileFields) {
      const local = serverPath(project, rawInput[key]);
      if (local) {
        projected[key] = local;
        paths.push(local);
      } else delete projected[key];
      if (local !== rawInput[key]) serverInput[key] = rawInput[key];
    }
  }
  // T3 falls back to fields like file_path when locations is absent, so keep unmatched service paths as metadata.
  if (Object.keys(serverInput).length) projected.serverInput = serverInput;
  if (name === 'WebSearch') projected.variant = 'web_search';
  const line =
    kind === 'read' && Number.isSafeInteger(rawInput.offset) && rawInput.offset > 0
      ? rawInput.offset
      : undefined;
  const locations = [...new Set(paths)].map((path) => ({
    path,
    ...(line === undefined ? {} : { line }),
  }));
  const detail = firstText(
    rawInput.description,
    paths.map((path) => project.path.basename(path)).join(', '),
    ...fileFields.map((key) => rawInput[key]),
    rawInput.pattern,
    rawInput.url,
    rawInput.query,
    rawInput.subject,
    rawInput.prompt,
    typeof rawInput.command === 'string' ? rawInput.command.split('\n', 1)[0] : undefined,
  )
    ?.trim()
    .replace(/\s+/g, ' ');
  return {
    title: detail
      ? `${name}: ${detail.length > 120 ? `${detail.slice(0, 120)}…` : detail}`
      : name || 'Tool',
    kind,
    rawInput: projected,
    ...(locations.length ? { locations } : {}),
  };
}

const contentText = (text) => ({ type: 'content', content: { type: 'text', text } });

export function toolResult(name, output, exitCode) {
  const pictures = output && toolPictures(output);
  if (pictures)
    return {
      content: [
        ...(pictures.text ? [contentText(pictures.text.slice(0, OUTPUT_LIMIT))] : []),
        ...pictures.pictures.map((picture) => ({
          type: 'content',
          content: { type: 'image', mimeType: picture.type, data: picture.data },
        })),
      ],
    };
  let words = output ?? '';
  // The service serializes Claude's text blocks when it receives blocks rather than a string.
  if (words.startsWith('[') && words.includes('"text"')) {
    try {
      const blocks = JSON.parse(words);
      if (
        Array.isArray(blocks) &&
        blocks.every((block) => block?.type === 'text' && typeof block.text === 'string')
      )
        words = blocks.map((block) => block.text).join('\n');
    } catch {}
  }
  words = words.slice(0, OUTPUT_LIMIT);
  const content = words ? [contentText(words)] : undefined;
  const rawOutput =
    kinds.get(name) === 'execute'
      ? { output: words, ...(Number.isInteger(exitCode) ? { exitCode } : {}) }
      : words || undefined;
  return { ...(content ? { content } : {}), ...(rawOutput === undefined ? {} : { rawOutput }) };
}
