import { isPasteImageKey } from './clipboard.mjs';
import { ComposeBox, HEIGHT } from './compose.mjs';
import { titler } from './identity.mjs';

// What a terminal program may have switched on in this terminal and not switched off when the connection ended:
// a hidden cursor, bracketed paste, focus and mouse reports, the keyboard protocols, the alternate screen.
export const RESTORE =
  '\x1b[?25h\x1b[?2004l\x1b[?1004l\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[<u\x1b[>4;0m\x1b[?1049l\x1b[0m';

const by = (message) => (message.by ? { by: message.by } : {});
// `spare`: rows kept back from the terminal shown, for the compose box.
const size = (output, spare = 0) => ({
  cols: Math.min(400, Math.max(20, output.columns || 80)),
  rows: Math.min(160, Math.max(5, (output.rows || 24) - spare)),
});

// Shows the session's terminal in this one, every key passed on, until it ends (`exited`, with the CLI's exit code),
// another window takes it (`taken`), this one fell behind on its output (`stalled`) or the connection is lost
// (`lost`). The service keeps the terminal through the last three, and opening it again draws its current screen.
// Another connection that took or ended it comes as `by`. `shown.terminalId` is the terminal being shown, for ending
// it when the window closes; while it is set, opening shows that terminal again or fails, and opens no other.
// `name`: the service's, put in front of the title the CLI sets, to tell several services' terminals apart.
// `draft`: where the compose box (see compose.mjs) keeps what is typed in it; without one there is no box, and its
// key is passed on. `key`: the key that opens it. `open`: the terminal is shown with the box open from the start.
export async function relay(
  service,
  sessionId,
  shown = {},
  input = process.stdin,
  output = process.stdout,
  { name, draft, key, open, pasteImage } = {},
) {
  const title = name ? titler(name) : (text) => text;
  if (name && output.isTTY) output.write(`\x1b]0;${name}\x07`);
  let finish;
  let closed = false;
  let pasting = false;
  const done = new Promise((resolve) => (finish = resolve));
  const listen = (message) => {
    if (message.sessionId !== sessionId) return;
    if (message.type === 'terminal.opened') shown.terminalId = message.terminalId;
    if (message.terminalId !== shown.terminalId) return;
    if (message.type === 'terminal.data')
      // Acknowledged once written: the service holds back output the terminal has not taken yet.
      // While the compose box is shown, its own sequences go around the output (see compose.mjs).
      output.write(box?.shown ? box.remote(title(message.data)) : title(message.data), () =>
        service.send({
          type: 'terminal.ack',
          sessionId,
          terminalId: shown.terminalId,
          bytes: message.bytes,
        }),
      );
    else if (message.type === 'terminal.closed')
      finish({ how: 'exited', code: message.exitCode, ...by(message) });
    else if (message.type === 'terminal.detached') finish({ how: message.reason, ...by(message) });
  };
  const type = (data) => {
    if (!shown.terminalId) return;
    const text = String(data);
    if (box?.open) return box.key(text);
    if (box?.opener.is(text)) return box.show();
    if (pasteImage && isPasteImageKey(text)) return void pasteToTerminal(text);
    pass(text);
  };
  const pasteToTerminal = async (fallback) => {
    if (pasting) return;
    pasting = true;
    try {
      const result = await pasteImage();
      if (closed || !shown.terminalId || box?.open) return;
      if (result?.text) pass(`\x1b[200~${result.text} \x1b[201~`);
      else pass(fallback);
    } catch {
      if (!closed && shown.terminalId && !box?.open) pass(fallback);
    } finally {
      pasting = false;
    }
  };
  const pass = (text) => {
    for (let offset = 0; offset < text.length; offset += 8192)
      service.send({
        type: 'terminal.input',
        sessionId,
        terminalId: shown.terminalId,
        data: text.slice(offset, offset + 8192),
      });
  };
  const resize = () => {
    box?.fit();
    if (shown.terminalId)
      service.send({
        type: 'terminal.resize',
        sessionId,
        terminalId: shown.terminalId,
        ...size(output, box?.open ? HEIGHT : 0),
      });
  };
  const box =
    draft &&
    new ComposeBox(draft, output, {
      send: (text) =>
        service.request({ type: 'terminal.send', sessionId, terminalId: shown.terminalId, text }),
      pass,
      resized: resize,
      key,
      pasteImage,
    });
  const lost = () => finish({ how: 'lost' });
  service.on('message', listen);
  service.on('end', lost);
  output.on('resize', resize);
  input.setRawMode?.(true);
  input.setEncoding('utf8');
  input.on('data', type);
  input.resume();
  try {
    // Open from the start, Claude Code's terminal is made with the rows the box leaves it.
    if (open) box?.show();
    await service.request({
      type: 'terminal.open',
      sessionId,
      ...(shown.terminalId ? { terminalId: shown.terminalId } : {}),
      ...size(output, box?.open ? HEIGHT : 0),
    });
    return await done;
  } finally {
    closed = true;
    box?.stop();
    service.off('message', listen);
    service.off('end', lost);
    output.off('resize', resize);
    input.off('data', type);
    input.setRawMode?.(false);
    input.pause();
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
