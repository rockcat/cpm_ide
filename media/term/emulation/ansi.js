import { TerminalEmulation } from './base.js';
import { DEFAULT_ATTRS } from '../screenBuffer.js';

// ESC sequences whose second character is followed by exactly one more
// (character set selection, DECALN, etc.) - consumed without effect.
const TWO_CHAR_ESCAPES = '()*+#% ';

// SGR codes that only switch attributes; colors are handled in applySgr().
const SGR_ATTRS = {
  1: { bold: true }, 4: { underline: true }, 5: { blink: true }, 7: { reverse: true },
  22: { bold: false }, 24: { underline: false }, 25: { blink: false }, 27: { reverse: false },
  39: { fg: null }, 49: { bg: null },
};

// A practical VT100/VT102/ANSI.SYS subset: cursor movement, erasing,
// insert/delete of lines and characters, scroll regions and SGR. Insert and
// delete line matter most in practice - Turbo Pascal's stock ANSI terminal
// scrolls its editor with ESC[1L / ESC[1M. Unrecognized sequences are parsed
// to their real end and ignored, so they never leak onto the screen.
export class AnsiEmulation extends TerminalEmulation {
  constructor(screen, hooks) {
    super(screen, hooks);
    this.state = 'NORMAL'; // NORMAL | ESCAPE | ESCAPE_SKIP | CSI
    this.params = '';
  }

  reset() {
    super.reset();
    this.state = 'NORMAL';
    this.params = '';
  }

  processInput(text) {
    for (const ch of text) {
      const code = ch.charCodeAt(0);

      // Control codes act immediately, even inside a sequence; ESC restarts.
      if (code === 0x1B) { this.state = 'ESCAPE'; continue; }
      if (this.handleBasicControl(code)) continue;

      switch (this.state) {
        case 'ESCAPE': this.handleEscape(ch); break;
        case 'ESCAPE_SKIP': this.state = 'NORMAL'; break;
        case 'CSI':
          // 20h-3Fh are parameters/intermediates; anything above ends it.
          if (code < 0x40) { this.params += ch; break; }
          this.state = 'NORMAL';
          this.handleCsi(ch, this.params);
          break;
        default: this.print(ch);
      }
    }
  }

  handleEscape(ch) {
    this.state = 'NORMAL';
    switch (ch) {
      case '[': this.state = 'CSI'; this.params = ''; break;
      case 'D': this.screen.lineFeed(this.currentAttrs); break;
      case 'E': this.screen.cursorCol = 0; this.screen.lineFeed(this.currentAttrs); break;
      case 'M': this.screen.reverseLineFeed(this.currentAttrs); break;
      case '7': this.screen.saveCursor(); break;
      case '8': this.screen.restoreCursor(); break;
      case 'c': this.reset(); this.screen.init(this.screen.cols, this.screen.rows); break;
      default: if (TWO_CHAR_ESCAPES.includes(ch)) this.state = 'ESCAPE_SKIP';
    }
  }

  handleCsi(final, paramStr) {
    if (/^\?[\d;]*$/.test(paramStr)) { this.handlePrivateMode(final, paramStr.slice(1)); return; }
    if (!/^[\d;]*$/.test(paramStr)) return;

    // An omitted parameter keeps its position: "ESC[;5H" is column 5.
    const params = paramStr.split(';').map(Number);
    const mode = params[0];
    const n = Math.max(1, mode); // counts and positions: omitted or 0 means 1
    const { screen, currentAttrs: attrs } = this;

    switch (final) {
      case '@': screen.insertChars(n, attrs); break;
      case 'A': screen.moveUp(n); break;
      case 'B': screen.moveDown(n); break;
      case 'C': screen.moveRight(n); break;
      case 'D': screen.moveLeft(n); break;
      case 'G': screen.setPosition(screen.cursorRow, n - 1); break;
      case 'H':
      case 'f': screen.setPosition(n - 1, Math.max(1, params[1] || 1) - 1); break;
      case 'J': this.eraseDisplay(mode); break;
      case 'K': this.eraseLineParam(mode); break;
      case 'L': screen.insertLines(n, attrs); break;
      case 'M': screen.deleteLines(n, attrs); break;
      case 'P': screen.deleteChars(n, attrs); break;
      case 'X': screen.eraseChars(n, attrs); break;
      case 'd': screen.setPosition(n - 1, screen.cursorCol); break;
      case 'm': this.applySgr(params); break;
      case 'n': this.reportStatus(mode); break;
      case 'r':
        screen.setScrollRegion(n - 1, (params[1] || screen.rows) - 1);
        screen.home();
        break;
      case 's': screen.saveCursor(); break;
      case 'u': screen.restoreCursor(); break;
      default: break;
    }
  }

  /** ESC[?...h (set) and ESC[?...l (reset). */
  handlePrivateMode(final, paramStr) {
    if (final !== 'h' && final !== 'l') return;
    const on = final === 'h';
    for (const mode of paramStr.split(';')) {
      if (mode === '7') this.screen.autoWrap = on;
      else if (mode === '25') this.screen.cursorVisible = on;
    }
  }

  reportStatus(request) {
    if (request === 5) this.sendToDevice('\x1B[0n');
    else if (request === 6) {
      const col = Math.min(this.screen.cursorCol, this.screen.cols - 1);
      this.sendToDevice(`\x1B[${this.screen.cursorRow + 1};${col + 1}R`);
    }
  }

  eraseDisplay(mode) {
    if (mode === 0) this.screen.eraseToEndOfScreen(this.currentAttrs);
    else if (mode === 1) this.screen.eraseToStartOfScreen(this.currentAttrs);
    else this.screen.eraseScreen(this.currentAttrs);
  }

  eraseLineParam(mode) {
    if (mode === 0) this.screen.eraseToEndOfLine(this.currentAttrs);
    else if (mode === 1) this.screen.eraseToStartOfLine(this.currentAttrs);
    else this.screen.eraseLine(this.currentAttrs);
  }

  applySgr(codes) {
    for (let i = 0; i < codes.length; i++) {
      const code = codes[i];
      if (code === 0) this.currentAttrs = DEFAULT_ATTRS;
      else if (code === 38 || code === 48) {
        // Extended color: "5;n" or "2;r;g;b". Only the 16 palette colors can
        // be shown, but the arguments must not be read as codes themselves.
        const color = codes[i + 2];
        if (codes[i + 1] === 5 && color < 16) this.updateAttrs(code === 38 ? { fg: color } : { bg: color });
        i += codes[i + 1] === 2 ? 4 : 2;
      }
      else if (SGR_ATTRS[code]) this.updateAttrs(SGR_ATTRS[code]);
      else if (code >= 30 && code <= 37) this.updateAttrs({ fg: code - 30 });
      else if (code >= 40 && code <= 47) this.updateAttrs({ bg: code - 40 });
      else if (code >= 90 && code <= 97) this.updateAttrs({ fg: code - 90 + 8 });
      else if (code >= 100 && code <= 107) this.updateAttrs({ bg: code - 100 + 8 });
    }
  }

  encodeKey(key) {
    switch (key) {
      case 'ArrowUp': return '\x1B[A';
      case 'ArrowDown': return '\x1B[B';
      case 'ArrowRight': return '\x1B[C';
      case 'ArrowLeft': return '\x1B[D';
      case 'Home': return '\x1B[H';
      case 'End': return '\x1B[F';
      case 'Insert': return '\x1B[2~';
      case 'Delete': return '\x1B[3~';
      case 'PageUp': return '\x1B[5~';
      case 'PageDown': return '\x1B[6~';
      default: return super.encodeKey(key);
    }
  }
}
