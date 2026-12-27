import test from 'node:test';
import assert from 'node:assert/strict';
import { blankTileShare, countWhiteFlashes, cumulativeLayoutShift, firstVisibleMs, isNewPicture, median, tiles, whiteShare } from './lib/metrics.ts';
import type { Frame } from './lib/metrics.ts';

/** 4x4 px tiles: 'P' picture (0/200 checks), 'Q' another picture, '.' black, '#' white, 'g' mid-grey. */
const TILE = 4;
function frame(t: number, ...rows: string[]): Frame {
  const w = rows[0]!.length * TILE;
  const h = rows.length * TILE;
  const luma = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const kind = rows[Math.floor(y / TILE)]![Math.floor(x / TILE)]!;
      const odd = (x + y) % 2;
      luma[y * w + x] = { P: odd * 200, Q: 60 + odd * 60, '.': 0, '#': 255, g: 100 }[kind]!;
    }
  }
  return { t, w, h, luma };
}

test('tiles measure contrast and mean, and drop partial tiles', () => {
  assert.deepEqual(tiles(frame(0, 'P#', '.g'), TILE), [
    [{ contrast: 200, mean: 100 }, { contrast: 0, mean: 255 }],
    [{ contrast: 0, mean: 0 }, { contrast: 0, mean: 100 }],
  ]);
  assert.deepEqual([tiles(frame(0, 'PP', 'PP'), 5).length, tiles(frame(0, 'PP', 'PP'), 5)[0]!.length], [1, 1]);
});

test('white share counts pixels from the white threshold up', () => {
  assert.equal(whiteShare(frame(0, '#.', '..')), 0.25);
  assert.equal(whiteShare({ t: 0, w: 4, h: 1, luma: Uint8Array.of(229, 230, 231, 0) }), 0.5);
});

test('first visible page is the first frame after opening that shows most of the final picture', () => {
  const done = 'PPPPP';
  const frames = [frame(90, 'QQQQQ'), frame(110, '.....'), frame(120, 'PPP..'), frame(150, 'PPPP.'), frame(200, done)];
  assert.equal(firstVisibleMs(frames, 100, TILE), 50);
  assert.equal(firstVisibleMs([frame(90, done), frame(200, done)], 90, TILE), 0, 'a frame at the opening instant counts');
  assert.equal(firstVisibleMs([frame(110, '.....'), frame(130, '#####')], 100, TILE), null, 'a plain page is not a picture');
});

test('a start page that never gives way to the book is not a first page', () => {
  assert.equal(firstVisibleMs([frame(90, 'QQQ..'), frame(110, 'QQQ..')], 100, TILE), null);
  assert.equal(firstVisibleMs([frame(80, '.....'), frame(90, 'QQQ..'), frame(110, 'QQQ..')], 100, TILE), null, 'the latest screen before opening counts');
  assert.equal(firstVisibleMs([frame(100, 'QQQ..'), frame(110, 'PPP..')], 100, TILE), 10);
  assert.equal(firstVisibleMs([frame(80, 'PPP..'), frame(90, '.....'), frame(110, 'PPP..')], 100, TILE), 10, 'an earlier showing is ignored');
});

test('a new picture is one that was not on screen before', () => {
  assert.equal(isNewPicture(frame(1, 'PPPPP'), frame(0, 'QQQ..'), TILE), true);
  assert.equal(isNewPicture(frame(1, 'QQQ..'), frame(0, 'QQQ..'), TILE), false);
  assert.equal(isNewPicture(frame(1, '#####'), frame(0, '.....'), TILE), false);
});

test('blank tiles in the final page do not count towards visibility, and a different picture does not match', () => {
  assert.equal(firstVisibleMs([frame(110, '......'), frame(120, 'P.....')], 100, TILE), 20);
  assert.equal(firstVisibleMs([frame(110, 'QQQQQ'), frame(140, 'PPPPP')], 100, TILE), 40);
  const pixel = (t: number, a: number, b: number): Frame => ({ t, w: 2, h: 2, luma: Uint8Array.of(a, b, a, b) });
  assert.equal(firstVisibleMs([pixel(110, 80, 120), pixel(120, 0, 200)], 100, 2), 20, 'same mean, different contrast');
  assert.equal(firstVisibleMs([pixel(110, 0, 160), pixel(120, 0, 200)], 100, 2), 20, 'mean differs by 20');
  assert.equal(firstVisibleMs([pixel(110, 0, 180), pixel(120, 0, 200)], 100, 2), 20, 'mean differs by exactly 10');
  assert.equal(firstVisibleMs([pixel(110, 0, 182), pixel(120, 0, 200)], 100, 2), 10, 'mean differs by 9');
  assert.equal(firstVisibleMs([pixel(110, 80, 160), pixel(120, 60, 180)], 100, 2), 20, 'contrast differs by exactly 40');
  assert.equal(firstVisibleMs([pixel(110, 80, 161), pixel(120, 60, 180)], 100, 2), 10, 'contrast differs by 39');
  assert.equal(firstVisibleMs([pixel(110, 0, 24)], 100, 2), 10, 'contrast of 24 is a picture');
  assert.equal(firstVisibleMs([pixel(110, 0, 23)], 100, 2), null, 'contrast of 23 is not');
});

