import { MESSAGE_LIMIT } from '@cc-desk-tunnel/protocol';
import { failureText, t } from './i18n.mjs';
import { clean, crop, Draft } from './compose-draft.mjs';
import {
  alternateModes,
  CSI,
  ESC,
  PASTE_END,
  PASTE_START,
  RESTORE_CURSOR,
  SAVE,
  VtCursor,
  VtTokens,
} from './compose-vt.mjs';

const at = (row, col = 1) => `${CSI}${row};${col}H`;
const clear = CSI + '2K';
const plain = CSI + '0m';
const show = CSI + '?25h';
const hide = CSI + '?25l';
const mode = (flag, on) => `${CSI}?${flag}${on ? 'h' : 'l'}`;
const toggle = '\x1d';
const keys = new Map([
  ['A', 'up'],
  ['B', 'down'],
  ['C', 'right'],
  ['D', 'left'],
  ['H', 'home'],
  ['F', 'end'],
  ['1~', 'home'],
  ['4~', 'end'],
  ['7~', 'home'],
  ['8~', 'end'],
  ['3~', 'delete'],
]);
const controls = new Map([
  [toggle, 'toggle'],
  [ESC, 'escape'],
  ['\r', 'send'],
  ['\n', 'newline'],
  [ESC + '\r', 'newline'],
  [ESC + '\n', 'newline'],
  ['\x07', 'handoff'],
  ['\x01', 'home'],
  ['\x05', 'end'],
  ['\x15', 'killLeft'],
  ['\x0b', 'killRight'],
  ['\x17', 'killWord'],
  ['\x7f', 'backspace'],
  ['\b', 'backspace'],
]);
function keyOf(raw) {
  if (controls.has(raw)) return controls.get(raw);
  if (raw.startsWith(CSI) || raw.startsWith(ESC + 'O')) {
    if (keys.has(raw.slice(2))) return keys.get(raw.slice(2));
    const extended =
      /^\x1b\[(?:(\d+)(?::[\d:]*)?(?:;(\d+)(?::([123]))?)?(?:;[\d:]*)?u|27;(\d+);(\d+)~)$/.exec(
        raw,
      );
    if (!extended || extended[3] === '3') return undefined;
    const code = Number(extended[1] ?? extended[5]);
    // Ignore the caps/num lock bits in the Kitty modifiers.
    const modifiers = (Number(extended[2] ?? extended[4] ?? 1) - 1) & 15;
    if (modifiers === 4 && code === 93) return 'toggle';
    if (code === 13 && modifiers === 2) return 'newline';
    if (modifiers === 4 && code >= 97 && code <= 122)
      return controls.get(String.fromCharCode(code - 96));
    if (!modifiers && [13, 27, 8, 127].includes(code))
      return controls.get(String.fromCharCode(code));
  }
}
const reply = (raw) =>
  /^\x1b\[(?:[?>=]?[\d;]*[cR]|>[\d;]*q|\?[\d;]+\$y|[IO])$/.test(raw) ||
  raw.startsWith(ESC + ']') ||
  raw.startsWith(ESC + 'P');

export const composeSupported = (input, output, platform = process.platform) =>
  platform !== 'win32' && input.isTTY && output.isTTY;

// A viewport overlay, not a second terminal. Outside the overlay the relay writes the original chunks
// verbatim, even when the observer has only part of a control. The physical cursor slot is ours only
// while pinned to the draft; unpin before any remote bytes, and don't take it while a remote save is live.
export class ComposeBar {
  draft = new Draft();
  remote = new VtTokens();
  keyboard = new VtTokens({ keyboard: true });
  open = false;
  reserved;
  pinned = false;
  visible = true;
  sync = false;
  saved = false;
  remotePaste = false;
  localPaste = false;
  marginDirty = false;
  outputPrefix = 0;
  inputPrefix = 0;
  status = '';
  pasting;
  sending = false;
  stopped = false;
  used = false;

  constructor({ cols, rows, write, input, resize, submit, waiting, history, onUse }) {
    Object.assign(this, { cols, rows, write, input, resize, submit, waiting, history, onUse });
    this.cursor = new VtCursor(cols, rows);
  }

  get origin() {
    return this.cursor.origin;
  }

  get fits() {
    return this.cols >= 20 && this.cols <= 400 && this.rows >= 7 && this.rows <= 160;
  }

  get layout() {
    if (!this.open) return undefined;
    const { text, cursor } = this.draft;
    const max = Math.min(3, this.rows - 6);
    const last = this.lastLayout;
    if (
      last?.text === text &&
      last.cursor === cursor &&
      last.cols === this.cols &&
      last.max === max
    )
      return last.layout;
    const layout = this.draft.layout(this.cols, max);
    this.lastLayout = { text, cursor, cols: this.cols, max, layout };
    return layout;
  }

  get top() {
    return this.reserved ? this.reserved.top : this.rows;
  }

  get locked() {
    return this.saved || this.sync;
  }

  unpin() {
    if (!this.pinned) return '';
    this.pinned = false;
    return (this.origin ? mode(6, true) : '') + RESTORE_CURSOR + (this.visible ? show : hide);
  }

  margins(top = this.top) {
    return top < this.rows ? `${CSI}1;${top}r` : CSI + 'r';
  }

  erase({ top, bottom }) {
    let bytes = plain;
    for (let row = top + 1; row <= Math.min(bottom, this.rows); row++) bytes += at(row) + clear;
    return bytes;
  }

  // Run a local operation that moves the cursor, then return to the remote one (including its rendition).
  withCursor(bytes) {
    return (
      SAVE +
      (this.origin ? mode(6, false) : '') +
      bytes +
      (this.origin ? mode(6, true) : '') +
      RESTORE_CURSOR
    );
  }

  reserve(top, erase = '') {
    const shift = Math.max(0, (this.cursor.row ?? top) - top);
    // Scroll with full-height margins so displaced rows go to normal scrollback. On growth, erase
    // the old bar first, so none of it moves into the remote screen. Restoring the saved cursor
    // can account for scrollback in some terminals, so set its final row explicitly.
    const room = shift ? this.margins(this.rows) + at(this.rows) + '\n'.repeat(shift) : '';
    const bytes = this.withCursor(erase + room + this.margins(top));
    this.cursor.region(1, top);
    this.cursor.set(shift ? top : this.cursor.row, this.cursor.col);
    return bytes + (shift ? `${CSI}${top}d` : '');
  }

  paint(layout) {
    let bytes = '';
    if (!this.pinned) {
      this.pinned = true;
      bytes = hide + SAVE + (this.origin ? mode(6, false) : '');
      this.cursor.set(this.cursor.row, this.cursor.col); // Local DECRC can clear a pending wrap.
    }
    const full = t('cli:compose.hint');
    const label =
      this.status || (crop(full, this.cols - 1) === full ? full : t('cli:compose.shortHint'));
    bytes +=
      plain +
      at(this.top + 1) +
      clear +
      CSI +
      (this.status ? '1;33m' : '1;36m') +
      crop(label, this.cols - 1) +
      plain;
    for (const [i, line] of layout.lines.entries()) bytes += at(this.top + 2 + i) + clear + line;
    return bytes + at(this.top + 1 + layout.row, layout.col) + show;
  }

  redraw(layout = this.layout) {
    if (!this.remote.boundary || this.locked) return '';
    if (!layout && !this.reserved) return '';
    const top = this.rows - (layout ? layout.lines.length + 1 : 0);
    const previous = this.reserved;
    let bytes = '';
    if (this.marginDirty || top !== previous?.top || this.rows !== previous?.bottom) {
      bytes += this.unpin() + this.reserve(top, previous ? this.erase(previous) : '');
      this.reserved = layout ? { top, bottom: this.rows } : undefined;
      this.marginDirty = false;
    }
    // Compose accepts multiline paste even when the remote didn't request paste framing.
    const forcePaste = !!layout && !this.remotePaste;
    if (forcePaste !== this.localPaste) {
      bytes += mode(2004, forcePaste);
      this.localPaste = forcePaste;
    }
    if (layout) bytes += this.paint(layout);
    return bytes;
  }

  remoteMode(raw) {
    const change = /^\x1b\[\?([\d;]+)([hl])$/.exec(raw);
    return change && { flags: change[1].split(';'), on: change[2] === 'h' };
  }

  observe(raw, change) {
    if (change) {
      const { flags, on } = change;
      if (flags.includes('25')) this.visible = on;
      if (flags.includes('2026')) this.sync = on;
      if (flags.includes('1048')) this.saved = on;
      if (flags.includes('2004')) {
        this.localPaste = false;
        this.remotePaste = on;
      }
    } else if (raw === SAVE || raw === CSI + 's') this.saved = true;
    else if (raw === RESTORE_CURSOR || raw === CSI + 'u') this.saved = false;
    else if (raw === ESC + 'c') {
      this.visible = true;
      this.sync = this.saved = this.remotePaste = this.localPaste = false;
    }
  }

  output(data) {
    const prefix = this.outputPrefix;
    const tokens = [...this.remote.feed(data)];
    if (!this.open && !this.reserved) {
      for (const { raw, kind } of tokens) {
        const change = kind === 'key' ? this.remoteMode(raw) : undefined;
        if (kind === 'key' || kind === 'escape') this.observe(raw, change);
        this.cursor.observe(raw, kind, change);
      }
      this.outputPrefix = this.remote.pending.length;
      return data;
    }
    const last = tokens.at(-1);
    this.outputPrefix = Math.max(0, prefix - (last ? last.start + last.raw.length : 0));
    let bytes = tokens.length ? this.unpin() : '';
    for (const { raw, start, kind } of tokens) {
      const sent = Math.max(0, prefix - start);
      if (kind !== 'key' && kind !== 'escape') {
        this.cursor.observe(raw, kind);
        bytes += raw.slice(sent);
        continue;
      }
      const change = this.remoteMode(raw);
      const switching = change?.flags.some((flag) => alternateModes.has(flag));
      // Don't leave a painted bar in the buffer we're about to leave. If the peer owns the slot now,
      // defer local cursor work just as for a repaint.
      if (switching && this.reserved && !sent && !this.locked)
        bytes += this.withCursor(this.erase(this.reserved));
      this.observe(raw, change);
      let next = raw;
      if (this.reserved) {
        if (/^\x1b\[[\d;]*r$/.test(raw)) {
          if (!sent) next = this.margins();
          else this.marginDirty = true;
        } else if (!sent) {
          // In-flight frames can still address the old last row. Clip absolute vertical addresses
          // as a short terminal would. DECSTBM alone only constrains scrolling.
          next = raw.replace(/^\x1b\[(\d+)([\d;]*[Hfd])$/, (all, row, rest) =>
            Number(row) > this.top ? CSI + this.top + rest : all,
          );
        }
      }
      this.cursor.observe(next, kind, change);
      bytes += next.slice(sent);
      if (this.reserved) {
        if (raw === ESC + 'c') {
          bytes += this.margins();
          this.cursor.region(1, this.top);
        }
        if (switching) {
          if (this.locked) this.marginDirty = true;
          else bytes += this.reserve(this.top);
        }
      }
    }
    return bytes + this.redraw();
  }

  setSize(cols, rows) {
    this.cols = cols;
    this.rows = rows;
    this.cursor.resize(cols, rows);
    if (!this.fits) this.open = false;
    this.update(true);
  }

  update(resize = false) {
    const layout = this.layout;
    const bytes = this.redraw(layout);
    if (bytes) this.write(bytes);
    if (resize) this.resize(this.cols, this.rows - (layout ? layout.lines.length + 1 : 0));
  }

  setOpen(open) {
    if (!this.fits || this.open === open) return;
    this.open = open;
    if (open && !this.used) {
      this.used = true;
      this.onUse();
    }
    this.update(true);
  }

  notice(text) {
    this.status = clean(text).replace(/[\n\t]/g, ' ');
    clearTimeout(this.statusTimer);
    if (text)
      this.statusTimer = setTimeout(() => {
        this.status = '';
        this.update();
      }, 4500).unref();
  }

  async sendDraft() {
    const text = this.draft.text;
    if (!text.trim() || this.sending) return;
    if (text.trim().length > MESSAGE_LIMIT) {
      this.notice(t('cli:compose.sendLimit', { limit: MESSAGE_LIMIT }));
      this.update();
      return;
    }
    this.sending = true;
    this.notice('');
    this.status = t('cli:compose.sending');
    this.update();
    let height = this.layout?.lines.length;
    try {
      await this.submit(text);
      this.history.push(text);
      if (this.stopped) return;
      height = this.layout?.lines.length;
      this.draft.set('');
      this.historyAt = undefined;
      this.notice('');
    } catch (error) {
      if (this.stopped) return;
      this.notice(t('cli:compose.sendFailed', { reason: failureText(error) }));
    } finally {
      this.sending = false;
    }
    if (!this.stopped) this.update(this.layout?.lines.length !== height);
  }

  moveHistory(delta) {
    if (this.historyAt === undefined) {
      if (delta > 0 || !this.history.length) return;
      this.beforeHistory = [this.draft.text, this.draft.cursor];
      this.historyAt = this.history.length;
    }
    this.historyAt = Math.max(0, this.historyAt + delta);
    if (this.historyAt === this.history.length) {
      [this.draft.text, this.draft.cursor] = this.beforeHistory;
      this.historyAt = undefined;
    } else this.draft.set(this.history[this.historyAt]);
  }

  localKey(key, raw, kind) {
    if (key === 'toggle') {
      this.setOpen(!this.open);
      return;
    }
    if (this.sending) return;
    const oldHeight = this.layout?.lines.length;
    if (key === 'escape') {
      if (!this.draft.text) return this.setOpen(false);
      this.draft.set('');
      this.historyAt = undefined;
      this.notice('');
    } else if (key === 'send') {
      void this.sendDraft();
      return;
    } else if (key === 'handoff') {
      if (!this.draft.text) return this.setOpen(false);
      if (!this.remotePaste) this.notice(t('cli:compose.pasteOff'));
      else if (this.waiting()) this.notice(t('cli:compose.waiting'));
      else {
        this.input(PASTE_START + this.draft.text + PASTE_END);
        this.draft.set('');
        this.historyAt = undefined;
        this.notice('');
        return this.setOpen(false);
      }
    } else if (key === 'up' || key === 'down') this.moveHistory(key === 'up' ? -1 : 1);
    else if (key === 'newline') this.draft.insert('\n');
    else if (kind === 'text' || raw === '\t') this.draft.insert(raw);
    else if (!this.draft.edit(key)) return;
    this.update(this.layout?.lines.length !== oldHeight);
  }

  type(data) {
    clearTimeout(this.escapeTimer);
    const prefix = this.inputPrefix;
    const size = this.keyboard.pending.length + data.length;
    let out = '';
    const flush = () => {
      if (out) this.input(out);
      out = '';
    };
    for (const { raw, kind, start } of this.keyboard.feed(data)) {
      const sent = Math.max(0, prefix - start);
      const remaining = raw.slice(sent);
      if (raw === PASTE_START) this.pasting = this.open ? '' : undefined;
      if (this.pasting !== undefined) {
        if (raw === PASTE_END) {
          const oldHeight = this.layout?.lines.length;
          if (!this.sending) this.draft.insert(this.pasting);
          this.pasting = undefined;
          this.update(this.layout?.lines.length !== oldHeight);
        } else if (kind === 'paste') this.pasting += raw;
      } else if (kind === 'paste' || raw === PASTE_START || raw === PASTE_END || reply(raw)) {
        out += remaining;
      } else {
        const key = keyOf(raw);
        if (!sent && ((key === 'toggle' && this.fits) || this.open)) {
          flush();
          this.localKey(key, raw, kind);
        } else out += remaining;
      }
    }
    const forwarded = Math.max(0, prefix - (size - this.keyboard.pending.length));
    this.inputPrefix = this.open ? forwarded : this.keyboard.pending.length;
    if (!this.open) out += this.keyboard.pending.slice(forwarded);
    flush();
    if (this.open && this.pasting === undefined && this.keyboard.pending === ESC)
      this.escapeTimer = setTimeout(() => {
        this.keyboard.pending = '';
        this.localKey('escape', ESC, 'escape');
      }, 35).unref();
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.escapeTimer);
    clearTimeout(this.statusTimer);
    if (!this.used) return '';
    // Nothing more will be relayed. Cancel a partially written control before the cleanup ANSI.
    return (
      (this.remote.boundary ? '' : '\x18') +
      this.unpin() +
      mode(2026, false) +
      mode(6, false) +
      (this.reserved ? this.erase(this.reserved) : '')
    );
  }
}
