import { localEditor } from './local-input.mjs';

// What a terminal program may have switched on in this terminal and not switched off when the connection ended:
// a hidden cursor, bracketed paste, focus and mouse reports, the keyboard protocols, the alternate screen.
export const RESTORE =
  '\x1b[?25h\x1b[?2004l\x1b[?1004l\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[<u\x1b[>4;0m\x1b[?1049l\x1b[0m';

const by = (message) => (message.by ? { by: message.by } : {});
const size = (output) => ({
  cols: Math.min(400, Math.max(20, output.columns || 80)),
  rows: Math.min(160, Math.max(5, output.rows || 24)),
});

// Shows the session's terminal in this one. Text typed at Claude Code's empty prompt is edited here and sent on
// Enter; outside the local draft keys are passed on. This lasts until it ends (`exited`, with the CLI's exit code),
// another window takes it (`taken`), this one fell behind on its output (`stalled`) or the connection is lost
// (`lost`). The service keeps the terminal through the last three, and opening it again draws its current screen.
// Another connection that took or ended it comes as `by`. `shown.terminalId` is the terminal being shown, for ending
// it when the window closes; while it is set, opening shows that terminal again or fails, and opens no other.
export async function relay(
  service,
  sessionId,
  shown = {},
  input = process.stdin,
  output = process.stdout,
  { localInput = true } = {},
) {
  let finish;
  const done = new Promise((resolve) => (finish = resolve));
  const listen = (message) => {
    if (message.sessionId !== sessionId) return;
    if (message.type === 'terminal.opened') shown.terminalId = message.terminalId;
    if (message.terminalId !== shown.terminalId) return;
    if (message.type === 'terminal.data') {
      // Put back the remote cursor and cells before it draws again, including relative moves and scrolls.
      editor?.unpaint();
      // Acknowledged once written: the service holds back output the terminal has not taken yet.
      output.write(message.data, () =>
        service.send({
          type: 'terminal.ack',
          sessionId,
          terminalId: message.terminalId,
          bytes: message.bytes,
        }),
      );
      editor?.data(message.data);
    } else if (message.type === 'terminal.closed')
      finish({ how: 'exited', code: message.exitCode, ...by(message) });
    else if (message.type === 'terminal.detached') finish({ how: message.reason, ...by(message) });
  };
  const forward = (text) => {
    if (!shown.terminalId) return;
    for (let offset = 0; offset < text.length; offset += 8192)
      service.send({
        type: 'terminal.input',
        sessionId,
        terminalId: shown.terminalId,
        data: text.slice(offset, offset + 8192),
      });
  };
  const editor =
    localInput && input.isTTY && output.isTTY
      ? localEditor(output, size(output), forward, (text) =>
          service.request({ type: 'terminal.send', sessionId, terminalId: shown.terminalId, text }),
        )
      : undefined;
  const type = (data) => {
    if (shown.terminalId) (editor?.read ?? forward)(String(data));
  };
  const resize = () => {
    const resized = size(output);
    if (shown.terminalId)
      service.send({
        type: 'terminal.resize',
        sessionId,
        terminalId: shown.terminalId,
        ...resized,
      });
    editor?.resize(resized);
  };
  const lost = () => finish({ how: 'lost' });
  service.on('message', listen);
  service.on('end', lost);
  output.on('resize', resize);
  input.setRawMode?.(true);
  input.setEncoding('utf8');
  input.on('data', type);
  input.resume();
  try {
    await service.request({
      type: 'terminal.open',
      sessionId,
      ...(shown.terminalId ? { terminalId: shown.terminalId } : {}),
      ...size(output),
    });
    return await done;
  } finally {
    service.off('message', listen);
    service.off('end', lost);
    output.off('resize', resize);
    input.off('data', type);
    input.setRawMode?.(false);
    input.pause();
    editor?.dispose();
    output.write(RESTORE);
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
