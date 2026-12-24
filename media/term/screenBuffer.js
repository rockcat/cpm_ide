// A bounded character grid + cursor, matching how CP/M full-screen programs
// (WordStar, ZDE, etc.) actually address the screen via cursor escape
// sequences - not a scrolling text log. Emulation-agnostic: it knows nothing
// about escape sequences, only how to place/move/erase cells and render them.
// Each cell carries an `attrs` reference (color/bold/underline/reverse) so
// ANSI SGR state can be represented - most cells across a run share the same
// frozen attrs object, which render() exploits to group runs into one <span>
// without a deep-equality check.

export const DEFAULT_ATTRS = Object.freeze({ fg: null, bg: null, bold: false, underline: false, reverse: false, blink: false });

// Erased/scrolled-in cells keep only the current background color: carrying
// reverse/underline/blink over would paint stripes across blank areas.
function blankAttrs(attrs) {
  return attrs.bg == null ? DEFAULT_ATTRS : Object.freeze({ ...DEFAULT_ATTRS, bg: attrs.bg });
}

// Lines pushed off the top of the live grid, kept around so the user can
// scroll back through recent output instead of losing it. Capped so the DOM
// doesn't grow without bound over a long session.
const MAX_SCROLLBACK = 2000;

// A 16-color ANSI palette (standard + bright). Reasonable defaults for a
// CP/M ANSI terminal - not trying to match any one real hardware's exact hues.
const PALETTE = {
  0: '#000000', 1: '#cc0000', 2: '#4e9a06', 3: '#c4a000',
  4: '#3465a4', 5: '#75507b', 6: '#06989a', 7: '#d3d7cf',
  8: '#555753', 9: '#ef2929', 10: '#8ae234', 11: '#fce94f',
  12: '#729fcf', 13: '#ad7fa8', 14: '#34e2e2', 15: '#eeeeec',
};
const DEFAULT_FG_CSS = 'var(--vscode-terminal-foreground, #cccccc)';
const DEFAULT_BG_CSS = 'var(--vscode-terminal-background, #1e1e1e)';

// Sets style properties via the CSSOM (element.style.xxx = ...) rather than
// building a `style="..."` markup string for innerHTML: the webview's CSP
// (style-src, no 'unsafe-inline') blocks markup-based inline styles, but
// direct style-property assignment isn't a CSP-restricted surface.
function applyCellStyle(style, attrs) {
  if (attrs === DEFAULT_ATTRS) return;
  // Bold selects the bright version of a color, as on PC text displays.
  const fg = attrs.bold && attrs.fg != null && attrs.fg < 8 ? attrs.fg + 8 : attrs.fg;
  let fgCss = (fg == null ? null : PALETTE[fg]) ?? DEFAULT_FG_CSS;
  let bgCss = (attrs.bg == null ? null : PALETTE[attrs.bg]) ?? DEFAULT_BG_CSS;
  if (attrs.reverse) { const t = fgCss; fgCss = bgCss; bgCss = t; }
  if (fgCss !== DEFAULT_FG_CSS) style.color = fgCss;
  if (bgCss !== DEFAULT_BG_CSS) style.background = bgCss;
  if (attrs.underline) style.textDecoration = 'underline';
}

export class ScreenBuffer {
  constructor() {
    this.cols = 80;
    this.rows = 25;
    this.grid = [];
    this.scrollback = [];
    this.cursorRow = 0;
    this.cursorCol = 0;
    this.init(this.cols, this.rows);
  }

  _blankRow(attrs = DEFAULT_ATTRS) {
    return Array.from({ length: this.cols }, () => ({ ch: ' ', attrs }));
  }

  init(cols, rows) {
    this.cols = cols;
    this.rows = rows;
    this.grid = Array.from({ length: rows }, () => this._blankRow());
    this.cursorRow = 0;
    this.cursorCol = 0;
    this.cursorVisible = true;
    this.autoWrap = true;
    this.savedCursor = { row: 0, col: 0 };
    this.scrollTop = 0;
    this.scrollBottom = rows - 1;
  }

  clear() {
    this.scrollback = [];
    this.init(this.cols, this.rows);
  }

