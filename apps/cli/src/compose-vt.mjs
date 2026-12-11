export const ESC = '\x1b';
export const CSI = ESC + '[';
export const SAVE = ESC + '7';
export const RESTORE_CURSOR = ESC + '8';
export const PASTE_START = CSI + '200~';
export const PASTE_END = CSI + '201~';
export const alternateModes = new Set(['47', '1047', '1049']);

const wide =
  /[\u1100-\u115f\u2329\u232a\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe10-\ufe19\ufe30-\ufe6f\uff01-\uff60\uffe0-\uffe6\u{20000}-\u{3fffd}\p{Emoji_Presentation}\ufe0f]/u;
export const cellWidth = (text) => (wide.test(text) ? 2 : 1);

const STRING = new Set([']', 'P', 'X', '^', '_']);
const CANCEL = new Set(['\x18', '\x1a']);

// Split 7-bit VT controls without splitting ordinary text into individual characters. On output, string bodies
// (OSC, DCS, etc.) can stream as-is: only CSI/ESC need to be complete to inspect or rewrite. 'boundary' says
// whether it is safe to insert local ANSI, including when the remote split a string across wire frames.
export class VtTokens {
  pending = '';
  string;
  paste = false;
  constructor({ keyboard = false } = {}) {
    this.keyboard = keyboard;
  }
  get boundary() {
    return !this.pending && !this.string;
  }
  *feed(data) {
    const text = this.pending + data;
    this.pending = '';
    let i = 0;
    while (i < text.length) {
      const start = i;
      let kind = 'text';
      if (this.paste) {
        const end = text.indexOf(PASTE_END, i);
        if (end === i) {
          this.paste = false;
          i += PASTE_END.length;
          kind = 'key';
        } else {
          i = end < 0 ? text.length : end;
          if (end < 0) {
            // Keep only a possible split end marker; pasted escape bytes aren't terminal replies or keys.
            const tail = text.lastIndexOf(ESC);
            if (tail >= start && PASTE_END.startsWith(text.slice(tail))) i = tail;
          }
          if (i === start) break;
          kind = 'paste';
        }
      } else if (this.string || (text[i] === ESC && STRING.has(text[i + 1]))) {
        const type = this.string ?? text[i + 1];
        if (!this.string) i += 2;
        kind = 'string';
        while (i < text.length) {
          const c = text[i++];
          if (CANCEL.has(c) || (type === ']' && c === '\x07')) break;
          if (c === ESC) {
            if (text[i] === '\\') {
              i++;
              break;
            }
            if (i === text.length) i--;
            else continue;
            break;
          }
        }
        const last = text[i - 1];
        if (
          CANCEL.has(last) ||
          (type === ']' && last === '\x07') ||
          text.slice(i - 2, i) === ESC + '\\'
        )
          this.string = undefined;
        else if (this.keyboard) {
          i = start;
          break;
        } else {
          this.string = type;
          if (i === start) break;
        }
      } else if (text[i++] === ESC) {
        const type = text[i++];
        kind = 'escape';
        if (this.keyboard && type && type < ' ' && type !== '\r' && type !== '\n') i--;
        else if (type === '[' || (this.keyboard && type === 'O')) {
          kind = 'key';
          while (
            i < text.length &&
            text.charCodeAt(i) < 0x40 &&
            text[i] !== ESC &&
            !CANCEL.has(text[i])
          )
            i++;
          if (i === text.length) {
            i = start;
            break;
          }
          if (text[i] !== ESC) i++;
          // The old (non-SGR) mouse report has three bytes after CSI M.
          if (this.keyboard && text.slice(start, i) === CSI + 'M') {
            if (text.length < i + 3) {
              i = start;
              break;
            }
            i += 3;
          }
        } else if (!type || (type >= ' ' && type <= '/')) {
          while (i < text.length && text[i] >= ' ' && text[i] <= '/') i++;
          if (!type || i === text.length) {
            i = start;
            break;
          }
          if (text[i] !== ESC) i++;
        }
      } else if (text[start] < ' ' || text[start] === '\x7f') kind = 'control';
      else while (i < text.length && text[i] >= ' ' && text[i] !== '\x7f') i++;
      const raw = text.slice(start, i);
      if (this.keyboard && raw === PASTE_START) this.paste = true;
      yield { raw, kind, start };
    }
    this.pending = text.slice(i);
  }
}

const clamp = (n, low, high) => Math.min(high, Math.max(low, n));

// Follow the remote cursor, not the one painted in the draft. Observe the actual relayed controls
// (including clipped addresses) so that "make room" uses the current local screen, not the PTY's size.
export class VtCursor {
  row; // Unknown until a positioning command or the initial screen snapshot.
  col; // Zero-based; cols means a wrap is pending.
  origin = false;
  wrap = true;
  newline = false;
  saved;
  normal;

  constructor(cols, rows) {
    this.resize(cols, rows);
  }

