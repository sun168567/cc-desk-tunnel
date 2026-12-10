import { MESSAGE_LIMIT } from '@cc-desk-tunnel/protocol';
import { Draft, inputKeys, layout, NEWLINES, plain } from './compose.mjs';
import { failureText, t } from './i18n.mjs';
import { hideCursor, move, normal, showCursor, TerminalScreen } from './terminal-screen.mjs';

const REMOTE_PREFIXES = new Set(['/']);
const CANCEL = ['\x1b', '\x03'];
const BACKSPACE = ['\x7f', '\b'];
const NOTICE_MS = 4000;

// Owns the draft for one showing of a terminal. The relay still writes every remote frame and sends
// its ACK; only local paint is replaced, and only while the screen says the text box is free.
export function localEditor(output, size, forward, submit) {
  let screen;
  try {
    screen = new TerminalScreen(size);
  } catch {
    return undefined;
  }
  let restore = '';
  let draft;
  let notice = '';
  let timer;
  let sending = false;
  let closed = false;
  let remoteCommand = false;
  let resizedDraft = false;
  let reading = false;
  const unread = [];
  const queued = [];

  const unpaint = () => {
    if (restore) output.write(restore);
    restore = '';
  };
  const clearNotice = () => {
    clearTimeout(timer);
    notice = '';
  };
  const failOpen = () => {
    unpaint();
    clearNotice();
    screen.dispose();
    screen = undefined;
    const partial = keys.dispose();
    if (partial) forward(partial);
    for (const chunk of unread.splice(0)) forward(chunk);
  };
  const prompt = () => {
    if (!screen || output.columns !== screen.terminal.cols || output.rows !== screen.terminal.rows)
      return undefined;
    try {
      return screen.prompt(resizedDraft && !!draft);
    } catch {
      failOpen();
      return undefined;
    }
  };
  const draw = () => {
    const where = draft && prompt();
    if (!where) return unpaint();
    const { row, col } = where;
    const { rows, cols } = screen.terminal;
    const { lines, cursor } = layout(draft.text, cols - col - 1, draft.at, col);
    const room = rows - row;
    const alert = notice ? layout(plain(notice), cols - col - 1).lines.slice(0, room - 1) : [];
    const height = room - alert.length;
    const top = Math.max(0, cursor.row - height + 1);
    const body = lines.slice(top, top + height);
    const visible = body.concat(alert);
    // Calculate the repair before painting: no overlay is written unless we can remove it.
    let repair;
    try {
      repair = screen.repaint(row, row + visible.length - 1, col);
    } catch {
      failOpen();
      return;
    }
    output.write(
      restore +
        hideCursor +
        normal +
        visible
          .map(
            (line, at) =>
              (at ? move(row + at) + ' '.repeat(col) : move(row, col)) + line + '\x1b[K',
          )
          .join('') +
        move(row + cursor.row - top, col + cursor.col) +
        showCursor,
    );
    restore = repair;
  };
  const refuse = (words) => {
    clearNotice();
    notice = words;
    timer = setTimeout(() => {
      clearNotice();
      draw();
    }, NOTICE_MS);
    timer.unref();
  };
  const send = async () => {
    const text = draft.text;
    if (!text.trim()) return;
    if (text.trim().length > MESSAGE_LIMIT) {
      refuse(t('cli:localInput.tooLong', { count: MESSAGE_LIMIT }));
      return;
    }
    sending = true;
    let failure;
    try {
      await submit(text);
      if (!closed) draft = undefined;
    } catch (error) {
      failure = failureText(error);
    }
    sending = false;
    if (closed) return;
    // The submitted text is immutable while the request is in flight. On success these keys edit a new
    // draft; on refusal they edit the original. An Enter in the queue still goes through terminal.send.
    for (const key of queued.splice(0)) edit(key);
    if (failure && draft && !sending) refuse(failure);
    draw();
  };
  const edit = (key) => {
    if (sending) {
      queued.push(key);
      return;
    }
    const { text, value } = key;
    if (CANCEL.includes(value) || (BACKSPACE.includes(value) && !draft?.text)) draft = undefined;
    else if (value === '\r' || value === '\x1bOM') {
      if (draft && screen) void send();
    } else if (draft || text || NEWLINES.includes(value)) {
      draft ??= new Draft();
      draft.edit(key);
    }
  };
  const key = ({ raw, value, text, report, local }) => {
    clearNotice();
    if (report) forward(raw);
    else if (sending || local) edit({ text, value });
    else if (!prompt() || remoteCommand) {
      forward(raw);
      if (CANCEL.includes(value) || BACKSPACE.includes(value)) remoteCommand = false;
    } else if (!draft?.text && text && REMOTE_PREFIXES.has(text[0])) {
      draft = undefined;
      remoteCommand = true;
      forward(raw);
    } else if (draft || text) edit({ text, value });
    else forward(raw);
    if (!reading) draw();
  };
  const keys = inputKeys(key, () => sending);

  const read = (chunk) => {
    if (screen?.pending && !sending) {
      unread.push(chunk);
      return;
    }
    clearNotice();
    if (sending || keys.partial || prompt()) {
      reading = true;
      keys.read(chunk);
      reading = false;
    } else forward(chunk);
    draw();
  };
  const settled = () => {
    if (!screen || screen.pending) return;
    if (remoteCommand && screen.safe && !prompt()) remoteCommand = false;
    const waiting = unread.splice(0);
    if (waiting.length) for (const chunk of waiting) read(chunk);
    else draw();
  };
  return {
    read,
    unpaint,
    data(text) {
      if (!screen) return;
      resizedDraft = false;
      try {
        screen.enqueue(text, settled);
      } catch {
        failOpen();
      }
    },
    resize(size) {
      if (!screen) return;
      // The real terminal already resized (and may have reflowed local text). If the overlay was up,
      // repair the resized viewport from the clean mirror, without clearing or replaying its scrollback.
      const painted = !!restore;
      restore = '';
      try {
        screen.resize(size, (resize) => {
          try {
            resize();
            // xterm reflow can move the cursor out of the box even though its contents are still empty.
            // Only trust the already-shown draft through this resize, until the PTY next writes.
            resizedDraft = painted;
            if (painted && screen.safe) output.write(screen.repaint(0, size.rows - 1));
          } catch {
            failOpen();
          }
          settled();
        });
      } catch {
        failOpen();
      }
    },
    dispose() {
      closed = true;
      unpaint();
      clearNotice();
      keys.dispose();
      screen?.dispose();
      screen = undefined;
    },
  };
}
