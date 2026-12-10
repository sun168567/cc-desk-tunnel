import headless from '@xterm/headless';

export const move = (row, col = 0) => `\x1b[${row + 1};${col + 1}H`;
export const hideCursor = '\x1b[?25l';
export const showCursor = '\x1b[?25h';
export const normal = '\x1b[0m';

const color = (code, rgb, palette, value) =>
  rgb
    ? [code, 2, (value >> 16) & 255, (value >> 8) & 255, value & 255]
    : palette
      ? [code, 5, value]
      : [];
const rendition = (cell) =>
  cell.isAttributeDefault()
    ? normal
    : `\x1b[${[
        0,
        ...color(38, cell.isFgRGB(), cell.isFgPalette(), cell.getFgColor()),
        ...color(48, cell.isBgRGB(), cell.isBgPalette(), cell.getBgColor()),
        ...(cell.isBold() ? [1] : []),
        ...(cell.isDim() ? [2] : []),
        ...(cell.isItalic() ? [3] : []),
        ...(cell.isUnderline() ? [4] : []),
        ...(cell.isBlink() ? [5] : []),
        ...(cell.isInverse() ? [7] : []),
        ...(cell.isInvisible() ? [8] : []),
        ...(cell.isStrikethrough() ? [9] : []),
        ...(cell.isOverline() ? [53] : []),
      ].join(';')}m`;

// A mirror of the PTY, never of local writes. Parse asynchronously, in output/resize order; ccdt can write
// and acknowledge remote frames independently of this buffer.
export class TerminalScreen {
  pending = 0;
  terminal;

  constructor(size) {
    this.terminal = new headless.Terminal({
      ...size,
      scrollback: 1000,
      allowProposedApi: true,
      logLevel: 'off',
    });
    const { _inputHandler, coreService } = this.terminal._core;
    this.handler = _inputHandler;
    this.core = coreService;
    // xterm 6 doesn't expose parser ground, current SGR, or cursor visibility. The service's serializer uses
    // these same internals for SGR/visibility. If unavailable, don't inject anything into the real terminal.
    if (
      typeof _inputHandler._parser.currentState !== 'number' ||
      typeof _inputHandler._curAttrData.isAttributeDefault !== 'function' ||
      typeof coreService.isCursorHidden !== 'boolean'
    ) {
      this.dispose();
      throw new Error('Unsupported terminal mirror');
    }
  }

  enqueue(data, next) {
    this.pending++;
    this.terminal.write(data, () => {
      this.pending--;
      if (!this.terminal) return;
      next();
    });
  }

  resize({ cols, rows }, next) {
    const resize = () => this.terminal.resize(cols, rows);
    if (this.pending) this.enqueue('', () => next(resize));
    else {
      next(resize);
    }
  }

  get safe() {
    const { modes, buffer } = this.terminal;
    // An overlay must never sit inside an unfinished escape sequence or an application-controlled screen.
    return (
      !this.pending &&
      this.handler._parser.currentState === this.handler._parser.initialState &&
      buffer.active.type === 'normal' &&
      !modes.originMode &&
      !modes.insertMode &&
      !modes.synchronizedOutputMode
    );
  }

  prompt(afterResize = false) {
    if (!this.safe) return;
    const {
      cols,
      rows,
      buffer: { active },
    } = this.terminal;
    const { baseY, cursorX, cursorY } = active;
    if (cursorX >= cols) return; // CUP can't restore a cursor with a pending autowrap.
    const cell = active.getNullCell();
    const line = (row) => active.getLine(baseY + row);
    const rule = (row) => {
      const at = line(row);
      const text = at?.translateToString(true);
      if (at?.isWrapped || !(text?.length >= cols / 2 && /^─+$/.test(text))) return false;
      for (let x = 0; x < text.length; x++) if (at.getCell(x, cell).isDim()) return false;
      return true;
    };
    let bottom = rows - 1;
    while (bottom >= 0 && !rule(bottom)) bottom--;
    let row = bottom - 1;
    while (row >= 0 && !rule(row)) row--;
    if (row < 0) return;
    // A local resize can reflow the rules before Claude Code draws them at the new width.
    row++;
    while (row < bottom && line(row)?.isWrapped) row++;
    if (row >= bottom || (!afterResize && (cursorY < row || cursorY >= bottom))) return;
    if (
      line(row)?.getCell(0, cell)?.getChars() !== '❯' ||
      cell.isDim() ||
      !/^\s*$/.test(line(row).getCell(1, cell).getChars())
    )
      return;
    for (let y = row; y < bottom; y++) {
      const at = line(y);
      if (!at) return;
      for (let x = y === row ? 1 : 0; x < cols; x++) {
        const item = at.getCell(x, cell);
        if (item && !item.isDim() && item.getChars().trim()) return;
      }
    }
    return { row, col: 2 };
  }

  // Replay only the cells the draft painted. Print at absolute coordinates without linefeeds, so neither
  // scrollback nor the remote program's saved cursor/modes are touched. Restore the remote cursor and SGR last.
  repaint(first, last, indent = 0) {
    const {
      cols,
      buffer: { active },
    } = this.terminal;
    const { baseY, cursorX, cursorY } = active;
    const cell = active.getNullCell();
    let restored = hideCursor;
    for (let row = first; row <= last; row++) {
      const line = active.getLine(baseY + row);
      const start = row === first ? indent : 0;
      restored += move(row, start);
      let blanks = 0;
      let style = '';
      const erase = () => {
        if (blanks) restored += `\x1b[${blanks}X\x1b[${blanks}C`;
        blanks = 0;
      };
      for (let x = start; x < cols; x++) {
        const item = line?.getCell(x, cell);
        if (item?.getWidth() === 0) continue;
        const chars = item?.getChars();
        const next = item ? rendition(item) : normal;
        if (next !== style) {
          erase();
          restored += next;
          style = next;
        }
        if (chars) {
          erase();
          restored += chars;
        } else blanks++;
      }
      erase();
    }
    return (
      restored +
      move(cursorY, Math.min(cursorX, cols - 1)) +
      rendition(this.handler._curAttrData) +
      (this.core.isCursorHidden ? hideCursor : showCursor)
    );
  }

  dispose() {
    this.terminal.dispose();
    this.terminal = undefined;
  }
}
