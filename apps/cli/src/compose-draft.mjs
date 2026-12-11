import { cellWidth } from './compose-vt.mjs';

const graphemes = new Intl.Segmenter();
const lead = ' > ';

export const clean = (text) =>
  text.replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '');

export function crop(text, cols) {
  let end = 0;
  for (const { segment, index } of graphemes.segment(text)) {
    cols -= cellWidth(segment);
    if (cols < 0) break;
    end = index + segment.length;
  }
  return text.slice(0, end);
}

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
    else if (key === 'killWord') {
      const before = this.text.slice(home, at);
      const start = before.search(/\S*[^\S\n]*$/u);
      this.replace(home + start, at);
    } else return false;
    return true;
  }

  layout(cols, maxLines) {
    const lines = [''];
    // Leave a spare cell for the cursor, without triggering the terminal's pending-wrap state.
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
      if (index === this.cursor) point = [x, lines.length - 1];
      if (segment === '\n') {
        lines.push('');
        x = 0;
      } else {
        lines[lines.length - 1] += segment === '\t' ? ' '.repeat(cells) : segment;
        x += cells;
      }
    }
    const [col, row] = point ?? [x, lines.length - 1];
    const start = Math.max(0, row - maxLines + 1);
    return {
      lines: lines.slice(start, start + maxLines).map((line) => lead + line),
      col: lead.length + col + 1,
      row: row - start + 1,
    };
  }
}
