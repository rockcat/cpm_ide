import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTerminal } from './helpers.mjs';

const filled = () => {
  const t = createTerminal('ANSI');
  t.write('one\r\ntwo\r\nthree\r\nfour\r\nfive');
  return t;
};

test('Turbo Pascal insert line pushes the lines below down', () => {
  const t = filled();
  t.write('\x1B[2;1H\x1B[1L');
  assert.deepEqual(t.lines(), ['one', '', 'two', 'three', 'four']);
});

test('Turbo Pascal delete line pulls the lines below up', () => {
  const t = filled();
  t.write('\x1B[2;1H\x1B[1M');
  assert.deepEqual(t.lines(), ['one', 'three', 'four', 'five', '']);
  assert.equal(t.screen.scrollback.length, 0);
});

test('Turbo Pascal clear, home, highlight and reset strings', () => {
  const t = filled();
  t.write('\x1B[2J\x1B[f\x1B[1mA\x1B[0mB');
  assert.deepEqual(t.lines(), ['AB', '', '', '', '']);
  assert.equal(t.attrsAt(0, 0).bold, true);
  assert.equal(t.attrsAt(0, 1).bold, false);
});

test('unsupported sequences do not leak text', () => {
  const t = createTerminal('ANSI');
  t.write('\x1B[?25l\x1B(B\x1B[>0c\x1B[4 q\x1B[?1049hok');
  assert.equal(t.lines()[0], 'ok');
  assert.equal(t.screen.cursorVisible, false);
});

test('sequences may be split across chunks', () => {
  const t = createTerminal('ANSI');
  for (const ch of '\x1B[3;4HX') t.write(ch);
  assert.equal(t.lines()[2], '   X');
});

test('omitted and zero parameters', () => {
  const t = createTerminal('ANSI');
  t.write('\x1B[;5H');
  assert.deepEqual(t.cursor(), [0, 4]);
  t.write('\x1B[0;0H\x1B[0B');
  assert.deepEqual(t.cursor(), [1, 0]);
});

test('scroll region leaves the rows outside it alone', () => {
  const t = filled();
  t.write('\x1B[2;4r\x1B[4;1H\n');
  assert.deepEqual(t.lines(), ['one', 'three', 'four', '', 'five']);
  t.write('\x1B[2;1H\x1BM');
  assert.deepEqual(t.lines(), ['one', '', 'three', 'four', 'five']);
});

test('insert, delete and erase characters', () => {
  const t = createTerminal('ANSI');
  t.write('abcdefghij\x1B[1;3H\x1B[2@');
  assert.equal(t.lines()[0], 'ab  cdefgh');
  t.write('\x1B[2P');
  assert.equal(t.lines()[0], 'abcdefgh');
  t.write('\x1B[2X');
  assert.equal(t.lines()[0], 'ab  efgh');
});

test('erasing keeps the background color but not reverse video', () => {
  const t = createTerminal('ANSI');
  t.write('\x1B[7;44m\x1B[2J');
  assert.equal(t.attrsAt(2, 2).bg, 4);
  assert.equal(t.attrsAt(2, 2).reverse, false);
});

test('erasing with the cursor past the last column keeps the row width', () => {
  const t = createTerminal('ANSI');
  t.write('abcdefghij\x1B[1K');
  assert.equal(t.screen.grid[0].length, 10);
});

test('cursor position report', () => {
  const t = createTerminal('ANSI');
  t.write('\x1B[3;4H\x1B[6n');
  assert.deepEqual(t.sent, ['\x1B[3;4R']);
});

test('extended colors do not switch on unrelated attributes', () => {
  const t = createTerminal('ANSI');
  t.write('\x1B[38;5;9;4mX');
  const { fg, blink, underline } = t.attrsAt(0, 0);
  assert.deepEqual([fg, blink, underline], [9, false, true]);
});

test('bytes above 7Fh show as code page 437', () => {
  const t = createTerminal('ANSI');
  t.write('\xC9\xCD\xBB\x7F');
  assert.equal(t.lines()[0], '╔═╗');
});
