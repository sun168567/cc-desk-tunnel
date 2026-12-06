// How Claude manages long-lived background services held by the client on one of the user's computers:
// `services`, placed on every session's PATH beside `devices` and `forward` (see `sessionSsh`), sends its request
// through a socket in `<dataDir>/devices/bg.sock` (reachable under Landlock confinement) to the server, which
// forwards control actions over the device's authenticated control connection or watches state transitions for
// `services wait`.
//
// Like `forward-command.ts`, this single file serves both as the server's socket listener (`listenBgRequests`)
// and as the standalone CLI invoked by Node with zero non-Node runtime imports so startup is instantaneous.
import { createHash } from 'node:crypto';
import { mkdirSync, rmSync, realpathSync } from 'node:fs';
import { createConnection, createServer } from 'node:net';
import type { Server, Socket } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import type { BgServiceSummary, DeviceShell } from '@cc-desk-tunnel/protocol';

const MAX_RUNNING = 16;
const MAX_COMMAND_LEN = 16 * 1024;
const MAX_CWD_LEN = 1024;
const MAX_TAIL_LINES = 1000;
const MAX_SOCKET_REQUEST = 128 * 1024;
const MAX_SOCKET_RESPONSE = 512 * 1024;
const LONE_SURROGATE_RE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const NAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,39}$/;
const SHELLS = new Set(['pwsh', 'bash', 'zsh']);

export function bgSocket(dataDir: string) {
  return process.platform === 'win32'
    ? `\\\\.\\pipe\\cc-desk-tunnel-bg-${createHash('sha256').update(dataDir).digest('hex').slice(0, 16)}`
    : join(dataDir, 'devices', 'bg.sock');
}

export type AskedBgBody =
  | { action: 'list'; on?: string }
  | {
      action: 'run';
      name: string;
      on?: string;
      shell?: DeviceShell;
      cwd?: string;
      command?: string;
      argv?: string[];
    }
  | { action: 'log'; name: string; on?: string; tail: number }
  | { action: 'stop' | 'restart' | 'rm'; name: string; on?: string }
  | { action: 'wait'; name: string; on?: string; timeout?: number };

export type AskedBg = AskedBgBody & { session: string };

export type BgDeviceRow = {
  host: string;
  deviceName: string;
  ready: boolean;
  services: BgServiceSummary[];
};

export type BgCommandOutcome =
  | { outcome: 'listed'; devices: BgDeviceRow[]; filtered: boolean; computer?: string }
  | {
      outcome: 'started' | 'restarted' | 'stopped' | 'already_ended' | 'waited';
      computer: string;
      service: BgServiceSummary;
    }
  | { outcome: 'removed'; computer: string; serviceName: string }
  | {
      outcome: 'logged';
      computer: string;
      serviceName: string;
      content: string;
      truncated: boolean;
    }
  | {
      outcome:
        | 'own'
        | 'unknown'
        | 'offline'
        | 'disabled'
        | 'already_running'
        | 'not_found'
        | 'still_running'
        | 'limit_reached'
        | 'invalid_shell'
        | 'invalid_cwd'
        | 'spawn_failed'
        | 'timeout'
        | 'device_timeout'
        | 'vanished'
        | 'invalid';
      computer?: string;
      host?: string;
      serviceName?: string;
      shell?: string;
      shells?: string[];
      cwd?: string;
      timeout?: number;
      detail?: string;
    };

// Quotes multi-word argv tokens for the target computer's shell when `services run ... -- cmd arg1 arg2` was split
// by the caller's shell; single-argument `services run ... -- 'cmd && cmd2'` bypasses this and runs verbatim.
export function quoteShellCommand(argv: string[], shell: DeviceShell): string {
  if (argv.length === 1) return argv[0];
  const safe = /^[A-Za-z0-9_./:@%+=,-]+$/;
  return argv
    .map((token) => {
      if (token.length > 0 && safe.test(token)) return token;
      return shell === 'pwsh'
        ? `'${token.replaceAll("'", "''")}'`
        : `'${token.replaceAll("'", "'\\''")}'`;
    })
    .join(' ');
}