  putChar(ch, attrs = DEFAULT_ATTRS) {
    if (this.cursorCol >= this.cols) {
      if (!this.autoWrap) return;
      this.cursorCol = 0;
      this.lineFeed(attrs);
    }
    this.grid[this.cursorRow][this.cursorCol] = { ch, attrs };
    this.cursorCol++;
  }

  /** Moves down one row, scrolling when on the bottom row of the scroll region. */
  lineFeed(attrs = DEFAULT_ATTRS) {
    if (this.cursorRow === this.scrollBottom) this.scrollUp(attrs);
    else if (this.cursorRow < this.rows - 1) this.cursorRow++;
  }

  /** Moves up one row, scrolling when on the top row of the scroll region. */
  reverseLineFeed(attrs = DEFAULT_ATTRS) {
    if (this.cursorRow === this.scrollTop) this.scrollDown(attrs);
    else if (this.cursorRow > 0) this.cursorRow--;
  }

  /** Limits scrolling to rows top..bottom (0-based, inclusive); an invalid range restores the full screen. */
  setScrollRegion(top, bottom) {
    const valid = top >= 0 && bottom < this.rows && top < bottom;
    this.scrollTop = valid ? top : 0;
    this.scrollBottom = valid ? bottom : this.rows - 1;
  }

  // Removes row `at` and adds a blank one at the bottom of the scroll region.
  _removeRow(at, attrs) {
    const [removed] = this.grid.splice(at, 1);
    this.grid.splice(this.scrollBottom, 0, this._blankRow(blankAttrs(attrs)));
    return removed;
  }

  // Inserts a blank row `at`, dropping the bottom row of the scroll region.
  _insertRow(at, attrs) {
    this.grid.splice(this.scrollBottom, 1);
    this.grid.splice(at, 0, this._blankRow(blankAttrs(attrs)));
  }

  scrollUp(attrs = DEFAULT_ATTRS) {
    const departingRow = this._removeRow(this.scrollTop, attrs);
    // Only whole-screen scrolling is session history; a region scroll is
    // just a full-screen program updating part of its display.
    if (this.scrollTop !== 0 || this.scrollBottom !== this.rows - 1) return;
    let trimEnd = departingRow.length;
    while (trimEnd > 0 && departingRow[trimEnd - 1].ch === ' ' && departingRow[trimEnd - 1].attrs === DEFAULT_ATTRS) {
      trimEnd--;
    }
    this.scrollback.push(departingRow.slice(0, trimEnd));
    if (this.scrollback.length > MAX_SCROLLBACK) this.scrollback.shift();
  }

  scrollDown(attrs = DEFAULT_ATTRS) {
    this._insertRow(this.scrollTop, attrs);
  }

  _linesBelowCursor(n) {
    const inRegion = this.cursorRow >= this.scrollTop && this.cursorRow <= this.scrollBottom;
    return inRegion ? Math.min(n, this.scrollBottom - this.cursorRow + 1) : 0;
  }

  /** Inserts blank lines at the cursor, pushing the lines below it down. */
  insertLines(n = 1, attrs = DEFAULT_ATTRS) {
    for (let i = this._linesBelowCursor(n); i > 0; i--) this._insertRow(this.cursorRow, attrs);
  }

  /** Deletes lines at the cursor, pulling the lines below it up. */
  deleteLines(n = 1, attrs = DEFAULT_ATTRS) {
    for (let i = this._linesBelowCursor(n); i > 0; i--) this._removeRow(this.cursorRow, attrs);
  }

  _blankCells(n, attrs) {
    const blank = blankAttrs(attrs);
    return Array.from({ length: n }, () => ({ ch: ' ', attrs: blank }));
  }

  insertChars(n = 1, attrs = DEFAULT_ATTRS) {
    const row = this.grid[this.cursorRow];
    row.splice(this.cursorCol, 0, ...this._blankCells(Math.min(n, this.cols - this.cursorCol), attrs));
    row.length = this.cols;
  }

  deleteChars(n = 1, attrs = DEFAULT_ATTRS) {
    const count = Math.min(n, this.cols - this.cursorCol);
    const row = this.grid[this.cursorRow];
    row.splice(this.cursorCol, count);
    row.push(...this._blankCells(count, attrs));
  }

  eraseChars(n = 1, attrs = DEFAULT_ATTRS) {
    this._eraseCells(this.cursorCol, Math.min(this.cols, this.cursorCol + n), attrs);
  }

