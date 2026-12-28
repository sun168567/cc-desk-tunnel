import { isPasteImageKey } from './clipboard.mjs';
import { failureText, t } from './i18n.mjs';

// The compose box: its key (Ctrl+], or the one chosen in `ccdt config`) opens a few rows at the bottom of the terminal where a message is written locally, without
// a round trip per key, and Enter sends it with `terminal.send`. Claude Code goes on above it in a scroll region, its
// terminal made as many rows shorter. The terminal itself keeps Claude Code's cursor meanwhile: saved (ESC 7) after
// each piece of its output, restored (ESC 8) before the next, so that its output is written as it comes and never
// read, but for whether a piece stops inside an escape sequence. Nothing but cursor saving and positioning, a scroll
// region, line erasing and reverse video is used, which every terminal ccdt runs in has, Windows' included.

const graphemes = new Intl.Segmenter();
const wide =
  /[\u{1100}-\u{115f}\u{2329}\u{232a}\u{2e80}-\u{a4cf}\u{ac00}-\u{d7a3}\u{f900}-\u{faff}\u{fe10}-\u{fe19}\u{fe30}-\u{fe6f}\u{ff01}-\u{ff60}\u{ffe0}-\u{ffe6}\u{20000}-\u{3fffd}\p{Emoji_Presentation}\u{fe0f}]/u;
// The cells a grapheme takes: two for CJK and emoji, else one.
export const cellWidth = (text) => (wide.test(text) ? 2 : 1);
const lead = '> ';
// Keeps line breaks and tabs, as typed or pasted; drops the controls the service would drop.
const clean = (text) => text.replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '');

// `text` cut to `cols` cells and filled with spaces to them.
export function fit(text, cols) {
  let used = 0;
  let kept = '';
  for (const { segment } of graphemes.segment(text)) {
    if (used + cellWidth(segment) > cols) break;
    used += cellWidth(segment);
    kept += segment;
  }
  return kept + ' '.repeat(cols - used);
}