export async function listenBgRequests(
  path: string,
  handle: (request: unknown, signal: AbortSignal) => Promise<BgCommandOutcome>,
) {
  if (process.platform !== 'win32') {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    rmSync(path, { force: true });
  }
  const server: Server = createServer((socket: Socket) => {
    const controller = new AbortController();
    let text = '';
    let handled = false;
    socket.setEncoding('utf8');
    socket.on('error', () => socket.destroy());
    socket.on('close', () => controller.abort());
    socket.on('data', (chunk: string) => {
      if (handled) return;
      text += chunk;
      if (text.length > MAX_SOCKET_REQUEST) {
        socket.destroy();
        return;
      }
      const end = text.indexOf('\n');
      if (end < 0) return;
      handled = true;
      let request: unknown;
      try {
        request = JSON.parse(text.slice(0, end));
      } catch {
        request = undefined;
      }
      handle(request, controller.signal).then(
        (outcome) => {
          if (!socket.destroyed) socket.end(`${JSON.stringify(outcome)}\n`);
        },
        () => socket.destroy(),
      );
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(path, () => {
      server.off('error', reject);
      resolve();
    });
  });
  server.on('error', () => {});
  return {
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        if (process.platform !== 'win32') rmSync(path, { force: true });
      }),
  };
}

export function bgCommand(path: string, session: string) {
  const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  return `#!/bin/sh\n# Starts, inspects, waits for, or stops background services on the user's computers; services --help tells how.\nexec ${[process.execPath, fileURLToPath(import.meta.url), path, session].map(quote).join(' ')} "$@"\n`;
}

export const HELP_TEXT = `Usage:
  services run <name> [--on <host>] [--shell <shell>] [--cwd <dir>] -- <command>
  services list [--on <host>]
  services log <name> [--on <host>] [--tail <lines>]
  services stop <name> [--on <host>]
  services restart <name> [--on <host>]
  services wait <name> [--on <host>] [--timeout <seconds>]
  services rm <name> [--on <host>]

Manages long-lived background services held by the client on a user's computer.
Services keep running after ssh exits, across transient disconnects, across session turns, and
across server restarts; they stop when the user disconnects or quits the client on that computer.

When to use services vs a background Bash task:
- Use services for anything on a user's computer that must outlive a single ssh command or turn:
  dev servers, watchers, or other CLI agents running for minutes or hours. Do not start those
  directly inside ssh expecting them to stay alive.
- Keep using a normal background Bash task for short parallel checks within the current turn.
- To get notified when a background service finishes without blocking your turn, run "services wait <name>"
  as a background Bash task: the server watches its state and wakes the task as soon as it ends,
  exiting with the service's own exit code (0-255, or 1 if out of range; 0 if stopped, 124 on
  timeout, 1 if offline or vanished).

Options:
  <name>              [a-z0-9][a-z0-9._-]{0,39}, unique per computer (up to ${MAX_RUNNING} running).
  --on <host>         Host name from "devices" (with or without -pwsh/-bash/-zsh); defaults to
                      this session's computer ("services list" without --on lists all online computers).
  --shell <shell>     Shell on that computer (pwsh, bash, zsh); defaults to its primary shell.
  --cwd <dir>         Working directory on that computer; defaults to this session's project
                      directory on its own computer, or the user's home directory elsewhere.
  --tail <lines>      Recent log lines to read (1-${MAX_TAIL_LINES}, default 100).
  --timeout <seconds> Max seconds "services wait" waits before exiting non-zero.
`;

export type ParsedBgCli =
  { kind: 'help' } | { kind: 'error'; message: string } | { kind: 'request'; request: AskedBgBody };

function validServiceName(name: string) {
  return NAME_PATTERN.test(name) && !name.includes('..');
}

