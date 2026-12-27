import assert from 'node:assert/strict';
import { test } from 'node:test';
import { findInkBox, intersect, planTiles, TILE_SIZE } from '../src/pdf-geometry.ts';

test('two boxes share what lies in both', () => {
  const a = { x: 0, y: 10, w: 100, h: 50 };
  assert.deepEqual(intersect(a, { x: 60, y: 0, w: 100, h: 30 }), { x: 60, y: 10, w: 40, h: 20 });
  assert.deepEqual(intersect({ x: 60, y: 0, w: 100, h: 30 }, a), { x: 60, y: 10, w: 40, h: 20 });
  assert.deepEqual(intersect(a, a), a);
  assert.equal(intersect(a, { x: 100, y: 10, w: 5, h: 5 }), null);
  assert.equal(intersect(a, { x: 0, y: 60, w: 5, h: 5 }), null);
});

test('tiles cover exactly what is visible', () => {
  const page = { w: 2500, h: 3000 };
  assert.deepEqual(planTiles(page, { x: 0, y: 0, w: 100, h: 100 }), [{ key: '0:0', x: 0, y: 0, w: 1024, h: 1024 }]);
  assert.deepEqual(planTiles(page, { x: 1000, y: 1000, w: 100, h: 100 }).map((t) => t.key), ['0:0', '1:0', '0:1', '1:1']);
  assert.deepEqual(planTiles(page, { x: 0, y: 0, w: TILE_SIZE, h: TILE_SIZE }).map((t) => t.key), ['0:0']);
  assert.deepEqual(planTiles(page, { x: 2400, y: 2900, w: 500, h: 500 }), [{ key: '2:2', x: 2048, y: 2048, w: 452, h: 952 }]);
  assert.deepEqual(planTiles(page, { x: -300, y: -300, w: 301, h: 301 }).map((t) => t.key), ['0:0']);
});

test('nothing visible needs no tiles', () => {
  assert.deepEqual(planTiles({ w: 100, h: 100 }, null), []);
  assert.deepEqual(planTiles({ w: 100, h: 100 }, { x: 0, y: 200, w: 50, h: 50 }), []);
});

const paper = [238, 226, 196];
function image(width: number, height: number, isInk: (x: number, y: number) => boolean, colors = { paper, ink: [70, 60, 50] }) {
  const data = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) data.set([...(isInk(x, y) ? colors.ink : colors.paper), 255], (y * width + x) * 4);
  }
  return { data, width, height };
}
const round = (box: object) => Object.fromEntries(Object.entries(box).map(([k, v]) => [k, Math.round(v * 1000) / 1000]));
const FULL = { x: 0, y: 0, w: 1, h: 1 };

test('the box surrounds the ink with a little room', () => {
  const box = findInkBox(image(200, 400, (x, y) => x >= 40 && x < 150 && y >= 100 && y < 320));
  assert.deepEqual(round(box), { x: 0.185, y: 0.235, w: 0.58, h: 0.58 });
});

test('each colour counts, in light and dark', () => {
  for (const ink of [[255, 0, 0], [0, 255, 0], [0, 0, 0]]) {
    const { x } = findInkBox(image(100, 100, (px) => px >= 30 && px < 60, { paper: [255, 255, 255], ink }));
    assert.equal(Math.round(x * 1000), 285, String(ink));
  }
  assert.equal(Math.round(findInkBox(image(100, 100, (px) => px >= 30 && px < 60, { paper: [0, 0, 0], ink: [255, 255, 255] })).x * 1000), 285);
});

test('faint marks are not ink, but a clear difference is', () => {
  const gray = (v: number) => [v, v, v];
  assert.deepEqual(findInkBox(image(100, 100, (x) => x >= 30 && x < 60, { paper: gray(200), ink: gray(153) })), FULL);
  assert.deepEqual(findInkBox(image(100, 100, (x) => x >= 30 && x < 60, { paper: gray(70), ink: gray(22) })), FULL);
  assert.notDeepEqual(findInkBox(image(100, 100, (x) => x >= 30 && x < 60, { paper: gray(200), ink: gray(150) })), FULL);
});

test('speckle does not count, a thin line does', () => {
  const text = (x: number, y: number) => x >= 300 && x < 700 && y >= 300 && y < 700;
  const expected = round(findInkBox(image(1000, 1000, text)));
  assert.deepEqual(round(findInkBox(image(1000, 1000, (x, y) => text(x, y) || (x === 50 && y < 53 && y >= 50)))), expected);
  // four dark pixels in a column of a thousand are exactly enough
  assert.equal(round(findInkBox(image(1000, 1000, (x, y) => text(x, y) || (x === 50 && y >= 400 && y < 404)))).x, 0.035);
});

test('an empty page, or one that is full to the edges, is not cropped', () => {
  assert.deepEqual(findInkBox(image(50, 50, () => false)), FULL);
  assert.deepEqual(findInkBox(image(100, 100, (x, y) => x > 1 && x < 98 && y > 1 && y < 98)), FULL);
});

test('a hairline alone is not enough to know what to crop', () => {
  // the row is full, but no column has enough; and the other way around
  assert.deepEqual(findInkBox(image(50, 1000, (_, y) => y === 500)), FULL);
  assert.deepEqual(findInkBox(image(1000, 50, (x) => x === 500)), FULL);
});

test('one generous margin is enough to crop', () => {
  assert.equal(round(findInkBox(image(100, 100, (x, y) => x >= 20 && y > 0))).w, 0.815);
  assert.equal(round(findInkBox(image(100, 100, (x, y) => x > 0 && y >= 20))).h, 0.815);
});

test('the box never leaves the page', () => {
  const { x, y, w, h } = findInkBox(image(100, 100, (px, py) => px < 50 && py < 50 && px + py > 0));
  assert.deepEqual([x, y], [0, 0]);
  assert.deepEqual(round({ w, h }), { w: 0.515, h: 0.515 });
  const far = findInkBox(image(100, 100, (px, py) => px >= 50 && py >= 50));
  assert.deepEqual(round(far), { x: 0.485, y: 0.485, w: 0.515, h: 0.515 });
});

test('ink against the left edge does not count for the row above it', () => {
  const { y, h } = findInkBox(image(100, 100, (px, py) => px < 60 && py >= 50 && py < 80));
  assert.deepEqual(round({ y, h }), { y: 0.485, h: 0.33 });
});

test('a buffer longer than the page is only read up to the page', () => {
  const page = image(100, 100, (x, y) => x >= 30 && x < 60 && y >= 30 && y < 60);
  const longer = image(100, 101, (x, y) => (x >= 30 && x < 60 && y >= 30 && y < 60) || y === 100);
  assert.deepEqual(findInkBox({ ...longer, height: 100 }), findInkBox(page));
});