  saveCursor() { this.savedCursor = { row: this.cursorRow, col: this.cursorCol }; }
  restoreCursor() { this.setPosition(this.savedCursor.row, this.savedCursor.col); }

  moveUp(n = 1) { this.cursorRow = Math.max(0, this.cursorRow - n); }
  moveDown(n = 1) { this.cursorRow = Math.min(this.rows - 1, this.cursorRow + n); }
  moveLeft(n = 1) { this.cursorCol = Math.max(0, Math.min(this.cols - 1, this.cursorCol) - n); }
  moveRight(n = 1) { this.cursorCol = Math.min(this.cols - 1, this.cursorCol + n); }

  setPosition(row, col) {
    this.cursorRow = Math.max(0, Math.min(this.rows - 1, row));
    this.cursorCol = Math.max(0, Math.min(this.cols - 1, col));
  }

  home() { this.setPosition(0, 0); }

  _eraseCells(from, to, attrs) {
    const blank = blankAttrs(attrs);
    for (let c = from; c < to; c++) this.grid[this.cursorRow][c] = { ch: ' ', attrs: blank };
  }

  _eraseRows(from, to, attrs) {
    const blank = blankAttrs(attrs);
    for (let r = from; r < to; r++) this.grid[r] = this._blankRow(blank);
  }

  eraseToEndOfLine(attrs = DEFAULT_ATTRS) { this._eraseCells(this.cursorCol, this.cols, attrs); }
  eraseToStartOfLine(attrs = DEFAULT_ATTRS) { this._eraseCells(0, Math.min(this.cols, this.cursorCol + 1), attrs); }
  eraseLine(attrs = DEFAULT_ATTRS) { this._eraseCells(0, this.cols, attrs); }

  eraseToEndOfScreen(attrs = DEFAULT_ATTRS) {
    this.eraseToEndOfLine(attrs);
    this._eraseRows(this.cursorRow + 1, this.rows, attrs);
  }

  eraseToStartOfScreen(attrs = DEFAULT_ATTRS) {
    this.eraseToStartOfLine(attrs);
    this._eraseRows(0, this.cursorRow, attrs);
  }

  eraseScreen(attrs = DEFAULT_ATTRS) { this._eraseRows(0, this.rows, attrs); }

  // Text runs sharing the same attrs reference collapse into one plain text
  // node (the common case); a run needs its own <span> only when it carries
  // non-default attrs or is the cursor cell.
  _appendRow(parent, row, cursorCol) {
    let spanAttrs = null;
    let buf = '';
    const flush = () => {
      if (!buf) return;
      parent.appendChild(spanAttrs === DEFAULT_ATTRS
        ? document.createTextNode(buf)
        : this._makeSpan(buf, spanAttrs));
      buf = '';
    };
    row.forEach((cell, c) => {
      if (c === cursorCol) {
        flush();
        const span = this._makeSpan(cell.ch, cell.attrs);
        span.classList.add('term-cursor');
        parent.appendChild(span);
        spanAttrs = null;
        return;
      }
      if (cell.attrs !== spanAttrs) { flush(); spanAttrs = cell.attrs; }
      buf += cell.ch;
    });
    flush();
  }

  _makeSpan(text, attrs) {
    const span = document.createElement('span');
    span.textContent = text;
    applyCellStyle(span.style, attrs);
    if (attrs.bold) span.classList.add('term-bold');
    if (attrs.blink) span.classList.add('term-blink');
    return span;
  }

  render(outEl, autoScroll = true) {
    const frag = document.createDocumentFragment();
    // After printing in the last column the cursor waits there for the next
    // character before wrapping.
    const visibleCol = this.cursorVisible ? Math.min(this.cursorCol, this.cols - 1) : -1;
    const rows = [
      ...this.scrollback.map(row => ({ row, cursorCol: -1 })),
      ...this.grid.map((row, r) => ({ row, cursorCol: r === this.cursorRow ? visibleCol : -1 })),
    ];
    rows.forEach(({ row, cursorCol }, i) => {
      this._appendRow(frag, row, cursorCol);
      if (i < rows.length - 1) frag.appendChild(document.createTextNode('\n'));
    });
    outEl.replaceChildren(frag);
    if (autoScroll) outEl.scrollTop = outEl.scrollHeight;
  }
}