  resize(cols, rows) {
    this.cols = Math.max(1, cols);
    this.rows = Math.max(1, rows);
    this.region(1, this.rows);
    if (this.normal) {
      this.normal.first = 1;
      this.normal.last = this.rows;
    }
    this.set(this.row, this.col);
  }

  region(first, last) {
    this.first = first;
    this.last = last;
  }

  set(row, col) {
    this.row =
      row === undefined
        ? row
        : clamp(row, this.origin ? this.first : 1, this.origin ? this.last : this.rows);
    this.col = col === undefined ? col : clamp(col, 0, this.cols - 1);
  }

  home() {
    this.set(this.origin ? this.first : 1, 0);
  }

  down(n = 1) {
    if (this.row !== undefined)
      this.row = Math.min(this.row + n, this.row <= this.last ? this.last : this.rows);
  }

  up(n = 1) {
    if (this.row !== undefined)
      this.row = Math.max(this.row - n, this.row >= this.first ? this.first : 1);
  }

  text(raw) {
    if (this.col === undefined) return;
    if (/^[ -~]+$/.test(raw)) {
      const end = this.col + raw.length;
      const wraps = this.wrap ? Math.floor((end - 1) / this.cols) : 0;
      this.down(wraps);
      this.col = Math.min(this.cols, end - wraps * this.cols);
      return;
    }
    for (const ch of raw) {
      if (/[\p{Mark}\p{Cf}]/u.test(ch)) continue;
      const width = cellWidth(ch);
      if (this.wrap && this.col + width > this.cols) {
        this.down();
        this.col = 0;
      }
      this.col = Math.min(this.cols, this.col + width);
    }
  }

  save() {
    this.saved = [this.row, this.col];
  }

  restore() {
    this.set(...(this.saved ?? [undefined, undefined]));
  }

  modes({ flags, on }) {
    for (const flag of flags) {
      if (flag === '6') {
        this.origin = on;
        this.home();
      } else if (flag === '7') this.wrap = on;
      else if (flag === '1048') on ? this.save() : this.restore();
      else if (alternateModes.has(flag)) {
        if (on && !this.normal) {
          if (flag === '1049') this.save();
          this.normal = { first: this.first, last: this.last, saved: this.saved };
          this.region(1, this.rows);
          this.saved = undefined;
        } else if (!on && this.normal) {
          this.region(this.normal.first, Math.min(this.rows, this.normal.last));
          this.saved = this.normal.saved;
          this.normal = undefined;
          if (flag === '1049') this.restore();
        }
      }
    }
  }

  observe(raw, kind, change) {
    if (kind === 'text') return this.text(raw);
    if (kind === 'string') return;
    if (change) return this.modes(change);
    if (raw === SAVE || raw === CSI + 's') return this.save();
    if (raw === RESTORE_CURSOR || raw === CSI + 'u') return this.restore();
    if (raw === ESC + 'c') {
      this.origin = this.newline = false;
      this.wrap = true;
      this.saved = this.normal = undefined;
      this.region(1, this.rows);
      this.home();
    } else if (raw === '\r') this.col = 0;
    else if (raw === '\b' && this.col !== undefined) this.set(this.row, this.col - 1);
    else if (raw === '\t' && this.col !== undefined)
      this.set(this.row, this.col + (8 - (this.col % 8)));
    else if (
      raw === '\n' ||
      raw === '\v' ||
      raw === '\f' ||
      raw === ESC + 'D' ||
      raw === ESC + 'E'
    ) {
      this.down();
      this.set(this.row, raw === ESC + 'E' || this.newline ? 0 : this.col);
    } else if (raw === ESC + 'M') {
      this.up();
      this.set(this.row, this.col);
    } else if (kind === 'key') {
      const cmd = /^\x1b\[([\d;]*)([@-~])$/.exec(raw);
      if (!cmd) return;
      const [a, b] = cmd[1].split(';').map(Number);
      const n = a || 1;
      const offset = this.origin ? this.first - 1 : 0;
      const op = cmd[2];
      if (op === 'H' || op === 'f') this.set(n + offset, (b || 1) - 1);
      else if (op === 'd') this.set(n + offset, this.col);
      else if (op === 'G' || op === '`') this.set(this.row, n - 1);
      else if ('ABEFe'.includes(op)) {
        if (op === 'A' || op === 'F') this.up(n);
        else this.down(n);
        this.set(this.row, op === 'E' || op === 'F' ? 0 : this.col);
      } else if ('CDa'.includes(op) && this.col !== undefined) {
        this.set(this.row, Math.min(this.col, this.cols - 1) + (op === 'D' ? -n : n));
      } else if (op === 'r') {
        const last = !b || b > this.rows ? this.rows : b;
        if (n < last) {
          this.region(n, last);
          this.home();
        }
      } else if ((op === 'h' || op === 'l') && cmd[1].split(';').includes('20'))
        this.newline = op === 'h';
    }
  }
}