// The box's keys in their plain encoding, and as the kitty keyboard protocol and xterm's modifyOtherKeys send them,
// which Claude Code may have switched on: by key code and modifiers, Ctrl+letter as its control character.
const KEYS = new Map([
  ['\x1d', 'toggle'],
  ['\x1b', 'escape'],
  ['\r', 'send'],
  ['\n', 'newline'],
  ['\x1b\r', 'newline'],
  ['\x1b\n', 'newline'],
  ['\t', 'tab'],
  ['\x7f', 'backspace'],
  ['\b', 'backspace'],
  ['\x01', 'home'],
  ['\x05', 'end'],
  ['\x15', 'killLeft'],
  ['\x0b', 'killRight'],
  ['\x17', 'killWord'],
  ...['[', 'O'].flatMap((x) => [
    [`\x1b${x}D`, 'left'],
    [`\x1b${x}C`, 'right'],
    [`\x1b${x}H`, 'home'],
    [`\x1b${x}F`, 'end'],
  ]),
  ['\x1b[1~', 'home'],
  ['\x1b[7~', 'home'],
  ['\x1b[4~', 'end'],
  ['\x1b[8~', 'end'],
  ['\x1b[3~', 'delete'],
]);
const extended =
  /^\x1b\[(?:(\d+)(?::[\d:]*)?(?:;(\d+)(?::([123]))?)?(?:;[\d:]*)?u|27;(\d+);(\d+)~)$/;
export function keyOf(token) {
  if (KEYS.has(token)) return KEYS.get(token);
  const found = extended.exec(token);
  // A key's release is no key.
  if (!found || found[3] === '3') return undefined;
  const code = Number(found[1] ?? found[5]);
  // Shift 1, Alt 2, Ctrl 4; the lock keys the kitty protocol adds are left out.
  const modifiers = (Number(found[2] ?? found[4] ?? 1) - 1) & 15;
  if (code === 13 && (modifiers === 1 || modifiers === 2)) return 'newline';
  if (modifiers === 4 && code >= 64 && code < 128) return KEYS.get(String.fromCharCode(code & 31));
  if (!modifiers) return KEYS.get(String.fromCharCode(code));
}
// F2 as terminals send it: SS3 Q, CSI Q or CSI 12 ~, with the modifiers field the kitty protocol adds (nothing held but
// a lock key, and not the key's release), and CSI [ B from the Linux console.
const f2 = /^\x1b(?:OQ|\[\[B|\[(?:1;(\d+)(?::([123]))?)?Q|\[12(?:;(\d+)(?::([123]))?)?~)$/;
// The keys that open and close the box, by the names `ccdt config` has for them, with how each reads on screen. Only a
// chunk of input that is the key and nothing else counts. The key chosen is kept from Claude Code, the others go to it:
// Ctrl+] is one of its own shortcuts (it opens the session's last artifact again), F2 is none.
export const OPENERS = {
  'ctrl+]': { label: 'Ctrl+]', is: (chunk) => keyOf(chunk) === 'toggle' },
  f2: {
    label: 'F2',
    is: (chunk) => {
      const found = f2.exec(chunk);
      return (
        Boolean(found) &&
        !((Number(found[1] ?? found[3] ?? 1) - 1) & 15) &&
        (found[2] ?? found[4]) !== '3'
      );
    },
  },
};

// What is typed in the box, and where the cursor is in it; kept between openings.
export class Draft {
  text = '';
  cursor = 0;

  set(text) {
    this.text = text;
    this.cursor = text.length;
  }

  replace(start, end, withText = '') {
    this.text = this.text.slice(0, start) + withText + this.text.slice(end);
    const next = start + withText.length;
    // Removing or inserting text can join two graphemes at the edit boundary.
    const cluster = graphemes.segment(this.text).containing(next);
    this.cursor = cluster && cluster.index < next ? cluster.index + cluster.segment.length : next;
  }

  insert(text) {
    this.replace(this.cursor, this.cursor, clean(text));
  }

  edit(key) {
    const at = this.cursor;
    const parts = graphemes.segment(this.text);
    const left = parts.containing(at - 1)?.index ?? 0;
    const right = at + (parts.containing(at)?.segment.length ?? 0);
    const home = at ? this.text.lastIndexOf('\n', at - 1) + 1 : 0;
    const eol = this.text.indexOf('\n', at);
    const end = eol === -1 ? this.text.length : eol;
    if (key === 'left') this.cursor = left;
    else if (key === 'right') this.cursor = right;
    else if (key === 'home') this.cursor = home;
    else if (key === 'end') this.cursor = end;
    else if (key === 'backspace') this.replace(left, at);
    else if (key === 'delete') this.replace(at, right);
    else if (key === 'killLeft') this.replace(home, at);
    else if (key === 'killRight') this.replace(at, end);
    else if (key === 'killWord')
      this.replace(home + this.text.slice(home, at).search(/\S*[^\S\n]*$/u), at);
  }

  // The draft as screen lines of `cols` cells, the `maxLines` of them around the cursor, and the cursor's row and
  // column in them (from 1) and where in its line's text it is (`at`).
  layout(cols, maxLines) {
    const lines = [''];
    // A cell is left spare for the cursor: writing the last column would wrap or scroll in some terminals.
    const capacity = cols - lead.length - 1;
    let x = 0;
    let point;
    for (const { segment, index } of graphemes.segment(this.text)) {
      let cells = segment === '\t' ? 4 - (x % 4) : cellWidth(segment);
      if (segment !== '\n' && x + cells > capacity) {
        lines.push('');
        x = 0;
        if (segment === '\t') cells = 4;
      }
      if (index === this.cursor) point = [x, lines.length - 1, lines.at(-1).length];
      if (segment === '\n') {
        lines.push('');
        x = 0;
      } else {
        lines[lines.length - 1] += segment === '\t' ? ' '.repeat(cells) : segment;
        x += cells;
      }
    }
    const [col, row, at] = point ?? [x, lines.length - 1, lines.at(-1).length];
    const start = Math.max(0, row - maxLines + 1);
    return {
      lines: lines
        .slice(start, start + maxLines)
        .map((line, i) => (start + i ? '  ' : lead) + line),
      col: lead.length + col + 1,
      row: row - start + 1,
      at: lead.length + at,
    };
  }
}

// Where a piece of output leaves the terminal's parser, from where the one before left it: 0 between sequences, 1
// after ESC (and any intermediates), 2 inside a CSI, 3 inside a string such as an OSC, 4 after an ESC in a string.
// Nothing of ccdt's may be written while it is not 0, lest it end up inside Claude Code's sequence.
export function stops(state, data) {
  for (let i = 0; i < data.length; i++) {
    const c = data.charCodeAt(i);
    if (state >= 3) state = c === 0x1b ? 4 : c === 0x07 || (state === 4 && c === 0x5c) ? 0 : 3;
    else if (c === 0x1b) state = 1;
    else if (c === 0x18 || c === 0x1a) state = 0;
    else if (state === 1)
      state = c === 0x5b ? 2 : [0x5d, 0x50, 0x58, 0x5e, 0x5f].includes(c) ? 3 : c < 0x30 ? 1 : 0;
    else if (state === 2 && c >= 0x40) state = 0;
  }
  return state;
}

// Input to pass on to Claude Code while the box is open: mouse and focus reports, as scrolling its full-screen
// view uses, and the terminal's replies to what it asked.
const passed = (token) =>
  /^\x1b(?:\[(?:<[\d;]+[Mm]|[IO]|[?>=]?[\d;]*[cRnty]|\?[\d;]*u|\?[\d;]+\$y)|[\]P_^X])/.test(token);
// Input split into escape sequences and strings, single controls and runs of text.
const TOKEN =
  /\x1b[\]P_^X][\s\S]*?(?:\x07|\x1b\\|$)|\x1b\[[\d;:?<>=]*[ -/]*[@-~]|\x1bO.|\x1b[\s\S]?|[\x00-\x1f\x7f]|[^\x00-\x1f\x7f\x1b]+/g;
const PASTE_START = '\x1b[200~';
const PASTE_END = '\x1b[201~';
const LINES = 3;
// The rows the box takes: a line of hints and the draft's lines. Claude Code keeps at least five.
export const HEIGHT = LINES + 1;

// The box over the bottom rows of `output`, opened and closed with `key` (see OPENERS). `send(text)` sends the draft, `pass(text)` passes input on to Claude Code,
// `resized()` tells it of the rows it has, with the box open or closed.
export class ComposeBox {
  open = false;
  // The box and its scroll region are on the screen, Claude Code's cursor saved.
  shown = false;
  sending = false;
  pasting = false;
  // Incremented on close and submit so an in-flight async paste never mutates a closed or submitting draft.
  generation = 0;
  // A paste under way, taken whole when it ends, its line breaks as they were.
  pasted;
  state = 0;
  status = '';

  constructor(draft, output, { send, pass, resized, key, pasteImage }) {
    const opener = OPENERS[key] ?? OPENERS['ctrl+]'];
    Object.assign(this, { draft, output, send, pass, resized, opener, pasteImage });
  }

  get rows() {
    return this.output.rows || 24;
  }

  show() {
    this.open = this.rows - HEIGHT >= 5;
    this.status = '';
    if (this.open) this.resized();
  }

  close() {
    this.open = false;
    this.pasted = undefined;
    this.generation++;
    this.resized();
  }

  // On a new size: drawn to it, or closed when the terminal has become too short.
  fit() {
    if (this.open && this.rows - HEIGHT < 5) this.open = false;
    if (this.open || this.shown) this.output.write(this.paint());
  }

  // As the terminal stops being shown here.
  stop() {
    this.open = false;
    this.state = 0;
    if (this.shown) this.output.write(this.paint());
  }

  // A piece of Claude Code's output while the box is shown, as it is to be written: with its cursor restored before it
  // and the box drawn again after it, which a scroll region of its own, a cleared screen or another screen buffer
  // would have undone. Not shown, its output does not come here.
  remote(data) {
    const text = (this.state ? '' : '\x1b8') + data;
    this.state = stops(this.state, data);
    return text + this.paint(true);
  }

  // What brings the screen in line with the box, once Claude Code's output is not inside a sequence: the box and the
  // region above it, or, closed, neither, with Claude Code's cursor back. Its cursor is saved first where it is the
  // one in place: after its output, or before the box is first drawn.
  paint(after = false) {
    if (this.state || (!this.open && !this.shown)) return '';
    let text = after || !this.shown ? '\x1b7' : '';
    const top = this.rows - HEIGHT + 1;
    if (!this.open) {
      this.shown = false;
      text += '\x1b[r';
      for (let row = top; row <= this.rows; row++) text += `\x1b[${row};1H\x1b[2K`;
      return `${text}\x1b8`;
    }
    this.shown = true;
    const cols = this.output.columns || 80;
    const { lines, row, col, at } = this.draft.layout(cols, LINES);
    // The cursor is drawn as well: the terminal's own stays as Claude Code has it, which is mostly hidden.
    const line = lines[row - 1];
    const under = graphemes.segment(line).containing(at)?.segment ?? ' ';
    lines[row - 1] = `${line.slice(0, at)}\x1b[7m${under}\x1b[27m${line.slice(at + under.length)}`;
    const keys = t('cli:compose.hint', { key: this.opener.label });
    const hint = this.status ? `${this.status} · ${keys}` : keys;
    text += `\x1b[1;${top - 1}r\x1b[${top};1H\x1b[2K\x1b[0;7m${fit(` ${hint}`, cols - 1)}\x1b[0m`;
    for (let i = 0; i < LINES; i++) text += `\x1b[${top + 1 + i};1H\x1b[2K${lines[i] ?? ''}`;
    return `${text}\x1b[${top + row};${col}H`;
  }

  // A chunk of input while the box is open.
  key(chunk) {
    if (!this.sending && this.pasted === undefined && this.opener.is(chunk)) return this.close();
    if (!this.sending && this.pasted === undefined && this.pasteImage && isPasteImageKey(chunk))
      return void this.paste();
    for (const [token] of chunk.matchAll(TOKEN)) {
      const key = keyOf(token);
      if (this.pasted !== undefined) {
        if (token !== PASTE_END) this.pasted += token;
        else {
          this.draft.insert(this.pasted);
          this.pasted = undefined;
        }
      } else if (token === PASTE_START) this.pasted = '';
      else if (passed(token)) this.pass(token);
      else if (this.sending) continue;
      // Esc empties the draft, and closes the box once it is empty.
      else if (key === 'escape') {
        if (!this.draft.text) return this.close();
        this.draft.set('');
      }
      // Enter alone sends. A return among other text is a line of a paste that came without bracketed paste.
      else if (key === 'send' && chunk === token) return void this.submit();
      else if (key === 'send' || key === 'newline') this.draft.insert('\n');
      else if (key === 'tab') this.draft.insert('\t');
      else if (key) this.draft.edit(key);
      else if (!/^[\x00-\x1f\x7f]/.test(token)) this.draft.insert(token);
    }
    this.status = '';
    this.output.write(this.paint());
  }

  // Sent, the draft is emptied for the next message; refused (Claude Code waiting on a choice, its own input not
  // empty), it stays, with why.
  async submit() {
    if (!this.draft.text.trim()) return;
    this.sending = true;
    this.generation++;
    this.status = t('cli:compose.sending');
    this.output.write(this.paint());
    try {
      await this.send(this.draft.text);
      this.draft.set('');
      this.status = '';
    } catch (error) {
      this.status = t('cli:compose.refused', { reason: failureText(error) });
    } finally {
      this.sending = false;
    }
    this.output.write(this.paint());
  }

  // Reads an image from this computer's clipboard and inserts its saved local path into the draft.
  async paste() {
    if (this.pasting) return;
    this.pasting = true;
    const gen = this.generation;
    try {
      const result = await this.pasteImage();
      if (!this.open || this.sending || this.generation !== gen || !result?.text) return;
      this.draft.insert(`${result.text} `);
      this.status = t('cli:compose.imagePasted');
    } catch (error) {
      if (!this.open || this.sending || this.generation !== gen) return;
      this.status = failureText(error);
    } finally {
      this.pasting = false;
    }
    this.output.write(this.paint());
  }
}
