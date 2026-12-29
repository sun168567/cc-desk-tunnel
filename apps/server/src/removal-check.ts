// Claude Code asks before an `rm` that would remove a drive, a home folder, a system directory or the working
// directory, and refuses such a PowerShell `Remove-Item` or a `rd` in cmd, in every permission mode and whatever the
// classifier of auto mode makes of it (https://code.claude.com/docs/en/permission-modes#critical-paths). It looks for
// them in the commands its tools run on this server. What Claude runs on one of the user's computers, the script on
// the standard input of `ssh device-pwsh` or the command line after `ssh device`, is only data to `ssh` there, so the
// service looks for the same removals in it here, against the same list of targets, and its hook has the CLI ask
// about them (claude.ts, removal-hook.ts), the ones the CLI refuses outright too, so that the user decides. It
// never allows anything. As the CLI's own check does, it sees the removals a command writes out, not those a script
// works out as it runs, and what it cannot read it leaves to the CLI's permission flow.

// A removal found: what it names, as written, and the host it was sent to.
export type Removal = {
  target: string;
  host: string;
  // `rm` of Git Bash, macOS or Linux; otherwise `Remove-Item` of PowerShell or `rd` and `del` of cmd.
  rm: boolean;
  // A mounted drive's path, which the CLI asks about apart (`rm` only); or a PowerShell wildcard.
  mounted?: boolean;
  wildcard?: boolean;
  // Commands nested deeper than the check reads, among them a removal it cannot rule out.
  unchecked?: boolean;
};

// How deep the check follows commands run by other commands; past that, one that names a removal is asked about.
const DEPTH = 6;
const REMOVES = /(^|[^\w.-])(rm|rmdir|rd|del|erase|ri|remove-item)([^\w.-]|$)/i;
const unchecked = (text: string, host: string): Removal | undefined =>
  REMOVES.test(text)
    ? { target: text.trim().replace(/\s+/g, ' ').slice(0, 120), host, rm: true, unchecked: true }
    : undefined;

type Shell = 'sh' | 'ps' | 'cmd';
// A word as its shell reads it: literal text, quoted or not, a variable, or a command whose output it takes.
type Part =
  | { text: string; quoted: boolean }
  | { variable: string; guarded?: boolean }
  | { substitution: string; shell: Shell };
type Word = Part[];
// A path: from the filesystem root, a drive's root (`?` for the current or an unknown one), the home folder, or a
// volume named by its GUID, which may be any drive.
type Place = {
  root: 'posix' | 'drive' | 'home' | 'volume';
  drive?: string;
  segments: string[];
};
type Context = {
  host: string;
  cwd?: Place;
  home?: Place;
  project?: Place;
  // Variables a script set to the output of `pwd` and the like.
  directories: Set<string>;
  // The directories `pushd` left.
  stack: (Place | undefined)[];
  // Whether something gives the positional parameters `$1` and `$@` values: a function, `set --`, or the arguments
  // after the script of `bash -c`.
  positional: boolean;
  depth: number;
};

// Stand-ins in the text of a word: the home folder, the current directory, a glob character in quotes (no glob), and
// a value the check cannot know.
const HOME = '\uE001';
const CWD = '\uE002';
const QUOTED = '\uE003';
const UNKNOWN = '\uE004';

// ---- Reading the command Claude runs on this server ----------------------------------------------------------------

// The removal to ask about in a command for the Bash or Monitor tool, if any; `projectPath` is the session's project
// on its computer, which an `rm` there may not remove either, nor its parents.
export function deviceRemoval(command: string, projectPath?: string): Removal | undefined {
  const project = projectPath ? placeOf(projectPath.replace(/\\/g, '/'), 'sh', {}) : undefined;
  const projectPlace = project && project !== 'other' ? project : undefined;
  // A command the check fails on is one it could not read: asked about when it names a removal, as one nested too
  // deep, so that a fault here never lets a removal through.
  try {
    return serverScript(command, projectPlace, 0);
  } catch {
    return unchecked(command, 'device');
  }
}

