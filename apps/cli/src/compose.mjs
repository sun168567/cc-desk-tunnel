export const PASTE_START = '\x1b[200~';
export const PASTE_END = '\x1b[201~';
export const NEWLINES = ['\n', '\x1b\r', '\x1b\n'];

const graphemes = new Intl.Segmenter();
const wide =
  /\p{RGI_Emoji}|^[\u1100-\u115f\u2329\u232a\u2e80-\u303e\u3040-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe10-\ufe19\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6\u{16fe0}-\u{18dff}\u{1b000}-\u{1b2ff}\u{20000}-\u{3fffd}]/v;
const columnsOf = (text) =>
  /^[\p{Mark}\p{Default_Ignorable_Code_Point}]+$/u.test(text) ? 0 : wide.test(text) ? 2 : 1;
export const plain = (text) =>
  text.replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '');

// Leave the physical last column empty so a local write never wraps or scrolls the terminal itself.
// Keep tabs in the draft even though they are drawn as spaces.
export function layout(text, width, at, indent = 0) {
  const lines = [''];
  let row = 0;
  let col = 0;
  let cursor;
  const wrap = () => {
    lines.push('');
    row++;
    col = 0;
  };
  for (const { segment, index } of graphemes.segment(text)) {
    if (segment === '\n') {
      if (index === at) cursor = { row, col };
      wrap();
      continue;
    }
    const cellsOf = () =>
      segment === '\t' ? Math.min(8 - ((col + indent) % 8), width) : columnsOf(segment);
    if (col && col + cellsOf() > width) wrap();
    if (index === at) cursor = { row, col };
    const cells = cellsOf();
    lines[row] += segment === '\t' ? ' '.repeat(cells) : segment;
    col += cells;
  }
  return { lines, cursor: cursor ?? { row, col } };
}

