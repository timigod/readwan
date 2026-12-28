import assert from 'node:assert/strict';
import test from 'node:test';
import { GestureRecogniser, commitsSwipe, inEdgeGutter, tapZone } from '../src/rules/gestures.ts';

const at = (x: number, y: number, t: number, id = 1) => ({ id, x, y, t });
const make = () => new GestureRecogniser(390);
const tap = (g: GestureRecogniser, x: number, t: number, y = 400) => {
  g.down(at(x, y, t));
  return g.up(at(x, y, t + 50));
};

test('the screen splits into thirds, with inert strips at both edges', () => {
  assert.deepEqual([0, 129, 130, 259, 260, 389].map((x) => tapZone(x, 390)), [
    'left',
    'left',
    'center',
    'center',
    'right',
    'right',
  ]);
  assert.deepEqual([0, 19, 20, 21, 369, 370, 389].map((x) => inEdgeGutter(x, 390)), [true, true, true, false, false, true, true]);
});

test('side taps are recognised at once', () => {
  assert.deepEqual(tap(make(), 50, 0), { kind: 'tap', zone: 'left', inInertEdgeGutter: false });
  assert.deepEqual(tap(make(), 340, 0), { kind: 'tap', zone: 'right', inInertEdgeGutter: false });
  assert.deepEqual(tap(make(), 5, 0), { kind: 'tap', zone: 'left', inInertEdgeGutter: true });
});

test('two quick side taps are two taps', () => {
  const g = make();
  tap(g, 50, 0);
  assert.equal(tap(g, 50, 100)?.kind, 'tap');
});

test('a centre tap waits to see if it is a double tap', () => {
  const g = make();
  assert.deepEqual(tap(g, 195, 0), { kind: 'centre_tap_pending' });
  assert.deepEqual(tap(g, 195, 250), { kind: 'double_tap', zone: 'center' });
  assert.deepEqual(tap(g, 195, 300), { kind: 'centre_tap_pending' }, 'a third tap starts again');
});

test('centre taps too far apart in time or place are not a double tap', () => {
  const late = make();
  tap(late, 195, 0);
  assert.deepEqual(tap(late, 195, 251), { kind: 'centre_tap_pending' });
  assert.deepEqual(tap(late, 195, 400), { kind: 'double_tap', zone: 'center' }, 'the later tap counts as a first');
  const far = make();
  tap(far, 195, 0, 400);
  assert.deepEqual(tap(far, 195, 100, 449), { kind: 'centre_tap_pending' });
  const near = make();
  tap(near, 166, 0, 400);
  assert.deepEqual(tap(near, 214, 100, 400), { kind: 'double_tap', zone: 'center' });
});

test('a long or wandering press is not a tap', () => {
  const press = (dx: number, dy: number, ms: number) => {
    const g = make();
    g.down(at(50, 400, 0));
    return g.up(at(50 + dx, 400 + dy, ms));
  };
  assert.equal(press(0, 0, 400)?.kind, 'tap');
  assert.equal(press(0, 0, 401), null);
  assert.equal(press(6, 8, 50)?.kind, 'tap');
  assert.equal(press(6, 9, 50), null);
});

test('a drag starts past the slop and keeps the axis it started on', () => {
  const g = make();
  g.down(at(200, 400, 0));
  assert.equal(g.active, true);
  assert.equal(g.move(at(206, 408, 10)), null);
  assert.deepEqual(g.move(at(212, 408, 20)), { kind: 'drag', axis: 'horizontal', dx: 12, dy: 8 });
  assert.deepEqual(g.move(at(212, 500, 30)), { kind: 'drag', axis: 'horizontal', dx: 0, dy: 92 });
  assert.deepEqual(g.up(at(232, 500, 40)), { kind: 'drag_end', axis: 'horizontal', totalX: 32, vx: 800, vy: 2500 });
  assert.equal(g.active, false);
  const v = make();
  v.down(at(200, 400, 0));
  assert.deepEqual(v.move(at(210, 420, 10)), { kind: 'drag', axis: 'vertical', dx: 10, dy: 20 });
  const even = make();
  even.down(at(200, 400, 0));
  assert.deepEqual(even.move(at(180, 420, 10)), { kind: 'drag', axis: 'horizontal', dx: -20, dy: 20 });
});