export function parseBgArgs(args: string[]): ParsedBgCli {
  if (args.length === 0) return { kind: 'error', message: HELP_TEXT.trimEnd() };
  if (args[0] === '-h' || args[0] === '--help' || args[0] === 'help') return { kind: 'help' };

  const dashDash = args.indexOf('--');
  const head = dashDash >= 0 ? args.slice(0, dashDash) : args;
  const afterDash = dashDash >= 0 ? args.slice(dashDash + 1) : undefined;

  if (head.includes('-h') || head.includes('--help')) return { kind: 'help' };

  const sub = head[0];
  if (
    sub !== 'run' &&
    sub !== 'list' &&
    sub !== 'log' &&
    sub !== 'stop' &&
    sub !== 'restart' &&
    sub !== 'wait' &&
    sub !== 'rm'
  ) {
    return {
      kind: 'error',
      message: `Unknown subcommand "${sub ?? ''}". Run services --help for usage.`,
    };
  }

  let on: string | undefined;
  let shell: DeviceShell | undefined;
  let cwd: string | undefined;
  let tail: string | undefined;
  let timeout: string | undefined;
  const positionals: string[] = [];

  for (let i = 1; i < head.length; i++) {
    const token = head[i];
    const takeValue = (flag: string): string | undefined => {
      if (token === flag) return head[++i];
      if (token.startsWith(`${flag}=`)) return token.slice(flag.length + 1);
      return undefined;
    };
    if (token === '--on' || token.startsWith('--on=')) {
      const val = takeValue('--on');
      if (!val) return { kind: 'error', message: 'Missing host name after --on <host>.' };
      on = val;
    } else if (token === '--shell' || token.startsWith('--shell=')) {
      if (sub !== 'run')
        return { kind: 'error', message: `--shell is only supported with "services run".` };
      const val = takeValue('--shell');
      if (!val || !SHELLS.has(val))
        return {
          kind: 'error',
          message: `Invalid --shell "${val ?? ''}": expected pwsh, bash, or zsh.`,
        };
      shell = val as DeviceShell;
    } else if (token === '--cwd' || token.startsWith('--cwd=')) {
      if (sub !== 'run')
        return { kind: 'error', message: `--cwd is only supported with "services run".` };
      const val = takeValue('--cwd');
      if (
        !val ||
        /[\x00-\x1f\x7f]/.test(val) ||
        LONE_SURROGATE_RE.test(val) ||
        val.length > MAX_CWD_LEN
      )
        return {
          kind: 'error',
          message: !val
            ? 'Missing directory after --cwd <dir>.'
            : `Invalid --cwd: must be 1-${MAX_CWD_LEN} characters without control characters.`,
        };
      cwd = val;
    } else if (token === '--tail' || token.startsWith('--tail=')) {
      if (sub !== 'log')
        return { kind: 'error', message: `--tail is only supported with "services log".` };
      const val = takeValue('--tail');
      if (!val) return { kind: 'error', message: 'Missing line count after --tail <lines>.' };
      tail = val;
    } else if (token === '--timeout' || token.startsWith('--timeout=')) {
      if (sub !== 'wait')
        return { kind: 'error', message: `--timeout is only supported with "services wait".` };
      const val = takeValue('--timeout');
      if (!val) return { kind: 'error', message: 'Missing seconds after --timeout <seconds>.' };
      timeout = val;
    } else if (token.startsWith('-')) {
      return {
        kind: 'error',
        message:
          sub === 'run' && dashDash < 0
            ? `Unknown option "${token}". Put -- before the command line, e.g. services run <name> -- '<command>'.`
            : `Unknown option "${token}". Run services --help for usage.`,
      };
    } else {
      positionals.push(token);
    }
  }

  if (sub === 'list') {
    if (positionals.length > 0 || afterDash !== undefined)
      return {
        kind: 'error',
        message: 'Usage: services list [--on <host>]',
      };
    return { kind: 'request', request: { action: 'list', ...(on ? { on } : {}) } };
  }

  const name = positionals[0];
  if (!name)
    return {
      kind: 'error',
      message: `Missing service name for "services ${sub}". Run services --help for usage.`,
    };
  if (!validServiceName(name))
    return {
      kind: 'error',
      message: `Invalid service name "${name}": use 1-40 lowercase characters matching [a-z0-9][a-z0-9._-]{0,39} (must start with a letter or digit and cannot contain "..").`,
    };

  if (sub === 'run') {
    const cmdTokens = afterDash ?? positionals.slice(1);
    if (afterDash !== undefined && positionals.length > 1)
      return {
        kind: 'error',
        message: `Unexpected argument "${positionals[1]}" before --. Usage: services run <name> [--on <host>] [--shell <shell>] [--cwd <dir>] -- <command>`,
      };
    if (cmdTokens.length === 0 || (cmdTokens.length === 1 && !cmdTokens[0].trim()))
      return {
        kind: 'error',
        message:
          'Missing command line. Usage: services run <name> [--on <host>] [--shell <shell>] [--cwd <dir>] -- <command>',
      };
    const cmdLength =
      cmdTokens.length === 1 ? cmdTokens[0].trim().length : cmdTokens.join(' ').length;
    if (
      cmdTokens.some(
        (part) => /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(part) || LONE_SURROGATE_RE.test(part),
      ) ||
      cmdLength > MAX_COMMAND_LEN
    )
      return {
        kind: 'error',
        message: `Command line must be 1-${MAX_COMMAND_LEN} characters without control characters.`,
      };
    return {
      kind: 'request',
      request: {
        action: 'run',
        name,
        ...(on ? { on } : {}),
        ...(shell ? { shell } : {}),
        ...(cwd ? { cwd } : {}),
        ...(cmdTokens.length === 1 ? { command: cmdTokens[0].trim() } : { argv: cmdTokens }),
      },
    };
  }

  if (positionals.length > 1 || afterDash !== undefined)
    return {
      kind: 'error',
      message: `Unexpected extra arguments for "services ${sub}". Run services --help for usage.`,
    };

  if (sub === 'log') {
    let lines = 100;
    if (tail !== undefined) {
      if (!/^\d+$/.test(tail))
        return {
          kind: 'error',
          message: `Invalid --tail "${tail}": expected an integer between 1 and ${MAX_TAIL_LINES}.`,
        };
      lines = Number(tail);
      if (lines < 1 || lines > MAX_TAIL_LINES)
        return {
          kind: 'error',
          message: `Invalid --tail ${lines}: must be between 1 and ${MAX_TAIL_LINES}.`,
        };
    }
    return {
      kind: 'request',
      request: { action: 'log', name, tail: lines, ...(on ? { on } : {}) },
    };
  }

  if (sub === 'wait') {
    let seconds: number | undefined;
    if (timeout !== undefined) {
      if (!/^\d+$/.test(timeout))
        return {
          kind: 'error',
          message: `Invalid --timeout "${timeout}": expected a positive integer number of seconds.`,
        };
      seconds = Number(timeout);
      if (seconds < 1 || seconds > 86_400)
        return {
          kind: 'error',
          message: 'Invalid --timeout: must be between 1 and 86400 seconds.',
        };
    }
    return {
      kind: 'request',
      request: {
        action: 'wait',
        name,
        ...(on ? { on } : {}),
        ...(seconds !== undefined ? { timeout: seconds } : {}),
      },
    };
  }

  return { kind: 'request', request: { action: sub, name, ...(on ? { on } : {}) } };
}

