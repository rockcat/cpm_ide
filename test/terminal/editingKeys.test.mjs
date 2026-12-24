import { test } from 'node:test';
import assert from 'node:assert/strict';
import { encodeEditingKey } from '../../media/term/editingKeys.js';
import { createEmulation, EMULATIONS } from '../../media/term/emulation/index.js';

const KEYS = ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Home', 'End', 'Insert', 'Delete', 'PageUp', 'PageDown'];

test('WordStar mode sends control keys and never an escape sequence, in every emulation', () => {
  for (const name of EMULATIONS) {
    const sent = KEYS.map(key => encodeEditingKey('wordstar', key, createEmulation(name, {})));
    assert.deepEqual(sent, ['\x05', '\x18', '\x13', '\x04', '\x11S', '\x11D', '\x16', '\x07', '\x12', '\x03']);
  }
});

test('Backspace erases to the left in either mode', () => {
  for (const name of EMULATIONS) {
    assert.equal(encodeEditingKey('wordstar', 'Backspace', createEmulation(name, {})), '\x7F');
    assert.equal(encodeEditingKey('terminal', 'Backspace', createEmulation(name, {})), '\b');
  }
});

test('terminal mode, the default, sends the emulation\'s own sequences', () => {
  for (const mode of ['terminal', '', undefined]) {
    assert.equal(encodeEditingKey(mode, 'Delete', createEmulation('ANSI', {})), '\x1B[3~');
    assert.equal(encodeEditingKey(mode, 'ArrowUp', createEmulation('Vt52', {})), '\x1BA');
    assert.equal(encodeEditingKey(mode, 'ArrowUp', createEmulation('None', {})), null);
  }
});
