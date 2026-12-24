import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTerminal } from './helpers.mjs';

const E = '\x1B';
const terminal = () => createTerminal('CCP/M-86');

test('foreground colors use blue/green/red bit order', () => {
  const t = terminal();
  for (let value = 0; value < 8; value++) t.write(`${E}b${String.fromCharCode(value)}X`);
  // Black, blue, green, cyan, red, magenta, yellow, white as ANSI palette indexes.
  assert.deepEqual([...Array(8).keys()].map(i => t.attrsAt(0, i).fg), [0, 4, 2, 6, 1, 5, 3, 7]);
});

test('bit 3 is intensity for foreground and blink for background', () => {
  const t = terminal();
  t.write(`${E}b\x0C${E}c\x09X${E}c\x01Y`);
  const x = t.attrsAt(0, 0);
  assert.deepEqual([x.fg, x.bg, x.blink], [9, 4, true]);
  assert.equal(t.attrsAt(0, 1).blink, false);
});

test('color values that look like control codes or ESC are taken literally', () => {
  const t = terminal();
  t.write(`${E}b\x0A${E}c\x1BX`);
  assert.deepEqual(t.cursor(), [0, 1]);
  assert.equal(t.attrsAt(0, 0).fg, 10);
});

test('clear screen fills with the background color and homes', () => {
  const t = terminal();
  t.write(`abc\r\ndef${E}c\x01${E}E`);
  assert.deepEqual(t.cursor(), [0, 0]);
  assert.equal(t.lines().join(''), '');
  assert.equal(t.attrsAt(4, 9).bg, 4);
});

test('line and character editing', () => {
  const t = terminal();
  t.write(`one\r\ntwo\r\nthree${E}Y! ${E}L`);
  assert.deepEqual(t.lines(), ['one', '', 'two', 'three', '']);
  t.write(`${E}M${E}N`);
  assert.deepEqual(t.lines(), ['one', 'wo', 'three', '', '']);
  t.write(`${E}Y"!${E}o${E}Y  ${E}l`);
  assert.deepEqual(t.lines(), ['', 'wo', '  ree', '', '']);
  t.write(`${E}Y! ${E}C${E}d`);
  assert.deepEqual(t.lines(), ['', '', '  ree', '', '']);
});

test('video attributes switch on and off independently', () => {
  const t = terminal();
  t.write(`${E}p${E}r${E}sA${E}q${E}u${E}tB`);
  const pick = ({ reverse, bold, blink }) => [reverse, bold, blink];
  assert.deepEqual(pick(t.attrsAt(0, 0)), [true, true, true]);
  assert.deepEqual(pick(t.attrsAt(0, 1)), [false, false, false]);
});

test('cursor save/restore, visibility and wrap mode', () => {
  const t = terminal();
  t.write(`ab${E}j${E}H${E}k${E}f`);
  assert.deepEqual(t.cursor(), [0, 2]);
  assert.equal(t.screen.cursorVisible, false);
  t.write(`${E}e${E}wcdefghijKLM`);
  assert.equal(t.screen.cursorVisible, true);
  assert.deepEqual(t.lines().slice(0, 2), ['abcdefghij', '']);
  t.write(`${E}vK`);
  assert.equal(t.lines()[1], 'K');
});

test('function key programming is swallowed', () => {
  const t = terminal();
  t.write(`${E}:\x3BDIR\r\0ok`);
  assert.equal(t.lines()[0], 'ok');
});