function cleanCell(value: string) {
  return value.replace(/[\r\n\t]+/g, ' ');
}

export function formatBgList(devices: BgDeviceRow[], filtered: boolean, computer?: string): string {
  if (devices.length === 0)
    return filtered && computer
      ? `No background services on ${computer}.`
      : "None of the user's computers is online.";

  const rows: string[][] = [];
  for (const device of devices) {
    const label = `${device.host} "${cleanCell(device.deviceName)}"`;
    for (const svc of device.services) {
      rows.push([
        label,
        svc.name,
        svc.state,
        svc.pid === null ? '-' : String(svc.pid),
        svc.exitCode === null ? '-' : String(svc.exitCode),
        svc.shell,
        svc.startedAt,
        svc.endedAt ?? '-',
        svc.session ? `${svc.session.id} "${cleanCell(svc.session.title)}"` : '-',
        cleanCell(svc.cwd),
        `${cleanCell(svc.command)}${svc.commandTruncated ? '…' : ''}`,
      ]);
    }
  }
  if (rows.length === 0)
    return filtered && computer
      ? `No background services on ${computer}.`
      : 'No background services on any online computer.';

  const headers = [
    'COMPUTER',
    'NAME',
    'STATE',
    'PID',
    'EXIT',
    'SHELL',
    'STARTED',
    'ENDED',
    'SESSION',
    'CWD',
    'COMMAND',
  ];
  const widths = headers.map((header, idx) =>
    idx === headers.length - 1
      ? header.length
      : Math.max(header.length, ...rows.map((row) => row[idx].length)),
  );
  const formatRow = (cells: string[]) =>
    cells
      .map((cell, idx) => (idx === cells.length - 1 ? cell : cell.padEnd(widths[idx])))
      .join('  ')
      .trimEnd();
  return [formatRow(headers), ...rows.map(formatRow)].join('\n');
}

