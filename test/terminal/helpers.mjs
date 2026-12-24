import { ScreenBuffer } from '../../media/term/screenBuffer.js';
import { createEmulation } from '../../media/term/emulation/index.js';

/** An emulation on a small screen, plus helpers to inspect the result. */
export function createTerminal(name, cols = 10, rows = 5) {
  const screen = new ScreenBuffer();
  screen.init(cols, rows);
  const sent = [];
  const emulation = createEmulation(name, screen, { sendToDevice: data => sent.push(data) });
  return {
    screen,
    sent,
    write: text => emulation.processInput(text),
    lines: () => screen.grid.map(row => row.map(cell => cell.ch).join('').trimEnd()),
    cursor: () => [screen.cursorRow, screen.cursorCol],
    attrsAt: (row, col) => screen.grid[row][col].attrs,
  };
}
