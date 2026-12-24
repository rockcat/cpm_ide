import { TerminalEmulation } from './base.js';

// DEC Special Graphics character set, selected by ESC F (exited by ESC G).
const GRAPHICS_MAP = {
  '_': ' ', '`': '◆', 'a': '▒', 'b': '␉', 'c': '␌',
  'd': '␍', 'e': '␊', 'f': '°', 'g': '±', 'h': '␤',
  'i': '␋', 'j': '┘', 'k': '┐', 'l': '┌', 'm': '└',
  'n': '┼', 'o': '⎺', 'p': '⎻', 'q': '─', 'r': '⎼',
  's': '⎽', 't': '├', 'u': '┤', 'v': '┴', 'w': '┬',
  'x': '│', 'y': '≤', 'z': '≥', '{': 'π', '|': '≠',
  '}': '£', '~': '·',
};

export class Vt52Emulation extends TerminalEmulation {
  constructor(screen, hooks) {
    super(screen, hooks);
    this.clearParser();
  }

  reset() {
    super.reset();
    this.clearParser();
  }

  clearParser() {
    this.escaped = false;
    this.pendingArgs = null;
    this.graphicsMode = false;
  }

  /** Collects the next `count` characters, whatever they are, then calls `action` with their codes. */
  expectArgs(count, action) {
    this.pendingArgs = { count, action, codes: [] };
  }

  processInput(text) {
    for (const ch of text) {
      const code = ch.charCodeAt(0);

      if (this.pendingArgs) {
        const { count, action, codes } = this.pendingArgs;
        codes.push(code);
        if (codes.length === count) {
          this.pendingArgs = null;
          action(...codes);
        }
        continue;
      }
      if (this.escaped) {
        this.escaped = false;
        this.handleEscape(ch);
        continue;
      }

      if (code === 0x1B) { this.escaped = true; continue; }
      if (this.handleBasicControl(code)) continue;

      const graphic = this.graphicsMode && GRAPHICS_MAP[ch];
      if (graphic) this.screen.putChar(graphic, this.currentAttrs);
      else this.print(ch);
    }
  }

  /** Acts on the character following ESC. */
  handleEscape(ch) {
    const { screen, currentAttrs: attrs } = this;
    switch (ch) {
      case 'A': screen.moveUp(1); break;
      case 'B': screen.moveDown(1); break;
      case 'C': screen.moveRight(1); break;
      case 'D': screen.moveLeft(1); break;
      case 'H': screen.home(); break;
      case 'I': screen.reverseLineFeed(attrs); break;
      case 'J': screen.eraseToEndOfScreen(attrs); break;
      case 'K': screen.eraseToEndOfLine(attrs); break;
      case 'Y': this.expectArgs(2, (row, col) => screen.setPosition(row - 32, col - 32)); break;
      case 'Z': this.sendToDevice('\x1B/Z'); break;
      case 'F': this.graphicsMode = true; break;
      case 'G': this.graphicsMode = false; break;
      default: break; // ESC = / > / < (keypad/ANSI mode) etc: no visual effect
    }
  }

  encodeKey(key) {
    switch (key) {
      case 'ArrowUp': return '\x1BA';
      case 'ArrowDown': return '\x1BB';
      case 'ArrowRight': return '\x1BC';
      case 'ArrowLeft': return '\x1BD';
      case 'Home': return '\x1BH';
      default: return super.encodeKey(key);
    }
  }
}