// Variables the server's shell has set whatever the command, and those the command sets; the rest it expands to
// nothing before `ssh` sees them.
const SERVER_SET = new Set(
  'HOME USER LOGNAME PWD OLDPWD PATH SHELL TMPDIR HOSTNAME LANG TERM UID EUID PPID RANDOM SECONDS LINENO $ ? ! #'.split(
    ' ',
  ),
);
// Each pattern reads a bounded stretch from where it starts, so that a long command takes time in proportion to it.
function serverAssigned(command: string) {
  const names = new Set<string>();
  // `name=`, `name+=` and `name[index]=`, an index no longer than a word.
  for (const match of command.matchAll(
    /(?:^|[\s;&|(`])([A-Za-z_]\w*)(?:\[[^\]\s;&|()<>`]{0,80}\])?\+?=/g,
  ))
    names.add(match[1]);
  for (const match of command.matchAll(/\b(?:for|select)\s+([A-Za-z_]\w*)/g)) names.add(match[1]);
  // `read` and `mapfile` name their variables after their options, on the rest of their line.
  // One on the stretch of the one before is among its words already.
  let read = 0;
  for (const match of command.matchAll(/\b(read|mapfile|readarray)\b/g)) {
    if (match.index < read) continue;
    const from = match.index + match[0].length;
    const line = command.slice(from, from + 400).split(/[\n;&|)]/, 1)[0]!;
    read = from + line.length;
    const words = line.trim().split(/[ \t]+/);
    // The options that take a value; `read -a` names an array.
    const valued = match[1] === 'read' ? 'adinNptu' : 'dnOsuCc';
    for (let at = 0; at < words.length; at++) {
      const word = words[at]!;
      if (/^-\w+$/.test(word)) {
        if (valued.includes(word.at(-1)!)) {
          if (word.at(-1) === 'a' && match[1] === 'read' && words[at + 1])
            names.add(words[at + 1]!);
          at++;
        }
      } else if (/^[A-Za-z_]\w*$/.test(word)) names.add(word);
    }
  }
  for (const match of command.matchAll(/\bgetopts\s+\S+\s+([A-Za-z_]\w*)/g)) names.add(match[1]);
  return names;
}
function serverVariable(name: string, assigned: Set<string>) {
  return SERVER_SET.has(name) || assigned.has(name) || /^(CLAUDE|CC_DESK|ANTHROPIC)/.test(name)
    ? UNKNOWN
    : '';
}
// A word as the server's shell passes it on: quotes gone, variables in.
function serverText(word: Word, assigned: Set<string>) {
  return word
    .map((part) =>
      'text' in part
        ? part.text
        : 'variable' in part
          ? serverVariable(part.variable, assigned)
          : UNKNOWN,
    )
    .join('');
}
// A here-document whose delimiter is not quoted, as the server's shell expands it.
function serverExpand(body: string, assigned: Set<string>, depth = 0): string {
  // Defaults nested deeper than the check reads leave it unable to tell (see `deviceRemoval`).
  if (depth > DEPTH) throw new RangeError('nested too deep');
  let text = '';
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (c === '\\' && i + 1 < body.length && '$`\\'.includes(body[i + 1]!)) text += body[++i];
    else if (c === '$' && body[i + 1] === '(') {
      i = closing(body, i + 1);
      text += UNKNOWN;
    } else if (c === '`') {
      const end = body.indexOf('`', i + 1);
      i = end < 0 ? body.length : end;
      text += UNKNOWN;
    } else if (c === '$' && body[i + 1] === '{') {
      const end = body.indexOf('}', i);
      const inside = body.slice(i + 2, end < 0 ? undefined : end);
      const name = /^[#!]?([A-Za-z_]\w*|[0-9@*#?$!-])/.exec(inside)?.[1] ?? '';
      const value = serverVariable(name, assigned);
      // `${X:-dist}` and `${X=dist}` give a variable the server has not set its default.
      const fallback = /^:?[-=](.*)$/s.exec(inside.slice(inside.indexOf(name) + name.length));
      text += value === '' && fallback ? serverExpand(fallback[1]!, assigned, depth + 1) : value;
      i = end < 0 ? body.length : end;
    } else if (c === '$' && /[A-Za-z_0-9@*#?$!-]/.test(body[i + 1] ?? '')) {
      const name = /^([A-Za-z_]\w*|[0-9@*#?$!-])/.exec(body.slice(i + 1))![1];
      text += serverVariable(name, assigned);
      i += name.length;
    } else text += c;
  }
  return text;
}

function serverScript(
  command: string,
  project: Place | undefined,
  depth: number,
): Removal | undefined {
  if (depth > DEPTH) return /\bssh\b/.test(command) ? unchecked(command, 'device') : undefined;
  const commands = lexSh(command);
  const assigned = serverAssigned(command);
  const stdinOf = (inputs: Input[]) =>
    inputs.map((input) =>
      input.word
        ? serverText(input.word, assigned)
        : input.expand
          ? serverExpand(input.text, assigned)
          : input.text,
    );
  for (const [index, { words, input, piped }] of commands.entries()) {
    for (const word of words)
      for (const part of word)
        if ('substitution' in part) {
          const found = serverScript(part.substitution, project, depth + 1);
          if (found) return found;
        }
    const at = commandWord(words, 0);
    if (at === undefined || commandName(words[at]) !== 'ssh') continue;
    const target = sshTarget(words.slice(at + 1));
    if (!target) continue;
    // What `ssh` reads from its standard input: here-documents, or the output of `cat` or `echo` piped to it.
    const stdin = stdinOf(input);
    const before = commands[index - 1];
    if (!stdin.length && piped && before) {
      const at = commandWord(before.words, 0) ?? 0;
      const name = commandName(before.words[at] ?? []);
      const args = before.words.slice(at + 1).map((word) => serverText(word, assigned));
      const escapes = (text: string) => text.replace(/\\n/g, '\n').replace(/\\t/g, '\t');
      if (name === 'cat') stdin.push(...stdinOf(before.input));
      if (name === 'echo') {
        let flags = '';
        while (/^-[neE]+$/.test(args[0] ?? '')) flags += args.shift();
        stdin.push(flags.includes('e') ? escapes(args.join(' ')) : args.join(' '));
      }
      // `printf` with lines as its arguments, or a format alone.
      if (name === 'printf') {
        const format = args.shift() ?? '';
        stdin.push(escapes(args.length ? args.join(/\\n/.test(format) ? '\n' : ' ') : format));
      }
    }
    const remote = target.command.map((word) => serverText(word, assigned)).join(' ');
    const home = project && homeOf(project);
    // An SSH command starts in the home folder.
    const context = (): Context => ({
      host: target.host,
      ...(project ? { project } : {}),
      ...(home ? { home } : {}),
      cwd: home ?? { root: 'home', segments: [] },
      directories: new Set(),
      stack: [],
      positional: false,
      depth: 0,
    });
    // A host named after a shell runs its script in that shell; the computer's own name runs a command line, in cmd.exe
    // on Windows and the login shell elsewhere, either of which is read here.
    const shell = /-pwsh$/i.test(target.host)
      ? 'ps'
      : /-(bash|zsh)$/i.test(target.host)
        ? 'sh'
        : undefined;
    const scripts: [string, Shell][] = shell
      ? stdin.map((text) => [text, shell])
      : [remote, ...stdin].flatMap((text): [string, Shell][] => [
          [text, 'cmd'],
          [text, 'sh'],
        ]);
    // `pwsh -Command -` and `powershell -Command -` run the standard input as PowerShell.
    if (!shell && stdin.length && powershellReadsStdin(remote))
      scripts.push(...stdin.map((text): [string, Shell] => [text, 'ps']));
    for (const [text, kind] of scripts) {
      const found = scan(text, kind, context());
      if (found) return found;
    }
  }
  return undefined;
}

// The host and the command line of an `ssh` to one of the user's computers, whose host names all begin `device`.
const SSH_VALUES = new Set('BbcDEeFIiJLlmOoPpQRSWw');
function sshTarget(args: Word[]) {
  // `-o RemoteCommand=…` gives the command line when none follows the host.
  let given: string | undefined;
  const optionAt = (at: number) => {
    const text = literal(args[at]) ?? '';
    const value = /^-o(.+)$/.exec(text)?.[1] ?? (text === '-o' ? literal(args[at + 1] ?? []) : '');
    const command = /^\s*remotecommand\s*[=\s]\s*([^]*)$/i.exec(value ?? '')?.[1];
    if (command) given = command;
  };
  for (let index = 0; index < args.length; index++) {
    const text = literal(args[index]);
    if (text === undefined) return undefined;
    if (text === '--') continue;
    if (text.startsWith('-') && text.length > 1) {
      optionAt(index);
      for (let at = 1; at < text.length; at++)
        if (SSH_VALUES.has(text[at])) {
          if (at === text.length - 1) index++;
          break;
        }
      continue;
    }
    const host = text.replace(/^[^@]*@/, '');
    if (!/^device(-[a-z0-9-]+)?$/i.test(host)) return undefined;
    // OpenSSH reads options after the host too, up to the command or `--`.
    let at = index + 1;
    while (at < args.length) {
      const option = literal(args[at]);
      if (option === '--') {
        at++;
        break;
      }
      if (option === undefined || !/^-./.test(option)) break;
      optionAt(at);
      const value = [...option.slice(1)].findIndex((letter) => SSH_VALUES.has(letter));
      at += value >= 0 && value === option.length - 2 ? 2 : 1;
    }
    const command = args.slice(at);
    return {
      host,
      command: command.length || !given ? command : [[{ text: given, quoted: true }]],
    };
  }
  return undefined;
}

// ---- The scripts on the user's computer ----------------------------------------------------------------------------

function scan(script: string, shell: Shell, context: Context): Removal | undefined {
  if (context.depth > DEPTH) return unchecked(script, context.host);
  if (shell === 'sh') {
    if (/(^|[\s;&|(){}])([A-Za-z_][\w-]*\s*\(\s*\)|function\s+[\w-]+|set\s+--?\s)/.test(script))
      context.positional = true;
    // The current directory of each subshell the commands are in.
    const outer: (Place | undefined)[] = [];
    for (const { words, input, subshell } of lexSh(script)) {
      while (outer.length > subshell) context.cwd = outer.pop();
      while (outer.length < subshell) outer.push(context.cwd);
      const found = shCommand(
        words,
        context,
        input.map((item) => item.text),
      );
      if (found) return found;
    }
  } else if (shell === 'ps') {
    for (const words of lexPs(script)) {
      const found = psCommand(words, context);
      if (found) return found;
    }
  } else
    for (const words of lexCmd(script)) {
      const found = cmdCommand(words, context);
      if (found) return found;
    }
  return undefined;
}
const nested = (script: string, shell: Shell, context: Context, positional = context.positional) =>
  scan(script, shell, {
    ...context,
    directories: new Set(context.directories),
    positional,
    depth: context.depth + 1,
  });

// Commands that run the rest of their words as a command, and how many of the words after them are their own.
function commandWord(words: Word[], from: number): number | undefined {
  let index = from;
  while (index < words.length) {
    const text = literal(words[index]);
    // Variables set for the command alone.
    if (text !== undefined && /^[A-Za-z_][A-Za-z0-9_]*=/.test(text)) {
      index++;
      continue;
    }
    const name = commandName(words[index]);
    if (
      [
        'sudo',
        'command',
        'builtin',
        'exec',
        'nohup',
        'time',
        'nice',
        'timeout',
        'env',
        'busybox',
        'sshpass',
      ].includes(name)
    ) {
      index++;
      while (index < words.length) {
        const option = literal(words[index]);
        if (option === undefined || !option.startsWith('-')) break;
        const values =
          name === 'sshpass' ? ['-p', '-f', '-d', '-P'] : ['-u', '-g', '-n', '-s', '-k'];
        index += values.includes(option) && name !== 'env' ? 2 : 1;
      }
      // `timeout` takes how long first, `env` variables.
      if (name === 'timeout' && index < words.length) index++;
      continue;
    }
    return index;
  }
  return undefined;
}

function shCommand(words: Word[], context: Context, input: string[] = []): Removal | undefined {
  for (const word of words)
    for (const part of word)
      if ('substitution' in part) {
        const found = nested(part.substitution, 'sh', context);
        if (found) return found;
      }
  // Variables given the output of `pwd` and the like name a directory that may be the project or one above it.
  for (const word of words) {
    const text = word[0] && 'text' in word[0] && !word[0].quoted ? word[0].text : '';
    const assigned = /^([A-Za-z_][A-Za-z0-9_]*)=$/.exec(text);
    const value = word[1];
    if (assigned && value && 'substitution' in value && word.length === 2)
      if (
        /^\s*(pwd|git\s+rev-parse\s+--show-(toplevel|cdup)|realpath|readlink|dirname|cd\b)/.test(
          value.substitution,
        )
      )
        context.directories.add(assigned[1]);
  }
  const at = commandWord(words, 0);
  if (at === undefined) return undefined;
  const name = commandName(words[at]);
  const args = words.slice(at + 1);
  if (name === 'rm' || name === 'rmdir') return shRemoval(args, context, name === 'rmdir');
  if (name === 'cd' || name === 'pushd') {
    const operands = args.filter((word) => literal(word) !== '-P' && literal(word) !== '-L');
    // Given two, `cd` fails and stays, as it does reading cmd's `cd /d D:\work`.
    if (operands.length > 1) return undefined;
    const target = operands[0];
    if (name === 'pushd') context.stack = [...context.stack, context.cwd];
    context.cwd = target ? cdPlace(wordText(target, 'sh', context), 'sh', context) : home(context);
    return undefined;
  }
  if (name === 'popd') {
    context.cwd = context.stack.at(-1);
    context.stack = context.stack.slice(0, -1);
    return undefined;
  }
  if (name === 'eval')
    return nested(args.map((word) => script(word, 'sh', 'sh', context)).join(' '), 'sh', context);
  // A shell reading its script from a here-document or string.
  if (SHELLS.includes(name) && !args.some((word) => /^-[a-z]*c[a-z]*$/.test(literal(word) ?? '')))
    for (const text of input) {
      const found = nested(
        text,
        'sh',
        context,
        args.some((word) => !/^-/.test(literal(word) ?? '-')),
      );
      if (found) return found;
    }
  // The commands `find` runs on what it finds, and `xargs` on what it reads.
  if (name === 'find') {
    for (let at = 0; at < args.length; at++)
      if (/^-(exec|execdir|ok|okdir)$/.test(literal(args[at]) ?? '')) {
        const end = args.findIndex(
          (word, index) => index > at && /^[;+]$/.test(literal(word) ?? ''),
        );
        const found = shCommand(args.slice(at + 1, end < 0 ? undefined : end), context);
        if (found) return found;
      }
    return undefined;
  }
  if (name === 'xargs') {
    let at = 0;
    while (at < args.length && /^-/.test(literal(args[at]) ?? ''))
      at += /^-[IdEeLnPs]$/.test(literal(args[at]) ?? '') ? 2 : 1;
    return shCommand(args.slice(at), context);
  }
  return runsOther(name, args, 'sh', context);
}

const SHELLS = ['bash', 'sh', 'zsh', 'dash', 'ksh'];
const PS_OPTIONS_WITH_VALUE = new Set([
  '-executionpolicy',
  '-ep',
  '-ex',
  '-workingdirectory',
  '-wd',
  '-configurationname',
  '-settingsfile',
  '-windowstyle',
  '-w',
  '-outputformat',
  '-of',
  '-inputformat',
  '-if',
  '-version',
  '-v',
  '-psconsolefile',
  '-custompipename',
]);
// Whether a command line starts PowerShell on its standard input, as `pwsh -Command -` does.
function powershellReadsStdin(scriptText: string): boolean {
  const commands = [...lexSh(scriptText).map(({ words }) => words), ...lexCmd(scriptText)];
  for (const words of commands) {
    const at = commandWord(words, 0);
    if (at === undefined) continue;
    const name = commandName(words[at]);
    if (name !== 'pwsh' && name !== 'powershell') continue;
    const args = words.slice(at + 1);
    for (let index = 0; index < args.length; index++) {
      const option = (literal(args[index] ?? []) ?? '').toLowerCase().replace(/^\//, '-');
      if (!option.startsWith('-')) break;
      const takes = (full: string, shortest: number) =>
        option.length > shortest && full.startsWith(option.slice(1));
      if (option === '-e' || option === '-ec' || takes('encodedcommand', 1)) break;
      if (option === '-c' || takes('command', 1)) {
        if (literal(args[index + 1] ?? []) === '-') return true;
        break;
      }
      if (option === '-f' || takes('file', 1)) break;
      // Options that take a value.
      if (PS_OPTIONS_WITH_VALUE.has(option)) index++;
    }
  }
  return false;
}
// A shell started on a command of its own: `bash -c`, `cmd /c`, `powershell -Command` and `-EncodedCommand`.
function runsOther(name: string, args: Word[], from: Shell, context: Context): Removal | undefined {
  if (SHELLS.includes(name)) {
    const at = args.findIndex((word) => /^-[a-z]*c[a-z]*$/.test(literal(word) ?? ''));
    if (at < 0 || !args[at + 1]) return undefined;
    return nested(script(args[at + 1], from, 'sh', context), 'sh', context, args.length > at + 2);
  }
  if (name === 'cmd') {
    const at = args.findIndex((word) => /^\/\/?[ck]$/i.test(literal(word) ?? ''));
    if (at < 0) return undefined;
    // One word after `/c` is the whole command line; several are its words, each quoted again if it holds spaces.
    const rest = args.slice(at + 1);
    return nested(
      rest.map((word) => script(word, from, 'cmd', context, rest.length > 1)).join(' '),
      'cmd',
      context,
    );
  }
  // A Linux command line in WSL, from Windows.
  if (name === 'wsl' || name === 'wsl.exe') {
    let at = 0;
    while (at < args.length) {
      const option = literal(args[at]) ?? '';
      if (option === '--' || option === '-e' || option === '--exec') {
        at++;
        break;
      }
      if (!option.startsWith('-')) break;
      at += /^(-d|--distribution|-u|--user|--cd)$/.test(option) ? 2 : 1;
    }
    const rest = args.slice(at);
    return rest.length
      ? nested(rest.map((word) => script(word, from, 'sh', context, true)).join(' '), 'sh', context)
      : undefined;
  }
  if (name === 'powershell' || name === 'pwsh') {
    for (let at = 0; at < args.length; at++) {
      const option = (literal(args[at]) ?? '').toLowerCase().replace(/^\//, '-');
      // Windows PowerShell runs its first other word as a command; PowerShell 7 runs it as a script file.
      if (!option.startsWith('-')) {
        if (name !== 'powershell') return undefined;
        const rest = args.slice(at);
        return nested(
          rest.map((word) => script(word, from, 'ps', context, rest.length > 1)).join(' '),
          'ps',
          context,
        );
      }
      const takes = (full: string, shortest: number) =>
        option.length > shortest && full.startsWith(option.slice(1));
      if (option === '-e' || option === '-ec' || takes('encodedcommand', 1)) {
        const encoded = literal(args[at + 1] ?? []);
        return encoded
          ? nested(Buffer.from(encoded, 'base64').toString('utf16le'), 'ps', context)
          : undefined;
      }
      if (option === '-c' || takes('command', 1)) {
        const rest = args.slice(at + 1);
        return nested(
          rest.map((word) => script(word, from, 'ps', context, rest.length > 1)).join(' '),
          'ps',
          context,
        );
      }
      if (option === '-f' || takes('file', 1)) return undefined;
      // Options that take a value.
      if (PS_OPTIONS_WITH_VALUE.has(option)) at++;
    }
  }
  return undefined;
}

// A word of one shell as the text of a script for another, as the shell that runs the command passes it on: what
// it knows put in, a command's output or a variable left for the other shell to read as unknown, quoted again where
// it holds spaces. The first shell expands the positional parameters it was not given to nothing.
function script(word: Word, from: Shell, to: Shell, context: Context, quote = false): string {
  let text = '';
  for (const part of word) {
    if ('text' in part) text += part.text;
    else if ('variable' in part) {
      const known = knownVariable(part.variable, from, context);
      if (known !== undefined) text += known;
      else if (from === 'sh' && /^[0-9@*]$/.test(part.variable) && !context.positional) text += '';
      // cmd reads a variable that follows literal text as nothing, as Claude Code does `"C:\$name"`.
      else if (to === 'cmd') text += text ? '' : UNKNOWN;
      else
        text +=
          to === 'sh' ? `\${${part.variable}${part.guarded ? ':?' : ''}}` : `$${part.variable}`;
    } else text += to === 'cmd' ? (text ? '' : UNKNOWN) : `$(${part.substitution})`;
  }
  if (!quote || !/\s/.test(text)) return text;
  return to === 'ps' ? `'${text.replace(/'/g, "''")}'` : `"${text}"`;
}

function shRemoval(args: Word[], context: Context, rmdir = false): Removal | undefined {
  let recursive = false;
  let options = true;
  const targets: Word[] = [];
  for (const word of args) {
    const text = literal(word);
    if (options && text === '--') options = false;
    else if (options && text !== undefined && /^-./.test(text)) {
      if (text === '--recursive' || /^-[a-zA-Z]*[rR]/.test(text)) recursive = true;
    } else targets.push(word);
  }
  for (const target of targets) {
    // `rmdir /s /q build` is cmd's; to sh `/s` is a folder at the root, which `rmdir` leaves unless it is empty.
    if (rmdir && /^\/[a-z]$/i.test(literal(target) ?? '')) continue;
    const found = shTarget(target, recursive, context);
    if (found) return found;
  }
  return undefined;
}

// Top-level directory names that a variable before them, were it empty, would turn into one at the root.
const COMMON = new Set(
  'bin boot dev etc home lib lib64 media mnt opt private proc root run sbin srv sys tmp usr var users volumes applications library system windows programdata'.split(
    ' ',
  ),
);

function shTarget(word: Word, recursive: boolean, context: Context): Removal | undefined {
  const hit = (mounted = false): Removal => ({
    target: shown(word),
    host: context.host,
    rm: true,
    ...(mounted ? { mounted } : {}),
  });
  const first = word[0];
  // An empty operand, as in `rm -f ''`, names nothing.
  if (literal(word) === '') return undefined;
  // Git Bash reads a lone backslash as the current drive's root.
  if (
    word.every((part) => 'text' in part) &&
    /^\\+$/.test(word.map((part) => ('text' in part ? part.text : '')).join(''))
  )
    return hit();
  // Nothing but a command's output: there is nothing to check before it runs.
  if (word.length === 1 && 'substitution' in first) return recursive ? hit() : undefined;
  if ('variable' in first && context.directories.has(first.variable))
    if (word.slice(1).every((part) => 'text' in part && /^\/*$/.test(part.text))) return hit();
  // A variable or parameter the command does not set, first in the word: were it empty, what follows starts at the
  // root. That is a removal of the root, of everything at the root, or of a common directory at the root.
  if (
    'variable' in first &&
    !first.guarded &&
    knownVariable(first.variable, 'sh', context) === undefined
  ) {
    // Positional parameters something gives values to are as good as a literal path.
    if (/^[0-9@*]$/.test(first.variable) && context.positional) return undefined;
    const rest = wordText(word.slice(1), 'sh', context);
    if (rest.includes(UNKNOWN) || !rest.startsWith('/')) return undefined;
    const segments = rest.split('/').filter(Boolean);
    if (
      segments.length === 0 ||
      (segments.length === 1 && (segments[0] === '*' || COMMON.has(segments[0].toLowerCase())))
    )
      return hit();
    return undefined;
  }
  // A command's output at the end names what is before it, were it empty.
  const last = word.at(-1)!;
  const text = wordText(
    'substitution' in last && word.length > 1 ? word.slice(0, -1) : word,
    'sh',
    context,
  );
  if (text.includes(UNKNOWN)) return undefined;
  return pathCheck(text, 'sh', context, recursive)
    ? hit(pathCheck(text, 'sh', context, recursive) === 'mounted')
    : undefined;
}

// Whether a target in `rm` reaches a critical path: one itself, everything under one, or more than can be told.
function pathCheck(
  text: string,
  shell: Shell,
  context: Context,
  recursive: boolean,
): 'critical' | 'mounted' | undefined {
  const slash = /[\\/]$/.test(text);
  const place = placeOf(text, shell, context);
  // A last `*` (or `.*`) takes everything in the folder before it; `*.log` or `*/node_modules` take only some of it.
  const everything = /(^|[\\/])\.?\*[\\/]?$/.test(text);
  // After a `cd` to where cannot be told, as in `cd "$DIR" && rm -rf a/*`, that may be any folder.
  if (!place) return everything ? 'critical' : undefined;
  if (place === 'other') return undefined;
  const globs = place.segments.map((segment) => /[*?[]/.test(segment));
  if (!globs.includes(true)) {
    if (critical(place, true) || projectOrAbove(place, context)) return 'critical';
    return recursive && mounted(place) ? 'mounted' : undefined;
  }
  if (!everything || globs.slice(0, -1).some(Boolean)) {
    // `logs/*/` and `logs/*/*`: which directories they reach cannot be told before the command runs.
    return everything && (slash || globs.slice(0, -1).some(Boolean)) ? 'critical' : undefined;
  }
  if (slash) return 'critical';
  const base = { ...place, segments: place.segments.slice(0, -1) };
  if (critical(base, true) || projectOrAbove(base, context)) return 'critical';
  return mounted(base) ? 'mounted' : undefined;
}

function psCommand(words: Word[], context: Context): Removal | undefined {
  for (const word of words)
    for (const part of word)
      if ('substitution' in part) {
        const found = nested(part.substitution, 'ps', context);
        if (found) return found;
      }
  let at = 0;
  // `. command`, and the command whose output `$x =` keeps.
  if (literal(words[0] ?? []) === '.' && words.length > 1) at = 1;
  else if (
    words[0]?.length === 1 &&
    'variable' in words[0][0] &&
    /^[+-]?=$/.test(literal(words[1] ?? []) ?? '')
  )
    at = 2;
  if (!words[at]) return undefined;
  const name = commandName(words[at]);
  const args = words.slice(at + 1);
  if (['remove-item', 'rm', 'del', 'erase', 'rd', 'rmdir', 'ri'].includes(name))
    return psRemoval(args, context);
  if (['set-location', 'sl', 'cd', 'chdir', 'push-location', 'pushd'].includes(name)) {
    const target = pathArguments(args)[0];
    context.cwd = target
      ? cdPlace(wordText(target.word, 'ps', context), 'ps', context)
      : context.cwd;
    return undefined;
  }
  if (name === 'invoke-expression' || name === 'iex') {
    const command = args.filter(
      (word) => !/^-c(o(m(m(a(nd?)?)?)?)?)?:?$/i.test(literal(word) ?? ''),
    );
    return nested(command.map((word) => wordText(word, 'ps', context)).join(' '), 'ps', context);
  }
  return runsOther(name, args, 'ps', context);
}

// The paths given to a PowerShell command: `-Path`, `-LiteralPath` and their aliases, or the first word that is no
// parameter, each with what follows it after commas.
const PS_VALUES = new Set(
  'filter include exclude credential stream erroraction ea warningaction wa informationaction infa errorvariable ev warningvariable wv outvariable ov outbuffer ob pipelinevariable pv informationvariable iv stackname'.split(
    ' ',
  ),
);
function pathArguments(args: Word[]) {
  const paths: { word: Word; literal: boolean }[] = [];
  let positional = false;
  for (let index = 0; index < args.length; index++) {
    const word = args[index];
    if (isComma(word)) continue;
    const head = word[0] && 'text' in word[0] && !word[0].quoted ? word[0].text : '';
    const parameter = /^-([A-Za-z][A-Za-z0-9]*)(:?)/.exec(head);
    let isLiteral = false;
    let value: Word | undefined;
    if (parameter) {
      const name = parameter[1].toLowerCase();
      const path = name.length >= 2 && 'path'.startsWith(name);
      // `-PSPath` is an alias of `-LiteralPath`.
      isLiteral =
        name === 'lp' || name === 'pspath' || (name.length >= 3 && 'literalpath'.startsWith(name));
      if (!path && !isLiteral) {
        // A parameter that takes a value, by its name, an alias, or a prefix of its name.
        const valued =
          PS_VALUES.has(name) ||
          (name.length >= 3 && [...PS_VALUES].some((value) => value.startsWith(name)));
        if (valued && !parameter[2]) index++;
        continue;
      }
      // `-Path:C:\x` takes what follows the colon.
      if (parameter[2]) {
        const rest = head.slice(parameter[0].length);
        value = [...(rest ? [{ text: rest, quoted: false }] : []), ...word.slice(1)];
      } else value = args[++index];
    } else if (!positional) {
      positional = true;
      value = word;
    } else {
      // A second word that is no parameter binds to none: PowerShell stops the command, as it does `rmdir /s /q x`.
      return [];
    }
    while (value) {
      paths.push({ word: value, literal: isLiteral });
      if (!args[index + 1] || !isComma(args[index + 1])) break;
      index += 2;
      value = args[index];
    }
  }
  return paths;
}

function psRemoval(args: Word[], context: Context): Removal | undefined {
  for (const { word, literal: isLiteral } of pathArguments(args)) {
    const hit = (wildcard = false): Removal => ({
      target: shown(word),
      host: context.host,
      rm: false,
      ...(wildcard ? { wildcard } : {}),
    });
    const text = wordText(word, 'ps', context);
    // A wildcard at the end empties whatever is before it, a variable not excepted.
    if (!isLiteral && (text.trimEnd() === '*' || /[\\/]\*$/.test(text))) return hit(true);
    if (text.includes(UNKNOWN)) continue;
    const place = placeOf(text, 'ps', context);
    if (place && place !== 'other' && critical(place)) return hit();
  }
  return undefined;
}

function cmdCommand(words: Word[], context: Context): Removal | undefined {
  // The command after `do` or `else`, and after the condition of `if`, however many come before it.
  let from = 0;
  for (;;) {
    const name = commandName(words[from] ?? []);
    if (name === 'do' || name === 'else') from++;
    else if (name === 'if') {
      let at = from + 1;
      const is = (value: string) => (literal(words[at] ?? []) ?? '').toLowerCase() === value;
      if (is('/i')) at++;
      if (is('not')) at++;
      if (is('exist') || is('defined') || is('errorlevel') || is('cmdextversion')) at += 2;
      else if ((words[at] ?? []).some((part) => 'text' in part && part.text.includes('=='))) at++;
      else at += 3;
      from = at;
    } else break;
  }
  if (from) words = words.slice(from);
  if (!words.length) return undefined;
  // `@` before a command, and switches written on to its name, as in `rd/s/q`.
  const head = literal(words[0] ?? [])?.replace(/^@+/, '');
  const glued = head !== undefined ? /^([a-z]+)(\/.*)$/i.exec(head) : null;
  if (head !== undefined && (glued || head !== literal(words[0]!)))
    words = [
      [{ text: glued ? glued[1] : head, quoted: false }],
      ...(glued ? glued[2].split(/(?=\/)/).map((text): Word => [{ text, quoted: false }]) : []),
      ...words.slice(1),
    ];
  const name = commandName(words[0] ?? []);
  const args = words.slice(1);
  if (['rd', 'rmdir', 'del', 'erase'].includes(name)) {
    for (const word of args) {
      const text = wordText(word, 'cmd', context);
      if (text.startsWith('/')) continue;
      if (text.includes(UNKNOWN)) continue;
      // A wildcard at the end counts as the folder it empties.
      const folder = text.replace(/[\\/]?\*(\.\*)?$/, '') || (text.startsWith('*') ? CWD : text);
      const place = placeOf(folder, 'cmd', context);
      if (place && place !== 'other' && critical(place))
        return { target: shown(word), host: context.host, rm: false };
    }
    return undefined;
  }
  if (name === 'cd' || name === 'chdir' || name === 'pushd') {
    const target = args.find((word) => !/^\/d$/i.test(literal(word) ?? ''));
    if (!target) return undefined;
    const place = cdPlace(wordText(target, 'cmd', context), 'cmd', context);
    // Without `/d`, `cd` to another drive keeps the current one; the home folder is on C:.
    const drive =
      context.cwd?.root === 'drive'
        ? context.cwd.drive
        : context.cwd?.root === 'home'
          ? 'c'
          : undefined;
    const switches = name === 'pushd' || args.some((word) => /^\/d$/i.test(literal(word) ?? ''));
    if (switches || place?.root !== 'drive' || place.drive === drive) context.cwd = place;
    return undefined;
  }
  return runsOther(name, args, 'cmd', context);
}

// ---- Paths ---------------------------------------------------------------------------------------------------------

function home(context: Context): Place {
  return context.home ?? { root: 'home', segments: [] };
}
// The home folder a project in one names: `C:\Users\<name>`, `/Users/<name>` or `/home/<name>`.
function homeOf(project: Place): Place | undefined {
  const [top, name] = project.segments;
  if (!name) return undefined;
  if (project.root === 'drive' && top === 'users') return { ...project, segments: [top, name] };
  if (project.root === 'posix' && (top === 'users' || top === 'home'))
    return { ...project, segments: [top, name] };
  return undefined;
}
function cdPlace(text: string, shell: Shell, context: Context): Place | undefined {
  if (text.includes(UNKNOWN)) return undefined;
  const place = placeOf(text, shell, context);
  return place && place !== 'other' ? place : undefined;
}

// Where a path leads, from the current directory where it is relative; `other` for what is no folder of this
// computer's disks (a share, the registry); none where the current directory is not known.
function placeOf(
  raw: string,
  shell: Shell,
  context: Pick<Context, 'cwd' | 'home'>,
): Place | 'other' | undefined {
  // A `?` in quotes, kept from being a glob, is still the `?` of `\\?\`.
  let text = raw.replace(/\\/g, '/').replace(new RegExp(`^//${QUOTED}/`), '//?/');
  let place: Place;
  let match: RegExpExecArray | null;
  if (text.startsWith(HOME)) {
    place = context.home ?? { root: 'home', segments: [] };
    text = text.slice(1);
  } else if (text.startsWith(CWD)) {
    if (!context.cwd) return undefined;
    place = context.cwd;
    text = text.slice(1);
  } else if ((match = /^\/\/[?.]\/([a-z?]):(\/|$)/i.exec(text))) {
    place = { root: 'drive', drive: match[1].toLowerCase(), segments: [] };
    text = text.slice(match[0].length);
  } else if ((match = /^\/\/[?.]\/volume\{[^}]*\}(\/|$)/i.exec(text))) {
    place = { root: 'volume', segments: [] };
    text = text.slice(match[0].length);
  } else if ((match = /^\/\/(localhost|127\.0\.0\.1|\.)\/([a-z])\$(\/|$)/i.exec(text))) {
    place = { root: 'drive', drive: match[2].toLowerCase(), segments: [] };
    text = text.slice(match[0].length);
  } else if (/^\/\/[^/]/.test(text)) return 'other';
  else if (shell === 'ps' && (match = /^(microsoft\.powershell\.core\/)?filesystem::/i.exec(text)))
    return placeOf(text.slice(match[0].length), shell, context);
  else if ((match = /^([a-z?]):/i.exec(text))) {
    place = { root: 'drive', drive: match[1].toLowerCase(), segments: [] };
    text = text.slice(2);
  } else if (shell === 'ps' && /^[a-z][\w.-]+:/i.test(text)) return 'other';
  else if (text.startsWith('/'))
    place =
      shell === 'sh'
        ? { root: 'posix', segments: [] }
        : { root: 'drive', drive: '?', segments: [] };
  else {
    if (!context.cwd) return undefined;
    place = context.cwd;
  }
  // No real path is this deep; a script that gets there by `cd` after `cd` is somewhere the check cannot tell.
  if (place.segments.length > 255) return undefined;
  const segments = [...place.segments];
  let root = place;
  for (const segment of text.split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      // Above the home folder is the folder of all users', and above that a root.
      if (!segments.length && root.root === 'home')
        ((root = { root: 'drive', drive: '?', segments: [] }), segments.push('users'));
      segments.pop();
      continue;
    }
    segments.push(segment.toLowerCase());
  }
  // Git Bash names a drive as a directory at the root: `/c/Users`.
  if (root.root === 'posix' && segments[0] && /^[a-z]$/.test(segments[0]))
    return { root: 'drive', drive: segments[0], segments: segments.slice(1) };
  // WSL names one as `/mnt/c`.
  if (root.root === 'posix' && segments[0] === 'mnt' && segments[1] && /^[a-z]$/.test(segments[1]))
    return { root: 'drive', drive: segments[1], segments: segments.slice(2) };
  return { ...root, segments };
}

// A filesystem or drive root, a directory right under one, or a home folder.
function critical(place: Place, rm = false): boolean {
  const [top] = place.segments;
  const depth = place.segments.length;
  // A volume named by its GUID may be any drive; `rm` asks about anything on one.
  if (place.root === 'volume') return rm || depth <= 1;
  if (place.root === 'home') return depth === 0;
  if (depth <= 1) return true;
  return depth === 2 && (top === 'users' || (place.root === 'posix' && top === 'home'));
}
function projectOrAbove(place: Place, context: Context): boolean {
  const project = context.project;
  if (!project || project.root !== place.root || project.drive !== place.drive) return false;
  return (
    place.segments.length <= project.segments.length &&
    place.segments.every((segment, index) => segment === project.segments[index])
  );
}
// The paths of mounted drives that the CLI asks about on macOS and Linux.
function mounted(place: Place): boolean {
  if (place.root !== 'posix') return false;
  const [a, b] = place.segments;
  const depth = place.segments.length;
  if (a === 'volumes') return depth === 2 || depth === 3;
  if (a === 'system' && b === 'volumes') return depth >= 2 && depth <= 4;
  if (a === 'media') return depth >= 2 && depth <= 4;
  if (a === 'run' && b === 'media') return depth >= 3 && depth <= 5;
  if (a === 'mnt') return depth === 2 || (depth === 3 && /^[a-z]$/.test(b));
  return false;
}

// ---- Words ---------------------------------------------------------------------------------------------------------

// The values of variables that name places: the home folder, the current directory, Windows' folders.
const PLACES: Record<string, string> = {
  HOME: HOME,
  USERPROFILE: HOME,
  HOMEDRIVE: '?:',
  HOMEPATH: '/users/-',
  SYSTEMDRIVE: '?:',
  SYSTEMROOT: '?:/windows',
  WINDIR: '?:/windows',
  PROGRAMFILES: '?:/program files',
  'PROGRAMFILES(X86)': '?:/program files (x86)',
  PROGRAMW6432: '?:/program files',
  PROGRAMDATA: '?:/programdata',
  ALLUSERSPROFILE: '?:/programdata',
  PUBLIC: '?:/users/public',
  APPDATA: `${HOME}/appdata/roaming`,
  LOCALAPPDATA: `${HOME}/appdata/local`,
  PWD: CWD,
  // The user's own name, which makes `C:\Users\%USERNAME%` the home folder.
  USERNAME: 'user',
  USER: 'user',
  LOGNAME: 'user',
};
function knownVariable(name: string, shell: Shell, context: Context): string | undefined {
  // A POSIX shell tells `$home` from `$HOME`; PowerShell and cmd do not.
  const key = shell === 'sh' ? name : name.replace(/^env:/i, '').toUpperCase();
  // In PowerShell only `$HOME` and `$PWD` are such variables of its own; the rest come from the environment.
  if (shell === 'ps' && !/^env:/i.test(name) && key !== 'HOME' && key !== 'PWD') return undefined;
  const value = PLACES[key];
  if (value === CWD && !context.cwd) return undefined;
  return value;
}

// A word's text with what is known put in; a variable or command output not known is UNKNOWN. (A shell that hands a
// command line to cmd puts in nothing for one after literal text, see `script`.)
function wordText(word: Word, shell: Shell, context?: Context): string {
  let text = '';
  for (const [index, part] of word.entries()) {
    if ('text' in part) {
      // Quotes keep sh from reading a glob; PowerShell and cmd read wildcards in quotes too.
      let value = part.quoted && shell === 'sh' ? part.text.replace(/[*?[]/g, QUOTED) : part.text;
      // `~` at the start of a word, in sh where it is not quoted.
      if (index === 0 && /^~(\/|\\|$)/.test(part.text) && (shell === 'ps' || !part.quoted))
        value = HOME + value.slice(1);
      // Another user's home folder: `~root` is `/root`.
      else if (
        index === 0 &&
        shell === 'sh' &&
        !part.quoted &&
        /^~[a-z_][\w.-]*(\/|$)/i.test(part.text)
      )
        value = value.replace(/^~([^/]+)/, (_, name: string) =>
          name === 'root' ? '/root' : `/home/${name}`,
        );
      text += value;
    } else if ('variable' in part) {
      const known = context && knownVariable(part.variable, shell, context);
      text += known ?? UNKNOWN;
    } else text += UNKNOWN;
  }
  return text;
}
// A word's text as it reads, quotes and all left out.
function plain(word: Word): string {
  return word
    .map((part) =>
      'text' in part
        ? part.text
        : 'variable' in part
          ? `\${${part.variable}}`
          : `$(${part.substitution})`,
    )
    .join('');
}
function literal(word: Word): string | undefined {
  return word.every((part) => 'text' in part)
    ? word.map((part) => ('text' in part ? part.text : '')).join('')
    : undefined;
}
function isComma(word: Word) {
  return word.length === 1 && 'text' in word[0] && !word[0].quoted && word[0].text === ',';
}
// The name of the program a word starts: lower case, without its folder or `.exe`. Git Bash and PowerShell 7 are
// started by the variables the computer's SSH service gives every command.
function commandName(word: Word): string {
  const only = word.length === 1 ? word[0] : undefined;
  if (only && 'variable' in only) {
    const name = only.variable.replace(/^env:/i, '').toUpperCase();
    return name === 'CC_DESK_TUNNEL_BASH' ? 'bash' : name === 'CC_DESK_TUNNEL_PWSH' ? 'pwsh' : '';
  }
  const text = literal(word);
  if (text === undefined) return '';
  return text
    .toLowerCase()
    .replace(/^.*[\\/]/, '')
    .replace(/\.exe$/, '')
    .replace(/^microsoft\.powershell\.management\\?/, '');
}
// A word as Claude wrote it, near enough to recognise.
function shown(word: Word): string {
  return word
    .map((part) =>
      'text' in part
        ? part.text
        : 'variable' in part
          ? `$${part.variable}`
          : `$(${part.substitution.trim()})`,
    )
    .join('')
    .slice(0, 300);
}

// ---- sh ------------------------------------------------------------------------------------------------------------

// The simple commands of a POSIX shell script: their words, what they read from here-documents or strings, and
// whether a pipe feeds them. Separators, subshells, brace groups and redirections end or leave out words; what a
// substitution runs is kept as its text for `scan`.
// What a command reads: a here-document's text, expanded by the shell unless its delimiter is quoted, or a string.
type Input = { text: string; expand?: boolean; word?: Word };
type ShCommand = { words: Word[]; input: Input[]; piped: boolean; subshell: number };
const SH_BREAK = new Set([' ', '\t', '\r', '\n', ';', '&', '|', '(', ')', '<', '>']);
function lexSh(src: string): ShCommand[] {
  const commands: ShCommand[] = [];
  const heredocs: { delimiter: string; strip: boolean; expand: boolean; into: ShCommand }[] = [];
  let subshell = 0;
  let command: ShCommand = { words: [], input: [], piped: false, subshell };
  let i = 0;
  const finish = (piped = false) => {
    if (command.words.length || command.input.length) commands.push(command);
    command = { words: [], input: [], piped, subshell };
  };
  const blank = () => {
    while (src[i] === ' ' || src[i] === '\t') i++;
  };
  const expansion = (parts: Word) => {
    if (src[i] === '`') {
      let inner = '';
      let j = i + 1;
      while (j < src.length && src[j] !== '`') {
        if (src[j] === '\\' && j + 1 < src.length) {
          inner += src[j + 1];
          j += 2;
        } else inner += src[j++];
      }
      parts.push({ substitution: inner, shell: 'sh' });
      i = j + 1;
      return;
    }
    const next = src[i + 1];
    if (next === '(') {
      const end = closing(src, i + 1);
      if (src[i + 2] === '(') parts.push({ variable: '((arithmetic))' });
      else parts.push({ substitution: src.slice(i + 2, end), shell: 'sh' });
      i = end + 1;
      return;
    }
    if (next === '{') {
      const end = src.indexOf('}', i + 2);
      const body = src.slice(i + 2, end < 0 ? undefined : end);
      const name = /^[#!]?([A-Za-z_][A-Za-z0-9_]*|[0-9]+|[@*#?$!-])/.exec(body)?.[1] ?? body;
      const operator = body.slice(body.indexOf(name) + name.length);
      // `${X:?}` and `${X?}` stop the command when the variable is unset or empty.
      // So does a default that is not empty, `${X:-build}`.
      parts.push({ variable: name, guarded: /^:?(\?|[-=]\S)/.test(operator) });
      i = end < 0 ? src.length : end + 1;
      return;
    }
    const match = /^([A-Za-z_][A-Za-z0-9_]*|[0-9]|[@*#?$!-])/.exec(src.slice(i + 1, i + 80));
    if (match) {
      parts.push({ variable: match[1] });
      i += 1 + match[1].length;
    } else {
      parts.push({ text: '$', quoted: false });
      i++;
    }
  };
  const word = (): Word => {
    const parts: Word = [];
    const text = (value: string, quoted: boolean) => {
      const last = parts.at(-1);
      if (last && 'text' in last && last.quoted === quoted) last.text += value;
      else parts.push({ text: value, quoted });
    };
    while (i < src.length && !SH_BREAK.has(src[i])) {
      const c = src[i];
      if (c === '\\') {
        if (src[i + 1] !== '\n') text(src[i + 1] ?? '', true);
        i += 2;
      } else if (c === "'") {
        const end = src.indexOf("'", i + 1);
        text(src.slice(i + 1, end < 0 ? undefined : end), true);
        i = end < 0 ? src.length : end + 1;
      } else if (c === '$' && src[i + 1] === "'") {
        let value = '';
        i += 2;
        while (i < src.length && src[i] !== "'") {
          if (src[i] === '\\' && i + 1 < src.length) {
            value += src[i + 1];
            i += 2;
          } else value += src[i++];
        }
        text(value, true);
        i++;
      } else if (c === '"') {
        i++;
        while (i < src.length && src[i] !== '"') {
          if (src[i] === '\\' && i + 1 < src.length && '$`"\\\n'.includes(src[i + 1]!)) {
            if (src[i + 1] !== '\n') text(src[i + 1], true);
            i += 2;
          } else if (src[i] === '$' || src[i] === '`') {
            const before = parts.length;
            expansion(parts);
            // A variable in double quotes is one word whatever its value.
            for (const part of parts.slice(before)) if ('text' in part) part.quoted = true;
          } else text(src[i++], true);
        }
        i++;
      } else if (c === '$' || c === '`') expansion(parts);
      else {
        text(c, false);
        i++;
      }
    }
    return parts;
  };
  const redirect = () => {
    if (src.startsWith('<<<', i)) {
      i += 3;
      blank();
      const string = word();
      command.input.push({ text: plain(string), word: string });
      return;
    }
    if (src.startsWith('<<', i)) {
      const strip = src[i + 2] === '-';
      i += strip ? 3 : 2;
      blank();
      const parts = word();
      const delimiter = parts
        .map((part) => ('text' in part ? part.text : 'variable' in part ? `$${part.variable}` : ''))
        .join('');
      heredocs.push({
        delimiter,
        strip,
        expand: !parts.some((part) => 'text' in part && part.quoted),
        into: command,
      });
      return;
    }
    while (i < src.length && '<>&|'.includes(src[i])) i++;
    blank();
    word();
  };
  while (i < src.length) {
    const c = src[i];
    if (c === '\n') {
      finish();
      i++;
      for (const doc of heredocs.splice(0)) {
        const lines: string[] = [];
        while (i < src.length) {
          const end = src.indexOf('\n', i);
          const raw = src.slice(i, end < 0 ? undefined : end);
          i = end < 0 ? src.length : end + 1;
          const line = (doc.strip ? raw.replace(/^\t+/, '') : raw).replace(/\r$/, '');
          if (line === doc.delimiter) break;
          lines.push(line);
        }
        doc.into.input.push({ text: lines.join('\n'), expand: doc.expand });
      }
      continue;
    }
    // A line continuation between words is a blank.
    if (c === '\\' && (src[i + 1] === '\n' || (src[i + 1] === '\r' && src[i + 2] === '\n'))) {
      i += src[i + 1] === '\r' ? 3 : 2;
      continue;
    }
    if (c === ' ' || c === '\t' || c === '\r') {
      i++;
      continue;
    }
    if (c === '#') {
      while (i < src.length && src[i] !== '\n') i++;
      continue;
    }
    if (c === '&' && src[i + 1] === '>') {
      redirect();
      continue;
    }
    if (c === '|') {
      const or = src[i + 1] === '|';
      i += or || src[i + 1] === '&' ? 2 : 1;
      finish(!or);
      continue;
    }
    if (c === '&' || c === ';' || c === '(' || c === ')') {
      i += (c === '&' || c === ';') && src[i + 1] === c ? 2 : 1;
      finish();
      // A subshell's `cd` stays in it.
      if (c === '(') subshell++;
      if (c === ')' && subshell > 0) subshell--;
      command.subshell = subshell;
      continue;
    }
    if (c === '<' || c === '>') {
      redirect();
      continue;
    }
    const parts = word();
    const text = literal(parts);
    if (text === '{' || text === '}' || text === '!') {
      if (text !== '!') finish();
      continue;
    }
    // Words that open or close a compound command leave the command after them.
    if (
      text !== undefined &&
      ['then', 'do', 'else', 'elif', 'if', 'while', 'until', 'fi', 'done', 'esac'].includes(text) &&
      !command.words.length
    )
      continue;
    // A descriptor number right before a redirection is none of the command's words.
    if (text !== undefined && /^[0-9]+$/.test(text) && (src[i] === '<' || src[i] === '>')) continue;
    if (parts.length) command.words.push(parts);
  }
  finish();
  return commands;
}
// Where the parenthesis opened at `open` closes, past quoted text, comments and here-documents.
function closing(src: string, open: number): number {
  let depth = 0;
  const pending: { delimiter: string; strip: boolean }[] = [];
  for (let j = open; j < src.length; j++) {
    const c = src[j];
    if (c === '\\') j++;
    else if (c === "'") {
      j = src.indexOf("'", j + 1);
      if (j < 0) return src.length;
    } else if (c === '"') {
      j++;
      while (j < src.length && src[j] !== '"') j += src[j] === '\\' ? 2 : 1;
    } else if (c === '#' && /[\s(;&|]/.test(src[j - 1] ?? ' ')) {
      const end = src.indexOf('\n', j);
      if (end < 0) return src.length;
      j = end - 1;
    } else if (c === '<' && src[j + 1] === '<' && src[j + 2] !== '<') {
      const match = /^<<(-?)[ \t]*(['"]?)([^\s'"();&|<>]+)\2/.exec(src.slice(j));
      if (match) {
        pending.push({ delimiter: match[3], strip: match[1] === '-' });
        j += match[0].length - 1;
      }
    } else if (c === '\n' && pending.length) {
      // The here-documents begun on this line follow it.
      let k = j + 1;
      for (const { delimiter, strip } of pending.splice(0))
        while (k < src.length) {
          const end = src.indexOf('\n', k);
          const line = src.slice(k, end < 0 ? undefined : end).replace(/\r$/, '');
          k = end < 0 ? src.length : end + 1;
          if ((strip ? line.replace(/^\t+/, '') : line) === delimiter) break;
        }
      j = k - 1;
    } else if (c === '(') depth++;
    else if (c === ')' && --depth === 0) return j;
  }
  return src.length;
}

// ---- PowerShell ----------------------------------------------------------------------------------------------------

// The commands of a PowerShell script, each a list of words. Statements end at new lines, `;`, pipes, `&&`, `||`
// and the brackets of blocks and expressions, whose insides are read as commands too; a call operator `&` before a
// command is left out with them.
const PS_BREAK = new Set([' ', '\t', '\r', '\n', ';', '|', '&', '(', ')', '{', '}', ',']);
function lexPs(src: string): Word[][] {
  const statements: Word[][] = [];
  let words: Word[] = [];
  let i = 0;
  const finish = () => {
    if (words.length) statements.push(words);
    words = [];
  };
  const variable = (parts: Word) => {
    // `$(…)` runs a command; `${…}` and `$name` name a variable, `$env:NAME` one of the environment.
    if (src[i + 1] === '(') {
      const end = closing(src, i + 1);
      parts.push({ substitution: src.slice(i + 2, end), shell: 'ps' });
      i = end + 1;
      return;
    }
    if (src[i + 1] === '{') {
      const end = src.indexOf('}', i + 2);
      parts.push({ variable: src.slice(i + 2, end < 0 ? undefined : end) });
      i = end < 0 ? src.length : end + 1;
      return;
    }
    const match = /^([A-Za-z_][A-Za-z0-9_]*:)?[A-Za-z0-9_?]+|^[$^_?]/.exec(
      src.slice(i + 1, i + 120),
    );
    if (match) {
      parts.push({ variable: match[0] });
      i += 1 + match[0].length;
    } else {
      parts.push({ text: '$', quoted: false });
      i++;
    }
  };
  const word = (): Word => {
    const parts: Word = [];
    const text = (value: string, quoted: boolean) => {
      const last = parts.at(-1);
      if (last && 'text' in last && last.quoted === quoted) last.text += value;
      else parts.push({ text: value, quoted });
    };
    // Here-strings run from `@'` or `@"` at a line's end to `'@` or `"@` at the start of one.
    if (
      src[i] === '@' &&
      (src[i + 1] === "'" || src[i + 1] === '"') &&
      /^[ \t]*\r?\n/.test(src.slice(i + 2))
    ) {
      const quote = src[i + 1];
      const start = src.indexOf('\n', i) + 1;
      const end = src.indexOf(`\n${quote}@`, start);
      const body = src.slice(start, end < 0 ? undefined : end).replace(/\r$/, '');
      if (quote === "'") text(body, true);
      else text(body.replace(/\$/g, ''), true);
      i = end < 0 ? src.length : end + 3;
      return parts;
    }
    while (i < src.length && !PS_BREAK.has(src[i])) {
      const c = src[i];
      if (c === '`') {
        if (src[i + 1] !== '\n' && src[i + 1] !== '\r') text(src[i + 1] ?? '', false);
        i += src[i + 1] === '\r' ? 3 : 2;
      } else if (c === "'") {
        let value = '';
        i++;
        while (i < src.length) {
          if (src[i] === "'" && src[i + 1] === "'") {
            value += "'";
            i += 2;
          } else if (src[i] === "'") break;
          else value += src[i++];
        }
        text(value, true);
        i++;
      } else if (c === '"') {
        i++;
        while (i < src.length) {
          if (src[i] === '"' && src[i + 1] === '"') {
            text('"', true);
            i += 2;
          } else if (src[i] === '"') break;
          else if (src[i] === '`') {
            text(src[i + 1] ?? '', true);
            i += 2;
          } else if (src[i] === '$' && /[A-Za-z_({?$^]/.test(src[i + 1] ?? '')) variable(parts);
          else text(src[i++], true);
        }
        i++;
      } else if (c === '$' && /[A-Za-z_({?$^]/.test(src[i + 1] ?? '')) variable(parts);
      else if (c === '#' && !parts.length) break;
      else {
        text(c, false);
        i++;
      }
    }
    return parts;
  };
  while (i < src.length) {
    const c = src[i];
    if (c === ' ' || c === '\t' || c === '\r') {
      i++;
      continue;
    }
    if (c === '`' && (src[i + 1] === '\n' || src[i + 1] === '\r')) {
      i += src[i + 1] === '\r' ? 3 : 2;
      continue;
    }
    if (c === '<' && src[i + 1] === '#') {
      const end = src.indexOf('#>', i + 2);
      i = end < 0 ? src.length : end + 2;
      continue;
    }
    if (c === '#') {
      while (i < src.length && src[i] !== '\n') i++;
      continue;
    }
    if (c === ',') {
      words.push([{ text: ',', quoted: false }]);
      i++;
      continue;
    }
    if (PS_BREAK.has(c)) {
      i++;
      finish();
      continue;
    }
    // Redirections and what they name.
    if (
      /^(\d|\*)?>>?(&\d)?/.test(src.slice(i, i + 4)) &&
      (c === '>' || (/[\d*]/.test(c) && src[i + 1] === '>'))
    ) {
      i += /^(\d|\*)?>>?(&\d)?/.exec(src.slice(i, i + 4))![0].length;
      while (src[i] === ' ' || src[i] === '\t') i++;
      if (!/^&\d/.test(src.slice(i - 2, i))) word();
      continue;
    }
    if (c === '@' && (src[i + 1] === '(' || src[i + 1] === '{')) {
      i += 2;
      finish();
      continue;
    }
    const parts = word();
    if (parts.length) words.push(parts);
    else i++;
  }
  finish();
  return statements;
}

// ---- cmd -----------------------------------------------------------------------------------------------------------

// The commands of a cmd.exe command line or batch, each a list of words: `&`, `&&`, `||`, pipes, brackets and new
// lines end them; `^` escapes; `%NAME%` is a variable.
function lexCmd(src: string): Word[][] {
  const statements: Word[][] = [];
  let words: Word[] = [];
  let parts: Word = [];
  let quoted = false;
  let i = 0;
  const text = (value: string) => {
    const last = parts.at(-1);
    if (last && 'text' in last && last.quoted === quoted) last.text += value;
    else parts.push({ text: value, quoted });
  };
  const endWord = () => {
    if (parts.length) words.push(parts);
    parts = [];
  };
  const finish = () => {
    endWord();
    const first = literal(words[0] ?? []);
    if (first && /^@/.test(first)) words[0] = [{ text: first.slice(1), quoted: false }];
    const name = literal(words[0] ?? [])?.toLowerCase();
    if (words.length && name && name !== 'rem' && !name.startsWith('::')) statements.push(words);
    words = [];
  };
  while (i < src.length) {
    const c = src[i];
    if (c === '"') {
      quoted = !quoted;
      if (!quoted && !parts.length) parts.push({ text: '', quoted: true });
      i++;
    } else if (c === '%') {
      const end = src.indexOf('%', i + 1);
      const name = end > i + 1 ? src.slice(i + 1, end) : '';
      if (src[i + 1] === '%') {
        text('%');
        i += 2;
      } else if (/^[A-Za-z_][\w() ]*$/.test(name)) {
        parts.push({ variable: name });
        i = end + 1;
      } else if (/^[~0-9*]/.test(src[i + 1] ?? '')) {
        const match = /^%~?[a-z]*[0-9*]/i.exec(src.slice(i))!;
        parts.push({ variable: match?.[0] ?? '%' });
        i += match ? match[0].length : 1;
      } else {
        text('%');
        i++;
      }
    } else if (quoted) {
      if (c === '\n') {
        quoted = false;
        finish();
      } else text(c);
      i++;
    } else if (c === '^') {
      if (src[i + 1] !== '\n' && src[i + 1] !== '\r') text(src[i + 1] ?? '');
      i += src[i + 1] === '\r' ? 3 : 2;
    } else if (c === ' ' || c === '\t' || c === '\r') {
      endWord();
      i++;
    } else if (c === '\n' || c === '&' || c === '|' || c === '(' || c === ')') {
      finish();
      i += (c === '&' || c === '|') && src[i + 1] === c ? 2 : 1;
    } else if (c === '<' || c === '>') {
      endWord();
      while (i < src.length && ('<>&'.includes(src[i]!) || /\d/.test(src[i]!))) i++;
      while (src[i] === ' ') i++;
      while (i < src.length && !' \t\r\n&|()'.includes(src[i])) i++;
    } else {
      text(c);
      i++;
    }
  }
  finish();
  return statements;
}