export function formatBgOutcome(
  outcome: BgCommandOutcome,
  asked?: AskedBgBody,
): { stdout?: string; stderr?: string; exitCode: number } {
  const onFlag = asked?.on ? ` --on ${asked.on}` : '';
  switch (outcome.outcome) {
    case 'listed':
      return {
        stdout: `${formatBgList(outcome.devices, outcome.filtered, outcome.computer)}\n`,
        exitCode: 0,
      };
    case 'started':
      return {
        stdout: `Started "${outcome.service.name}" on ${outcome.computer} (pid ${outcome.service.pid ?? '-'}, shell ${outcome.service.shell}, cwd ${outcome.service.cwd}).\n`,
        exitCode: 0,
      };
    case 'restarted':
      return {
        stdout: `Restarted "${outcome.service.name}" on ${outcome.computer} (pid ${outcome.service.pid ?? '-'}, shell ${outcome.service.shell}, cwd ${outcome.service.cwd}).\n`,
        exitCode: 0,
      };
    case 'stopped':
      return {
        stdout: `Stopped "${outcome.service.name}" on ${outcome.computer}.\n`,
        exitCode: 0,
      };
    case 'already_ended':
      return {
        stdout: `Background service "${outcome.service.name}" on ${outcome.computer} had already ended (${outcome.service.state}${outcome.service.exitCode !== null ? `, exit code ${outcome.service.exitCode}` : ''}).\n`,
        exitCode: 0,
      };
    case 'removed':
      return {
        stdout: `Removed "${outcome.serviceName}" and its logs on ${outcome.computer}.\n`,
        exitCode: 0,
      };
    case 'logged': {
      const content =
        outcome.content.length === 0 || outcome.content.endsWith('\n')
          ? outcome.content
          : `${outcome.content}\n`;
      return {
        stdout: content,
        ...(outcome.truncated
          ? {
              stderr: `[Log output truncated to fit transfer limit; pass a smaller --tail if needed.]\n`,
            }
          : {}),
        exitCode: 0,
      };
    }
    case 'waited': {
      const rawCode = outcome.service.exitCode;
      const waitedCode =
        outcome.service.state === 'stopped'
          ? 0
          : typeof rawCode === 'number' &&
              Number.isInteger(rawCode) &&
              rawCode >= 0 &&
              rawCode <= 255
            ? rawCode
            : 1;
      return {
        stdout:
          outcome.service.state === 'stopped'
            ? `Stopped (exit code ${rawCode ?? 'none'}): "${outcome.service.name}" on ${outcome.computer}.\n`
            : `Exited with code ${rawCode ?? 0}: "${outcome.service.name}" on ${outcome.computer}.\n`,
        exitCode: waitedCode,
      };
    }
    case 'own':
      return {
        stderr:
          'This session has no computer of its own: name one with --on <host>, a host name devices lists.\n',
        exitCode: 1,
      };
    case 'unknown':
      return {
        stderr: `No computer online is reached as ${outcome.host ?? asked?.on ?? 'that host'}. Run devices to see the computers online and their host names.\n`,
        exitCode: 1,
      };
    case 'offline':
      return {
        stderr: `${outcome.computer ?? outcome.host ?? 'That computer'} is not online or its execution channel is not ready yet. Run devices to check which computers are ready.\n`,
        exitCode: 1,
      };
    case 'disabled':
      return {
        stderr: `${outcome.computer ?? 'That computer'} has "Allow Claude to start background services" turned off in its client settings. Tell the user; do not try to work around it with ssh.\n`,
        exitCode: 1,
      };
    case 'already_running': {
      const svc = outcome.serviceName ?? (asked && 'name' in asked ? asked.name : '<name>');
      return {
        stderr: `Background service "${svc}" is already running on ${outcome.computer ?? 'that computer'}. Run services restart ${svc}${onFlag} to restart it, services log ${svc}${onFlag} to inspect its output, or choose another name.\n`,
        exitCode: 1,
      };
    }
    case 'not_found': {
      const svc = outcome.serviceName ?? (asked && 'name' in asked ? asked.name : '<name>');
      return {
        stderr: `No background service named "${svc}" on ${outcome.computer ?? 'that computer'}. Run services list${onFlag} to see existing services.\n`,
        exitCode: 1,
      };
    }
    case 'still_running': {
      const svc = outcome.serviceName ?? (asked && 'name' in asked ? asked.name : '<name>');
      return {
        stderr: `Background service "${svc}" is still running on ${outcome.computer ?? 'that computer'}. Stop it first with services stop ${svc}${onFlag}, then run services rm ${svc}${onFlag}.\n`,
        exitCode: 1,
      };
    }
    case 'limit_reached':
      return {
        stderr: `${outcome.computer ?? 'That computer'} already has ${MAX_RUNNING} background services running (the per-computer limit). Run services list${onFlag} and stop services that are no longer needed with services stop <name>${onFlag}.\n`,
        exitCode: 1,
      };
    case 'invalid_shell':
      return {
        stderr: `Shell "${outcome.shell ?? ''}" is not available on ${outcome.computer ?? 'that computer'}${outcome.shells?.length ? ` (available: ${outcome.shells.join(', ')})` : ''}. Omit --shell or choose an available shell.\n`,
        exitCode: 1,
      };
    case 'invalid_cwd':
      return {
        stderr: `Working directory "${outcome.cwd ?? ''}" does not exist or is not a directory on ${outcome.computer ?? 'that computer'}${outcome.detail ? ` (${outcome.detail})` : ''}.\n`,
        exitCode: 1,
      };
    case 'spawn_failed':
      return {
        stderr: `Could not start "${outcome.serviceName ?? ''}" on ${outcome.computer ?? 'that computer'}: ${outcome.detail ?? 'process failed to start'}.\n`,
        exitCode: 1,
      };
    case 'timeout': {
      const svc = outcome.serviceName ?? (asked && 'name' in asked ? asked.name : '<name>');
      return {
        stderr: `Timed out after ${outcome.timeout ?? 0}s waiting for "${svc}" on ${outcome.computer ?? 'that computer'}; it is still running. Run services log ${svc}${onFlag} to check its output, or services wait ${svc}${onFlag} again.\n`,
        exitCode: 124,
      };
    }
    case 'device_timeout':
      return {
        stderr: `${outcome.computer ?? 'That computer'} did not answer in time (its connection may have dropped). Run devices or services list${onFlag} to check.\n`,
        exitCode: 1,
      };
    case 'vanished':
      return {
        stderr: `Background service "${outcome.serviceName ?? ''}" on ${outcome.computer ?? 'that computer'} is no longer present (the client on that computer may have exited).\n`,
        exitCode: 1,
      };
    case 'invalid':
      return {
        stderr: `${outcome.detail ?? HELP_TEXT.trimEnd()}\n`,
        exitCode: 2,
      };
  }
}

