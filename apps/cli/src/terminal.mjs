import { writeSync } from 'node:fs';
import { ComposeBar, composeSupported } from './compose-bar.mjs';
import { titler } from './identity.mjs';

// What a terminal program may have switched on in this terminal and not switched off when the connection ended:
// a hidden cursor, bracketed paste, focus and mouse reports, the keyboard protocols, the alternate screen.
export const RESTORE =
  '\x1b[?25h\x1b[?2004l\x1b[?1004l\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[<u\x1b[>4;0m\x1b[?1049l\x1b[0m';

const by = (message) => (message.by ? { by: message.by } : {});
const dimensions = (output) => ({ cols: output.columns || 80, rows: output.rows || 24 });
const protocolSize = ({ cols, rows }) => ({
  cols: Math.min(400, Math.max(20, cols)),
  rows: Math.min(160, Math.max(5, rows)),
});
const composeHistory = [];

// Shows the session's terminal in this one, forwarding keys except when they open or operate the compose bar.
// The relay ends when the CLI exits (`exited`, with its exit code), another window takes it (`taken`), this one falls
// behind (`stalled`) or the connection is lost (`lost`). In the last three cases, reopening draws the current screen.
// Another connection that took or ended it comes as `by`. `shown.terminalId` is the terminal being shown, for ending
// it when the window closes; while it is set, opening shows that terminal again or fails, and opens no other.
// `name`: the service's, put in front of the title the CLI sets, to tell several services' terminals apart.
export async function relay(
  service,
  sessionId,
  shown = {},
  input = process.stdin,
  output = process.stdout,
  { name, composeBar = true, signal } = {},
) {
  const title = name ? titler(name) : (text) => text;
  if (name && output.isTTY) output.write(`\x1b]0;${name}\x07`);
  let finish;
  const done = new Promise((resolve) => (finish = resolve));
  let attached = false;
  let restored = false;
  const where = () => ({ sessionId, terminalId: shown.terminalId });
  const size = () => protocolSize(dimensions(output));
  const resizeTo = (cols, rows) => {
    if (shown.terminalId)
      service.send({ type: 'terminal.resize', ...where(), ...protocolSize({ cols, rows }) });
  };
  const type = (data) => {
    if (!shown.terminalId) return;
    for (let offset = 0; offset < data.length;) {
      let end = Math.min(offset + 8192, data.length);
      const last = data.charCodeAt(end - 1);
      if (end < data.length && last >= 0xd800 && last <= 0xdbff) end--;
      service.send({ type: 'terminal.input', ...where(), data: data.slice(offset, end) });
      offset = end;
    }
  };
  const bar =
    composeBar &&
    composeSupported(input, output) &&
    new ComposeBar({
      ...dimensions(output),
      write: (bytes) => output.write(bytes),
      input: type,
      resize: resizeTo,
      submit: (text) => service.request({ type: 'terminal.send', ...where(), text }),
      waiting: () => service.sessions?.get(sessionId)?.activeRun?.activity === 'waiting',
      history: composeHistory,
      onUse: () => {
        if (output !== process.stdout) return;
        process.once('exit', emergencyRestore);
        process.once('uncaughtException', crashed);
        process.once('SIGINT', stoppedBySignal);
      },
    });
  const listen = (message) => {
    if (restored || message.sessionId !== sessionId) return;
    if (message.type === 'terminal.opened') {
      shown.terminalId = message.terminalId;
      attached = true;
    }
    if (message.terminalId !== shown.terminalId) return;
    if (message.type === 'terminal.data') {
      // The service's name goes in front of the CLI's title before the bar sees the output.
      const data = title(message.data);
      // ACK the original byte count once this write drains, not the extra local ANSI or rewritten controls.
      output.write(bar ? bar.output(data) : data, () =>
        service.send({
          type: 'terminal.ack',
          sessionId,
          terminalId: message.terminalId,
          bytes: message.bytes,
        }),
      );
    } else if (message.type === 'terminal.closed') {
      attached = false;
      finish({ how: 'exited', code: message.exitCode, ...by(message) });
    } else if (message.type === 'terminal.detached') {
      attached = false;
      finish({ how: message.reason, ...by(message) });
    }
  };
  const key = (data) => (bar && attached ? bar.type(String(data)) : type(String(data)));
  const resize = () => {
    if (restored) return;
    const { cols, rows } = dimensions(output);
    if (bar) bar.setSize(cols, rows);
    else resizeTo(cols, rows);
  };
  const lost = () => {
    attached = false;
    finish({ how: 'lost' });
  };
  const restore = (write) => {
    if (restored) return;
    restored = true;
    const extra = bar ? bar.stop() : '';
    try {
      // Protocol 34 can resize only while we own the terminal. On loss, terminal.open restores the full size.
      if (bar && (bar.open || bar.reserved) && attached && !service.ended) {
        const { cols, rows } = size();
        resizeTo(cols, rows);
      }
    } finally {
      input.off('data', key);
      try {
        input.setRawMode?.(false);
      } finally {
        input.pause();
        write(extra + RESTORE + (extra ? '\x1b[r' : ''));
      }
    }
  };
  const regularRestore = () => restore((bytes) => output.write(bytes));
  const interrupted = () => {
    finish({ how: 'closing' });
    regularRestore();
  };
  // process.exit can skip finally; Node cannot run this on SIGKILL.
  const emergencyRestore = () => {
    try {
      restore((bytes) => writeSync(output.fd, bytes));
    } catch {} // The terminal or connection may already be gone.
  };
  const fatalExit = (code) => {
    emergencyRestore();
    // Give the resize a chance to cross both WebSockets; the exit event by itself is too late.
    service.off('end', lost);
    const exit = () => process.exit(code);
    setTimeout(exit, 1200);
    void service.close().then(exit, exit);
  };
  const stoppedBySignal = () => fatalExit(130);
  const crashed = (error) => {
    fatalExit(1);
    try {
      writeSync(process.stderr.fd, `${error.stack ?? error}\n`);
    } catch {}
  };
  service.on('message', listen);
  service.on('end', lost);
  output.on('resize', resize);
  signal?.addEventListener('abort', interrupted, { once: true });
  try {
    if (signal?.aborted) return { how: 'closing' };
    input.setRawMode?.(true);
    input.setEncoding('utf8');
    input.on('data', key);
    input.resume();
    await service.request({
      type: 'terminal.open',
      sessionId,
      ...(shown.terminalId ? { terminalId: shown.terminalId } : {}),
      ...size(),
    });
    return await done;
  } finally {
    service.off('message', listen);
    service.off('end', lost);
    output.off('resize', resize);
    signal?.removeEventListener('abort', interrupted);
    if (bar?.used) {
      process.off('exit', emergencyRestore);
      process.off('uncaughtException', crashed);
      process.off('SIGINT', stoppedBySignal);
    }
    regularRestore();
  }
}

