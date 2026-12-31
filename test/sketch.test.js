'use strict';

/**
 * Tests for the local sketch skill: command parsing, vector geometry and the
 * generated Windows mouse-injection script.
 */

const test = require('node:test');
const assert = require('node:assert');

const sketch = require('../src/main/sketch.js');

test('understands "打开画图画个鸭子" and similar drawing requests', () => {
  const cases = [
    ['打开画图画个鸭子', 'duck'],
    ['画个鸭子', 'duck'],
    ['在画图里画一只猫', 'cat'],
    ['帮我画一朵花', 'flower'],
    ['画个房子', 'house'],
    ['画一颗爱心', 'heart'],
    ['画个星星', 'star'],
    ['画一只小狗', 'dog'],
    ['画个太阳', 'sun'],
    ['用画图画一条鱼', 'fish']
  ];
  for (const [text, shape] of cases) {
    const plan = sketch.parseSketchCommand(text);
    assert.ok(plan, `expected a plan for: ${text}`);
    assert.strictEqual(plan.kind, 'draw', text);
    assert.strictEqual(plan.shape, shape, text);
    assert.ok(plan.label.length > 0, text);
  }
});

test('"打开画图" alone only opens the app', () => {
  assert.deepStrictEqual(sketch.parseSketchCommand('打开画图'), { kind: 'open' });
});

test('non-drawing commands are left to the desktop engine', () => {
  for (const text of ['打开计算器', '把当前窗口最大化', '你好', '']) {
    assert.strictEqual(sketch.parseSketchCommand(text), null, text);
  }
});

test('every shape has a usable stroke list inside 0..1', () => {
  const shapes = sketch.listShapes();
  assert.ok(shapes.length >= 15, 'shape library is too small');
  for (const { key } of shapes) {
    const { strokes } = sketch.buildStrokes(key);
    assert.ok(strokes.length > 0, `${key} has no strokes`);
    for (const stroke of strokes) {
      assert.ok(stroke.length >= 2, `${key} has a degenerate stroke`);
      for (const [x, y] of stroke) {
        assert.ok(x >= 0 && x <= 1, `${key} x out of range: ${x}`);
        assert.ok(y >= 0 && y <= 1, `${key} y out of range: ${y}`);
      }
    }
  }
});

test('duck sketch contains body, head, beak, eye, wing and legs', () => {
  const { strokes } = sketch.buildStrokes('duck');
  assert.ok(strokes.length >= 7, `expected a multi-part duck, got ${strokes.length} strokes`);
  const points = strokes.reduce((n, s) => n + s.length, 0);
  assert.ok(points > 120 && points < 420, `unexpected duck density: ${points}`);
});

test('generated script targets Paint and drives the left mouse button', () => {
  const { strokes } = sketch.buildStrokes('duck');
  const script = sketch.buildSketchScript(strokes);
  assert.match(script, /MSPaintApp/);
  assert.match(script, /mspaint\.exe/);
  assert.match(script, /mouse_event\(2/);
  assert.match(script, /mouse_event\(4/);
  assert.match(script, /DRAW_OK/);
  assert.match(script, /SetForegroundWindow/);
  const flatCount = strokes.reduce((n, s) => n + s.length, 0) * 2;
  assert.match(script, new RegExp(`\\$points = @\\([^)]{${Math.max(10, flatCount * 4)}}`));
});

test('point delay is clamped to a sane range', () => {
  const script = sketch.buildSketchScript([[[0.1, 0.2], [0.3, 0.4]]], { pointDelay: 0 });
  assert.match(script, /\$delay = 1\b/);
});

test('cleanTarget strips spoken filler around the object', () => {
  assert.strictEqual(sketch.cleanTarget('一个鸭子'), '鸭子');
  assert.strictEqual(sketch.cleanTarget('鸭子吧'), '鸭子');
  assert.strictEqual(sketch.cleanTarget('一朵花'), '花');
});
