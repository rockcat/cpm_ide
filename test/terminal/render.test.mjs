import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTerminal } from './helpers.mjs';

/** Just enough DOM for ScreenBuffer.render(); returns the rendered nodes. */
function render(screen) {
  const container = () => ({
    children: [],
    appendChild(node) { this.children.push(node); },
  });
  globalThis.document = {
    createDocumentFragment: container,
    createTextNode: text => ({ text }),
    createElement: () => {
      const classes = [];
      return { style: {}, classes, classList: { add: name => classes.push(name) }, set textContent(v) { this.text = v; } };
    },
  };
  let nodes;
  screen.render({ replaceChildren: fragment => { nodes = fragment.children; } });
  return nodes;
}

test('color, intensity and blink reach the rendered text', () => {
  const t = createTerminal('CCP/M-86');
  t.write('\x1Bb\x04\x1Bc\x01A\x1Br\x1BsB');
  const [a, b] = render(t.screen);
  assert.deepEqual([a.text, a.style.color, a.style.background], ['A', '#cc0000', '#3465a4']);
  assert.deepEqual([b.text, b.style.color, b.classes], ['B', '#ef2929', ['term-bold', 'term-blink']]);
});

test('bold without a color is marked for brightening, and only while it is on', () => {
  const t = createTerminal('CCP/M-86');
  t.write('\x1BrA\x1BuB');
  const [a, b] = render(t.screen);
  assert.deepEqual([a.text, a.classes, a.style.color], ['A', ['term-bold'], undefined]);
  assert.equal(b.classes?.includes('term-bold') ?? false, false);
});

test('the cursor is drawn at the last column while a wrap is pending, and can be hidden', () => {
  const cursors = nodes => nodes.filter(n => n.classes?.includes('term-cursor')).map(n => n.text);
  const t = createTerminal('ANSI');
  t.write('abcdefghij');
  assert.deepEqual(cursors(render(t.screen)), ['j']);
  t.write('\x1B[?25l');
  assert.deepEqual(cursors(render(t.screen)), []);
});
