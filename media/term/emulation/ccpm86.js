import { Vt52Emulation } from './vt52.js';

// Color values are binary: bit 0 blue, bit 1 green, bit 2 red (IBM PC
// order). The screen palette is in ANSI order, with red and blue swapped.
function toPaletteColor(value) {
  return ((value & 1) << 2) | (value & 2) | ((value & 4) >> 2);
}

// The Concurrent CP/M-86 console: a VT52 superset adding color, video
// attributes and line/character editing. Follows Appendix H ("Console Escape
// Sequences") of the Concurrent CP/M-86 User's Guide, plus the few codes
// specific to single-user CP/M-86 1.1 that don't conflict with it.
export class Ccpm86Emulation extends Vt52Emulation {
  handleEscape(ch) {
    const { screen, currentAttrs: attrs } = this;
    switch (ch) {
      case 'E': screen.eraseScreen(attrs); screen.home(); break;
      case 'L': screen.insertLines(1, attrs); break;
      case 'M': screen.deleteLines(1, attrs); break;
      case 'N': screen.deleteChars(1, attrs); break;
      case 'd': screen.eraseToStartOfScreen(attrs); break;
      case 'l': screen.eraseLine(attrs); break;
      case 'o': screen.eraseToStartOfLine(attrs); break;
      case 'j': screen.saveCursor(); break;
      case 'k': screen.restoreCursor(); break;
      case 'b': this.expectArgs(1, value => this.setForeground(value)); break;
      case 'c': this.expectArgs(1, value => this.setBackground(value)); break;
      case 'p': this.updateAttrs({ reverse: true }); break;
      case 'q': this.updateAttrs({ reverse: false }); break;
      case 'r': this.updateAttrs({ bold: true }); break;
      case 'u': this.updateAttrs({ bold: false }); break;
      case 's': this.updateAttrs({ blink: true }); break;
      case 't': this.updateAttrs({ blink: false }); break;
      case 'v': screen.autoWrap = true; break;
      case 'w': screen.autoWrap = false; break;
      case 'e':
      case 'm': screen.cursorVisible = true; break; // m/n: CP/M-86 1.1
      case 'f':
      case 'n': screen.cursorVisible = false; break;
      case 'a': this.expectArgs(1, () => {}); break; // screen mode: fixed here
      case ':': this.expectArgs(1, () => this.skipKeyDefinition()); break;
      default: super.handleEscape(ch); // includes x/y (color/B&W mode): ignored
    }
  }

  /** Bit 3 of a foreground color selects high intensity. */
  setForeground(value) {
    this.updateAttrs({ fg: toPaletteColor(value) + (value & 8) });
  }

  /** Bit 3 of a background color selects blinking text. */
  setBackground(value) {
    this.updateAttrs({ bg: toPaletteColor(value), blink: (value & 8) !== 0 });
  }

  /** Function key text runs up to a NUL; keys can't be reprogrammed here, so it is dropped. */
  skipKeyDefinition() {
    this.expectArgs(1, code => { if (code !== 0) this.skipKeyDefinition(); });
  }
}