test('release speed comes from the last moments of the drag only', () => {
  const g = make();
  g.down(at(100, 400, 0));
  g.move(at(120, 400, 100));
  g.move(at(130, 410, 180));
  assert.deepEqual(g.up(at(140, 420, 200)), { kind: 'drag_end', axis: 'horizontal', totalX: 40, vx: 200, vy: 200 });
});

test('a drag held still before release has no speed', () => {
  const g = make();
  g.down(at(100, 400, 0));
  g.move(at(200, 400, 50));
  assert.deepEqual(g.up(at(200, 400, 210)), { kind: 'drag_end', axis: 'horizontal', totalX: 100, vx: 0, vy: 0 });
  const edge = make();
  edge.down(at(100, 400, 0));
  edge.move(at(180, 420, 0));
  assert.deepEqual(edge.up(at(180, 420, 160)), { kind: 'drag_end', axis: 'horizontal', totalX: 80, vx: 500, vy: 125 });
  const instant = make();
  instant.down(at(100, 400, 5));
  instant.move(at(180, 420, 5));
  assert.deepEqual(instant.up(at(180, 420, 5)), { kind: 'drag_end', axis: 'horizontal', totalX: 80, vx: 0, vy: 0 });
});

test('a drag that starts in the edge gutter is ignored, and the next one is not', () => {
  const g = make();
  g.down(at(5, 400, 0));
  assert.equal(g.move(at(100, 400, 20)), null);
  assert.equal(g.up(at(100, 400, 30)), null);
  g.down(at(200, 400, 40));
  assert.equal(g.move(at(240, 400, 60))?.kind, 'drag');
});

test('two fingers pinch about their midpoint and end once', () => {
  const g = make();
  g.down(at(100, 300, 0, 1));
  g.down(at(200, 300, 5, 2));
  assert.deepEqual(g.move(at(300, 300, 10, 2)), { kind: 'pinch', factor: 2, x: 200, y: 300, dx: 50, dy: 0 });
  assert.deepEqual(g.move(at(100, 340, 12, 1)), {
    kind: 'pinch',
    factor: Math.hypot(200, 40) / 200,
    x: 200,
    y: 320,
    dx: 0,
    dy: 20,
  });
  assert.equal(g.up(at(300, 300, 20, 2)), null);
  assert.equal(g.move(at(150, 340, 25, 1)), null, 'the finger left behind does not start a drag');
  assert.deepEqual(g.up(at(150, 340, 30, 1)), { kind: 'pinch_end' });
  assert.equal(tap(g, 50, 100)?.kind, 'tap', 'the next touch starts clean');
});

test('fingers on the same spot do not divide by zero', () => {
  const g = make();
  g.down(at(100, 300, 0, 1));
  g.down(at(100, 300, 5, 2));
  assert.equal((g.move(at(110, 300, 10, 2)) as { factor: number }).factor, 1);
  assert.equal((g.move(at(100, 300, 12, 2)) as { factor: number }).factor, 1);
});

test('pointers that never went down are ignored', () => {
  const g = make();
  assert.equal(g.move(at(1, 1, 0)), null);
  assert.equal(g.up(at(1, 1, 0)), null);
  assert.equal(g.cancel(1), null);
});

test('a cancelled drag reports once, when the last pointer goes', () => {
  const g = make();
  g.down(at(200, 400, 0));
  g.move(at(260, 400, 10));
  assert.deepEqual(g.cancel(1), { kind: 'cancelled' });
  g.down(at(100, 300, 0, 1));
  g.down(at(200, 300, 5, 2));
  assert.equal(g.cancel(2), null);
  assert.deepEqual(g.cancel(1), { kind: 'cancelled' });
});

test('zones follow the viewport when it changes', () => {
  const g = make();
  g.viewportW = 900;
  assert.deepEqual(tap(g, 280, 0), { kind: 'tap', zone: 'left', inInertEdgeGutter: false });
});

test('a swipe turns the page when far or fast enough, and never against its own flick', () => {
  assert.equal(commitsSwipe(98, 0, 390), true);
  assert.equal(commitsSwipe(97, 0, 390), false);
  assert.equal(commitsSwipe(-98, 0, 390), true);
  assert.equal(commitsSwipe(100, 0, 400), false, 'exactly a quarter is not enough');
  assert.equal(commitsSwipe(30, 500, 390), true);
  assert.equal(commitsSwipe(30, 440, 390), false);
  assert.equal(commitsSwipe(60, -2000, 390), false);
});
