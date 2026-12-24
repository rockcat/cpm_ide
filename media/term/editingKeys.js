// What the PC's cursor/editing keys send: either the selected emulation's own
// escape sequences, or the WordStar control keys that most CP/M editors
// (WordStar, Turbo Pascal, ZDE...) use. Those editors don't recognize the
// escape sequences, and insert the tail of them into the text instead.

export const EDITING_KEY_MODES = [
  { value: 'terminal', label: 'Terminal' },
  { value: 'wordstar', label: 'WordStar' },
];

const ctrl = letter => String.fromCharCode(letter.charCodeAt(0) - 64);

const WORDSTAR_KEYS = {
  Backspace: '\x7F', // DEL erases to the left; Ctrl+H only moves the cursor left
  ArrowUp: ctrl('E'),
  ArrowDown: ctrl('X'),
  ArrowLeft: ctrl('S'),
  ArrowRight: ctrl('D'),
  Home: ctrl('Q') + 'S',
  End: ctrl('Q') + 'D',
  Insert: ctrl('V'),
  Delete: ctrl('G'),
  PageUp: ctrl('R'),
  PageDown: ctrl('C'),
};

/** Returns the characters to send for an editing key, or null for none. */
export function encodeEditingKey(mode, key, emulation) {
  return mode === 'wordstar' ? WORDSTAR_KEYS[key] ?? null : emulation.encodeKey(key);
}
