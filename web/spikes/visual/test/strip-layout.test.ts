import assert from 'node:assert/strict';
import test from 'node:test';
import {
  anchorAt,
  layoutStrip,
  scrollForAnchor,
  sliceAt,
  stripPriority,
  visibleRange,
} from '../src/rules/strip-layout.ts';

test('boundaries round the running total, not each slice', () => {
  // Each slice is 33.4 device px: rounding one by one would give 33, 66, 99.
  const slices = [1, 2, 3].map(() => ({ w: 1000, h: 334 }));
  const layout = layoutStrip(slices, 50, 80, 2);
  assert.deepEqual(layout, { dpr: 2, widthPx: 100, leftPx: 30, boundaries: [0, 33, 67, 100] });
});

test('hundreds of awkward slices stay within half a pixel of the true height', () => {
  const slices = Array.from({ length: 700 }, (_, i) => ({ w: 1440, h: 1601 + ((i * 37) % 448) }));
  const { boundaries, widthPx } = layoutStrip(slices, 390, 390, 2.625);
  const exact = slices.reduce((sum, s) => sum + (s.h * widthPx) / s.w, 0);
  assert.ok(Math.abs((boundaries.at(-1) as number) - exact) <= 0.5);
  assert.ok(boundaries.every(Number.isInteger));
});

test('finds the slice under a point, clamped to the ends', () => {
  const b = [0, 100, 250, 400];
  assert.deepEqual([-5, 0, 99, 100, 249, 250, 399, 400, 999].map((y) => sliceAt(b, y)), [0, 0, 0, 1, 1, 2, 2, 2, 2]);
  assert.equal(sliceAt([0, 50], 20), 0);
});

test('the visible range leaves out a slice that starts exactly at the bottom edge', () => {
  const b = [0, 100, 250, 400];
  assert.deepEqual(visibleRange(b, 0, 100), [0, 0]);
  assert.deepEqual(visibleRange(b, 0, 101), [0, 1]);
  assert.deepEqual(visibleRange(b, 99, 200), [0, 2]);
});

test('loads what is on screen first, then ahead in the direction of travel', () => {
  assert.deepEqual(stripPriority([4, 5], 20, 'down', 3), [4, 5, 6, 7, 8, 3]);
  assert.deepEqual(stripPriority([4, 5], 20, 'up', 3), [4, 5, 3, 2, 1, 6]);
  assert.deepEqual(stripPriority([0, 1], 3, 'down', 3), [0, 1, 2]);
  assert.deepEqual(stripPriority([0, 1], 3, 'up', 2), [0, 1, 2]);
});

test('the anchor is the middle of the screen', () => {
  const b = [0, 100, 300];
  assert.deepEqual(anchorAt(b, 100, 100), { index: 1, fraction: 0.25 });
  assert.deepEqual(anchorAt(b, 0, 100), { index: 0, fraction: 0.5 });
  assert.deepEqual(anchorAt(b, 300, 100), { index: 1, fraction: 1 });
  assert.deepEqual(anchorAt(b, -200, 100), { index: 0, fraction: 0 });
});

test('an anchor survives a round trip and a change of size', () => {
  const b = [0, 1000, 3000, 6000];
  const anchor = anchorAt(b, 1700, 600);
  assert.equal(scrollForAnchor(b, anchor, 600), 1700);
  const doubled = b.map((y) => y * 2);
  assert.deepEqual(anchorAt(doubled, scrollForAnchor(doubled, anchor, 400), 400), anchor);
});

test('restoring an anchor never scrolls past either end', () => {
  const b = [0, 100, 300];
  assert.equal(scrollForAnchor(b, { index: 0, fraction: 0 }, 100), 0);
  assert.equal(scrollForAnchor(b, { index: 1, fraction: 1 }, 100), 200);
  assert.equal(scrollForAnchor(b, { index: 1, fraction: 1 }, 900), 0);
});
