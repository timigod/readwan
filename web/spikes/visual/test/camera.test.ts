import assert from 'node:assert/strict';
import test from 'node:test';
import {
  DOUBLE_TAP_ZOOM,
  FITTED,
  MAX_ZOOM,
  clampPose,
  detailScale,
  detailTier,
  framePanel,
  pixelSource,
  zoomAbout,
} from '../src/rules/camera.ts';

const page = { x: -200, y: -300, w: 400, h: 600 };

test('a fitted page stays centred', () => {
  assert.deepEqual(clampPose({ x: 50, y: 70, z: 1 }, page, 400, 800), FITTED);
  assert.deepEqual(FITTED, { x: 0, y: 0, z: 1 });
});

test('zoom stays between fitted and the maximum', () => {
  assert.equal(clampPose({ x: 0, y: 0, z: 0.2 }, page, 400, 800).z, 1);
  assert.equal(clampPose({ x: 0, y: 0, z: 99 }, page, 400, 800).z, MAX_ZOOM);
  assert.equal(MAX_ZOOM, 6);
  assert.equal(DOUBLE_TAP_ZOOM, 2.5);
});

test('panning stops at each edge of the page', () => {
  // At 2x, a 400 x 800 viewport shows 200 x 400 of the page.
  assert.deepEqual(clampPose({ x: -999, y: -999, z: 2 }, page, 400, 800), { x: -100, y: -100, z: 2 });
  assert.deepEqual(clampPose({ x: 999, y: 999, z: 2 }, page, 400, 800), { x: 100, y: 100, z: 2 });
  assert.deepEqual(clampPose({ x: 30, y: -40, z: 2 }, page, 400, 800), { x: 30, y: -40, z: 2 });
});

test('an axis smaller than the viewport centres on the content, wherever that is', () => {
  const off = { x: 10, y: 20, w: 100, h: 40 };
  assert.deepEqual(clampPose({ x: 0, y: 0, z: 1 }, off, 100, 100), { x: 60, y: 40, z: 1 });
});

test('zooming keeps the point under the fingers still', () => {
  const from = { x: 12, y: -8, z: 1.5 };
  const to = zoomAbout(from, 4, 90, -60);
  const under = (p: typeof from) => [p.x + 90 / p.z, p.y - 60 / p.z];
  under(to).forEach((v, i) => assert.ok(Math.abs(v - (under(from)[i] as number)) < 1e-9));
  assert.equal(to.z, 4);
});

test('frames a panel with a small margin, on a cropped page', () => {
  const placed = { rect: { x: -100, y: -200, w: 200, h: 400 }, source: { x: 0.1, y: 0.2, w: 0.5, h: 0.8 } };
  // The page is 400 x 500 in view space, so this panel is 100 x 100 with its corner at (-60, -150).
  const pose = framePanel({ x: 0.2, y: 0.3, w: 0.25, h: 0.2 }, placed, 300, 400);
  assert.ok(Math.abs(pose.x - -10) < 1e-9);
  assert.ok(Math.abs(pose.y - -100) < 1e-9);
  assert.ok(Math.abs(pose.z - 3 * 0.94) < 1e-9);
  const tall = framePanel({ x: 0.2, y: 0.3, w: 0.25, h: 0.4 }, placed, 300, 400);
  assert.ok(Math.abs(tall.z - 2 * 0.94) < 1e-9);
});

test('a panel never zooms out past fitted or in past the maximum', () => {
  const placed = { rect: { x: -100, y: -100, w: 200, h: 200 }, source: { x: 0, y: 0, w: 1, h: 1 } };
  assert.equal(framePanel({ x: 0, y: 0, w: 1, h: 1 }, placed, 200, 200).z, 1);
  assert.equal(framePanel({ x: 0, y: 0, w: 0.01, h: 0.01 }, placed, 200, 200).z, 6);
});

test('the sharpness asked for follows the zoom', () => {
  assert.deepEqual([1, 1.05, 1.06, 2.5, 2.51, 6].map(detailTier), ['fit', 'fit', 'zoom', 'zoom', 'source', 'source']);
});

test('a fitted page is decoded at screen size, never enlarged', () => {
  assert.equal(detailScale('fit', 0.4, 9), 0.4);
  assert.equal(detailScale('fit', 1.05, 9), 1);
  assert.equal(detailScale('fit', 0.4, 0.3), 0.3);
});

test('a double-tapped page is decoded at the pixels it covers, if that barely enlarges it', () => {
  assert.equal(detailScale('zoom', 0.25, 9), 0.625);
  assert.equal(detailScale('zoom', 0.44, 9), 1.1);
  assert.equal(detailScale('zoom', 0.441, 9), 1);
  assert.equal(detailScale('zoom', 0.36, 0.5), 0.5);
  assert.equal(detailScale('zoom', 0.45, 0.5), 0.5);
});

test('deeper zoom uses the published size', () => {
  assert.equal(detailScale('source', 0.2, 9), 1);
  assert.equal(detailScale('source', 0.2, 0.5), 0.5);
});

test('an image decoded for its size is taken pixel for pixel', () => {
  const crop = { x: 0.1046, y: 0.0523, w: 0.8, h: 0.9 };
  assert.deepEqual(pixelSource(crop, 1000, 2000, 801, 1799), { x: 105, y: 105, w: 801, h: 1799 });
});

test('a pixel-for-pixel copy never reads past the image', () => {
  const corner = { x: 0.5, y: 0.5, w: 0.5, h: 0.5 };
  assert.deepEqual(pixelSource(corner, 100, 200, 51, 101), { x: 49, y: 99, w: 51, h: 101 });
  const nearlyWhole = { x: 0.0078125, y: 0.00390625, w: 0.9921875, h: 0.99609375 };
  assert.deepEqual(pixelSource(nearlyWhole, 100, 200, 100, 200), { x: 0, y: 0, w: 100, h: 200 });
  const whole = { x: 0, y: 0, w: 1, h: 1 };
  assert.deepEqual(pixelSource(whole, 100, 200, 100, 200), { x: 0, y: 0, w: 100, h: 200 });
  assert.deepEqual(pixelSource(whole, 100, 200, 101, 200), { x: 0, y: 0, w: 100, h: 200 });
  assert.deepEqual(pixelSource(whole, 100, 200, 100, 201), { x: 0, y: 0, w: 100, h: 200 });
});

test('an image of another size is resampled whole', () => {
  const half = { x: 0.125, y: 0.0625, w: 0.5, h: 0.5 };
  const asIs = { x: 12.5, y: 12.5, w: 50, h: 100 };
  assert.deepEqual(pixelSource(half, 100, 200, 51.5, 100), asIs);
  assert.deepEqual(pixelSource(half, 100, 200, 48.5, 100), asIs);
  assert.deepEqual(pixelSource(half, 100, 200, 50, 101.5), asIs);
  assert.deepEqual(pixelSource(half, 100, 200, 50, 98.5), asIs);
});
