import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { inflateSync } from 'node:zlib';
import { encodePng } from '../server/png.ts';
import { drawPage, webtoonGround } from '../src/fixtures/raster.ts';
import { buildManifest, type FixturePage } from '../src/fixtures/spec.ts';
import { confidentPanels } from '../src/rules/views.ts';

const manga = buildManifest('manga');
const comic = buildManifest('comic');
const webtoon = buildManifest('webtoon');

test('manga has 200 pages: 10% colour, 10% split over two files, uneven margins on the rest', () => {
  assert.equal(manga.pages.length, 200);
  assert.ok(manga.pages.every((p) => p.w === 1600 && p.h === 2400));
  assert.equal(manga.pages.filter((p) => !p.isGreyscale).length, 20);
  assert.equal(manga.pages.filter((p) => p.split).length, 20);
  manga.pages.forEach((p, i) => p.split === 'first' && assert.equal(manga.pages[i + 1]?.split, 'second'));
  const cropped = manga.pages.filter((p) => !p.split);
  assert.ok(cropped.every((p) => p.crop.x > 0 && p.crop.x + p.crop.w < 1));
  assert.ok(new Set(cropped.map((p) => p.crop.x)).size > 50);
});

test('the comic has 40 pages and 15% of them are too uncertain for Guided View', () => {
  assert.equal(comic.pages.length, 40);
  assert.equal(comic.pages.filter((p) => !confidentPanels(p.panels)).length, 6);
});

test('the webtoon has 50 chapters of at least 24,000 px, cut without gaps', () => {
  const heights = new Map<number, number>();
  for (const p of webtoon.pages) {
    assert.equal(p.w, 1440);
    assert.equal(p.chapterTop, heights.get(p.chapter) ?? 0);
    heights.set(p.chapter, p.chapterTop + p.h);
  }
  assert.equal(heights.size, 50);
  assert.ok([...heights.values()].every((h) => h >= 24000));
  assert.ok(webtoon.pages.every((p) => p.h <= 2048));
});

const GOLDEN = ['5bdd21f2481e504a', '2fca85b2af2681a8', '9f27e3ed8fdfb839'];
const digest = (manifest: typeof manga, i: number) =>
  createHash('sha256').update(drawPage(manifest, i).data).digest('hex').slice(0, 16);

test('every machine draws exactly the same pixels', () => {
  assert.deepEqual([digest(manga, 5), digest(comic, 6), digest(webtoon, 45)], GOLDEN);
});

test('split halves join up across the gutter', () => {
  const [first, second] = [drawPage(manga, 10), drawPage(manga, 11)];
  let jumps = 0;
  for (let y = 0; y < 2400; y++) {
    if (Math.abs((second.data[y * 1600 + 1599] as number) - (first.data[y * 1600] as number)) > 8) jumps++;
  }
  assert.ok(jumps < 40, `${jumps} rows do not match`);
});

test('slice edges carry the ground colour, black in black chapters', () => {
  const i = webtoon.pages.findIndex((p) => p.chapter === 3);
  const slice = webtoon.pages[i] as FixturePage;
  const img = drawPage(webtoon, i);
  assert.deepEqual([...img.data.subarray(0, 3)], [0, 0, 0]);
  assert.deepEqual(webtoonGround(3, slice.h), [0, 0, 0]);
  assert.deepEqual([...drawPage(webtoon, 0).data.subarray(0, 3)], [...webtoonGround(0, 0)]);
});

test('PNG output holds the same pixels', () => {
  const img = drawPage(manga, 5);
  const png = encodePng(img);
  assert.equal(png.readUInt32BE(16), 1600);
  assert.equal(png.readUInt32BE(20), 2400);
  const length = png.readUInt32BE(33);
  const rows = inflateSync(png.subarray(41, 41 + length));
  assert.deepEqual(rows.subarray(1, 1601), Buffer.from(img.data.subarray(0, 1600)));
});