// While no terminal is shown, after the session was taken or ended from elsewhere: `line` says so, `keys` how to go
// on. Resolves with what the user chose, `open` the session again (Enter), `pick` another (s) or `quit` (q, Esc,
// Ctrl+C), or with `lost` when the connection is.
export function standby(service, line, keys, input = process.stdin, output = process.stderr) {
  output.write(`\r\n${line}\r\n${keys}\r\n`);
  return new Promise((resolve) => {
    let chosen;
    const finish = (how) => {
      if (chosen) return;
      chosen = how;
      service.off('end', lost);
      input.off('data', key);
      input.off('end', quit);
      input.setRawMode?.(false);
      input.pause();
      resolve(how);
    };
    const lost = () => finish('lost');
    const quit = () => finish('quit');
    // Ended after the key's own callback: on Windows, a console read stopped from inside it, once Claude Code's terminal
    // had been shown, left ccdt unable to end (seen in a ConPTY).
    const key = (chunk) => {
      const pressed = String(chunk);
      const how =
        pressed === '\r' || pressed === '\n'
          ? 'open'
          : pressed.toLowerCase() === 's'
            ? 'pick'
            : ['q', 'Q', '\x1b', '\x03'].includes(pressed)
              ? 'quit'
              : undefined;
      if (how) setImmediate(finish, how);
    };
    if (service.ended) return resolve('lost');
    service.on('end', lost);
    input.once('end', quit);
    input.setRawMode?.(true);
    input.setEncoding('utf8');
    input.on('data', key);
    input.resume();
  });
}
