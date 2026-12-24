import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTerminal } from './helpers.mjs';

test('cursor addressing, erasing and reverse index', () => {
  const t = createTerminal('Vt52');
  t.write('hello\x1BY!"X\x1BH\x1BI\x1BY! \x1BK');
  assert.deepEqual(t.lines(), ['', '', '  X', '', '']);
  t.write('abc\x1BH\x1BJ');
  assert.deepEqual(t.lines(), ['', '', '', '', '']);
});

test('graphics mode characters are not translated twice', () => {
  const t = createTerminal('Vt52');
  t.write('\x1BFfgq\x1BGq');
  assert.equal(t.lines()[0], '°±─q');
});

test('identify request is answered', () => {
  const t = createTerminal('Vt52');
  t.write('\x1BZ');
  assert.deepEqual(t.sent, ['\x1B/Z']);
});