const escapeKey = /^\x1b(?:\[|O)[0-?]*[ -/]*[@-~]/;
const partialKey = /^\x1b(?:\[|O)[0-?]*[ -/]*$/;
const controlString = /^\x1b[\]P][^\x07\x1b]*(?:\x07|\x1b\\)/;
const printable = /^[^\x00-\x1f\x7f-\x9f]+/;
const encodedKey = /^\x1b\[(\d+)(?::[\d:]*)?(?:;(\d*)(?::(\d+))?(?:;([\d:]+))?)?u$/;
const otherKey = /^\x1b\[27;(\d+);(\d+)~$/;
const kittyNavigation = new Map([
  [57349, '\x1b[3~'],
  [57350, '\x1b[D'],
  [57351, '\x1b[C'],
  [57352, '\x1b[A'],
  [57353, '\x1b[B'],
  [57356, '\x1b[H'],
  [57357, '\x1b[F'],
]);

function decoded(raw) {
  const kitty = encodedKey.exec(raw);
  const other = otherKey.exec(raw);
  if (!kitty && !other) return raw;
  const code = Number(kitty?.[1] ?? other[2]);
  const mods = Number((kitty?.[2] ?? other?.[1]) || 1) - 1;
  if (kitty?.[3] === '3') return undefined; // key release
  // Kitty uses private-use codes for non-text keys. Decode the ordinary editing keys, not those as text.
  if (code >= 57344 && code <= 63743) return mods <= 1 ? kittyNavigation.get(code) : undefined;
  if (code > 0x10ffff) return undefined;
  if (code === 13 && mods === 2) return '\x1b\r';
  if (mods === 4 && code >= 97 && code <= 122) return String.fromCharCode(code - 96);
  if (mods > 1) return undefined;
  if (code === 127) return '\x7f';
  if (code < 32) return String.fromCodePoint(code);
  if (kitty?.[4]) {
    const points = kitty[4].split(':').map(Number);
    if (points.every((point) => point <= 0x10ffff)) return String.fromCodePoint(...points);
  }
  return String.fromCodePoint(mods === 1 && code >= 97 && code <= 122 ? code - 32 : code);
}

// Raw reads can contain several keys, or only part of an escape sequence or bracketed paste. Each token keeps
// its raw bytes for pass-through. Give a lone Esc a short interval to distinguish it from an escape prefix.
export function inputKeys(key, sending) {
  let pending = '';
  let pasting;
  let timer;
  let queued;
  const emit = (token) => {
    const local = queued;
    queued = undefined;
    key({ ...token, local });
  };
  return {
    get partial() {
      return !!pending || pasting !== undefined;
    },
    read(chunk) {
      clearTimeout(timer);
      pending += chunk;
      while (pending) {
        queued ??= sending();
        if (pasting !== undefined) {
          const end = pending.indexOf(PASTE_END);
          if (end === -1) {
            const keep = Math.min(pending.length, PASTE_END.length - 1);
            pasting.push(pending.slice(0, pending.length - keep));
            pending = pending.slice(pending.length - keep);
            return;
          }
          const text = pasting.join('') + pending.slice(0, end);
          pasting = undefined;
          pending = pending.slice(end + PASTE_END.length);
          emit({ raw: PASTE_START + text + PASTE_END, text: plain(text) });
          continue;
        }
        const sequence = escapeKey.exec(pending)?.[0];
        // X10 mouse reports carry three bytes after CSI M. Other mouse reports end with their CSI.
        if (
          pending === '\x1b' ||
          partialKey.test(pending) ||
          (sequence === '\x1b[M' && pending.length < 6) ||
          (/^\x1b[\]P]/.test(pending) && !controlString.test(pending))
        ) {
          timer = setTimeout(() => {
            const raw = pending;
            pending = '';
            emit({ raw, value: raw === '\x1b' ? raw : undefined });
          }, 30);
          return;
        }
        const raw =
          (sequence === '\x1b[M' ? pending.slice(0, 6) : sequence) ??
          controlString.exec(pending)?.[0] ??
          (pending.startsWith('\x1b')
            ? pending.slice(0, 2)
            : (printable.exec(pending)?.[0] ?? pending[0]));
        pending = pending.slice(raw.length);
        if (raw === PASTE_START) pasting = [];
        else {
          const value = decoded(raw);
          const text = value && printable.exec(value)?.[0] === value ? value : undefined;
          emit({ raw, text, value, report: /^(?:\x1b[\]P]|\x1b\[(?:[IO]$|M|<))/.test(raw) });
        }
      }
    },
    dispose() {
      clearTimeout(timer);
      const raw = (pasting === undefined ? '' : PASTE_START + pasting.join('')) + pending;
      pasting = undefined;
      pending = '';
      queued = undefined;
      return raw;
    },
  };
}

export class Draft {
  text = '';
  at = 0;
  preferredColumn;

  replace(start, end, value = '') {
    this.text = this.text.slice(0, start) + value + this.text.slice(end);
    this.at = start + value.length;
    // A combining mark or joining emoji can merge graphemes across the edit.
    const cluster = graphemes.segment(this.text).containing(this.at);
    if (cluster && cluster.index < this.at) this.at = cluster.index + cluster.segment.length;
  }

  edit({ text, value }) {
    const at = this.at;
    const start = at ? this.text.lastIndexOf('\n', at - 1) + 1 : 0;
    const next = this.text.indexOf('\n', at);
    const end = next === -1 ? this.text.length : next;
    const before = () => graphemes.segment(this.text).containing(at - 1)?.index ?? at;
    const after = () => at + (graphemes.segment(this.text).containing(at)?.segment.length ?? 0);
    const navigation = /^\x1b(?:\[(?:1(?:;[\d:]+)?)?|O)([ABCDHF])$/.exec(value)?.[1];
    if (navigation === 'A' || navigation === 'B') {
      const line =
        navigation === 'A' ? (start > 1 ? this.text.lastIndexOf('\n', start - 2) + 1 : 0) : end + 1;
      if ((navigation === 'A' && !start) || (navigation === 'B' && next === -1)) return;
      const following = this.text.indexOf('\n', line);
      const last = navigation === 'A' ? start - 1 : following < 0 ? this.text.length : following;
      this.preferredColumn ??= layout(this.text.slice(start, at), Infinity).cursor.col;
      let col = 0;
      this.at = line;
      for (const { segment, index } of graphemes.segment(this.text.slice(line, last))) {
        col += segment === '\t' ? 8 - (col % 8) : columnsOf(segment);
        if (col > this.preferredColumn) break;
        this.at = line + index + segment.length;
      }
      return;
    }
    this.preferredColumn = undefined;
    if (text !== undefined) this.replace(at, at, text);
    else if (navigation === 'D') this.at = before();
    else if (navigation === 'C') this.at = after();
    else if (navigation === 'H' || ['\x01', '\x1b[1~', '\x1b[7~'].includes(value)) this.at = start;
    else if (navigation === 'F' || ['\x05', '\x1b[4~', '\x1b[8~'].includes(value)) this.at = end;
    else if (value === '\x7f' || value === '\b') this.replace(before(), at);
    else if (value === '\x1b[3~') this.replace(at, after());
    else if (value === '\x15') this.replace(start, at);
    else if (value === '\x0b') this.replace(at, end);
    else if (value === '\x17')
      this.replace(Math.max(0, this.text.slice(0, at).trimEnd().search(/\S+$/u)), at);
    else if (NEWLINES.includes(value)) this.replace(at, at, '\n');
  }
}
