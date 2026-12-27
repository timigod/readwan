import assert from 'node:assert/strict';
import test from 'node:test';
import { DOUBLE_TAP_ZOOM, FITTED, MAX_ZOOM, clampPose, framePanel, zoomAbout } from '../src/rules/camera.ts';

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