test('a white frame between dark pages is a flash', () => {
  const frames = [frame(0, 'P....'), frame(12, '#####'), frame(15, '##...'), frame(20, '.P...')];
  assert.deepEqual(countWhiteFlashes(frames, [10]), { turnsObserved: 1, whiteFrames: 2, turnsWithFlash: 1 });
});

test('a flash needs clearly more white than both settled ends', () => {
  const result = (...frames: Frame[]) => countWhiteFlashes(frames, [10]).whiteFrames;
  assert.equal(result(frame(0, 'P....'), frame(12, '#....'), frame(20, '.P...')), 0, 'exactly 20% more is allowed');
  assert.equal(result(frame(0, 'P####'), frame(12, '#####'), frame(20, '.P...')), 0, 'white page left behind');
  assert.equal(result(frame(0, 'P....'), frame(12, '#####'), frame(20, '.####')), 0, 'white page arrived at');
});

test('turns are judged separately, each against the page it left', () => {
  const frames = [frame(0, 'P....'), frame(10, '#####'), frame(19, '.P...'), frame(20, '..P..'), frame(31, '#####'), frame(35, '#####'), frame(39, 'P....')];
  assert.deepEqual(countWhiteFlashes(frames, [10, 20, 30]), { turnsObserved: 3, whiteFrames: 3, turnsWithFlash: 2 });
});

test('a turn that shows nothing new is not observed', () => {
  assert.deepEqual(countWhiteFlashes([frame(0, 'P....')], [10]), { turnsObserved: 0, whiteFrames: 0, turnsWithFlash: 0 });
  assert.deepEqual(countWhiteFlashes([frame(0, 'P....'), frame(12, '#####'), frame(20, 'P....')], [10]), { turnsObserved: 0, whiteFrames: 0, turnsWithFlash: 0 });
  const dot = (t: number, v: number): Frame => ({ t, w: 2, h: 1, luma: Uint8Array.of(0, v) });
  assert.equal(countWhiteFlashes([dot(0, 0), dot(12, 23)], [10]).turnsObserved, 0, 'compression noise');
  assert.equal(countWhiteFlashes([dot(0, 0), dot(12, 24)], [10]).turnsObserved, 1);
});

test('blank share counts flat tiles in the strip columns only', () => {
  const settled = frame(0, '.PP.', '.PP.');
  assert.equal(blankTileShare([frame(1, '.PP.', '.P#.'), frame(2, '.PP.', '.PP.')], settled, TILE), 1 / 8);
  assert.equal(blankTileShare([frame(1, '.gg.', '.##.')], settled, TILE), 1);
  assert.equal(blankTileShare([frame(1, '....', '####')], frame(0, '....', '....'), TILE), null);
});

test('a half-painted resting frame does not hide the strip', () => {
  const half = frame(0, '.PP.', '....');
  assert.equal(blankTileShare([frame(1, '.PP.', '.PP.'), frame(2, '.P..', '.PP.')], half, TILE), 1 / 8);
  assert.equal(blankTileShare([frame(1, 'PP', '..')], frame(0, 'P.', 'P.'), TILE), 0.5, 'on a tie the resting frame decides');
});

test('a column belongs to the strip when at least 80% of its settled tiles have detail', () => {
  const four = frame(0, 'P', 'P', 'P', 'P', '.');
  const three = frame(0, 'P', 'P', 'P', '.', '.');
  assert.equal(blankTileShare([four], four, TILE), 0.2);
  assert.equal(blankTileShare([three], three, TILE), null);
  const edge = (v: number): Frame => ({ t: 0, w: 2, h: 1, luma: Uint8Array.of(0, v) });
  const square = (v: number): Frame => ({ t: 0, w: 2, h: 2, luma: Uint8Array.of(0, v, 0, v) });
  assert.equal(tiles(edge(24), 2).length, 0);
  assert.equal(blankTileShare([square(24)], square(24), 2), 0);
  assert.equal(blankTileShare([square(23)], square(24), 2), 1);
  assert.equal(blankTileShare([square(23)], square(23), 2), null);
});

test('layout shift sums within a session and reports the worst one', () => {
  assert.equal(cumulativeLayoutShift([]), 0);
  assert.equal(cumulativeLayoutShift([{ t: 0, value: 0.25 }, { t: 999, value: 0.25 }]), 0.5);
  assert.equal(cumulativeLayoutShift([{ t: 0, value: 0.25 }, { t: 1000, value: 0.25 }]), 0.25, 'a 1 s gap starts a new session');
  assert.equal(cumulativeLayoutShift([{ t: 0, value: 0.5 }, { t: 2000, value: 0.25 }]), 0.5, 'worst, not latest');
  const steady = Array.from({ length: 7 }, (_, i) => ({ t: 600 + i * 900, value: 1 }));
  assert.equal(cumulativeLayoutShift(steady), 6, 'a session lasts under 5 s');
  assert.equal(cumulativeLayoutShift([0, 900, 1800, 2700, 3600, 4500, 5000].map((t) => ({ t, value: 1 }))), 6, 'the shift at 5 s starts the next session');
  assert.equal(cumulativeLayoutShift([0, 900, 1800, 2700, 3600, 4500, 5000, 5900, 6800, 7700, 8600, 9500, 9999].map((t) => ({ t, value: 1 }))), 7, 'the window is measured from the new session');
});

test('median', () => {
  assert.equal(median([30, 1, 200]), 30);
  assert.equal(median([4, 1, 2, 100]), 3);
});