function main([path, session, ...args]: string[]) {
  // Allow invoking `node bg-command.ts --help` directly without socket/session arguments too.
  if (path === '-h' || path === '--help' || path === 'help') {
    process.stdout.write(HELP_TEXT);
    return;
  }
  const parsed = parseBgArgs(args);
  if (parsed.kind === 'help') {
    process.stdout.write(HELP_TEXT);
    return;
  }
  if (parsed.kind === 'error' || !path || !session) {
    process.stderr.write(`${parsed.kind === 'error' ? parsed.message : HELP_TEXT.trimEnd()}\n`);
    process.exitCode = 2;
    return;
  }
  const request: AskedBg = { session, ...parsed.request } as AskedBg;
  const socket = createConnection(path);
  let text = '';
  let ended = false;
  socket.setEncoding('utf8');
  socket.on('connect', () => socket.write(`${JSON.stringify(request)}\n`));
  socket.on('data', (chunk: string) => {
    text += chunk;
    if (text.length > MAX_SOCKET_RESPONSE) {
      ended = true;
      socket.destroy();
      process.stderr.write('The service sent an oversized response.\n');
      process.exitCode = 1;
      return;
    }
    const end = text.indexOf('\n');
    if (end < 0) return;
    ended = true;
    socket.end();
    let value: BgCommandOutcome | undefined;
    try {
      value = JSON.parse(text.slice(0, end)) as BgCommandOutcome;
    } catch {
      value = undefined;
    }
    if (!value || typeof value.outcome !== 'string') {
      process.stderr.write('The service returned an unreadable background service reply.\n');
      process.exitCode = 1;
      return;
    }
    const rendered = formatBgOutcome(value, parsed.request);
    if (rendered.stderr) process.stderr.write(rendered.stderr);
    if (rendered.stdout) process.stdout.write(rendered.stdout);
    process.exitCode = rendered.exitCode;
  });
  socket.on('error', () => {
    if (ended) return;
    ended = true;
    process.stderr.write(
      'The service takes no background service requests now. Try again later.\n',
    );
    process.exitCode = 1;
  });
  socket.on('close', () => {
    if (ended) return;
    ended = true;
    process.stderr.write('The service ended the background service request without an answer.\n');
    process.exitCode = 1;
  });
}

// Run directly, by a path that may go through a symbolic link (as macOS's /var does): Node names this module
// by its real path.
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href)
  main(process.argv.slice(2));
