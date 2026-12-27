import { encodePng } from './png.ts';
import { BLACK, PALETTE, WHITE, crop, cube, fillEllipse, fillRect, prng, raster, strokeRect } from './raster.ts';
import type { Rect } from './raster.ts';
import { comicInfo } from './manga.ts';
import { writeZip } from './zip.ts';

export const WEBTOON_CHAPTERS = 10;
const W = 1440;
const H = 24000;
/** Outer columns that hold nothing but the matte colour, so an edge sampler has one right answer. */
const MATTE_WIDTH = 48;
/** Every tile this size inside the matte columns holds high-contrast detail, so a flat tile means "not painted". */
const DETAIL_PITCH = 120;
const MATTES = [
  { ink: WHITE, hex: '#ffffff' },
  { ink: BLACK, hex: '#000000' },
  { ink: cube(0, 0, 1), hex: '#000033' },
];
/** Odd heights land on fractional CSS pixels at phone widths, which is what opens hairline seams. */
const SEGMENTS = [1999, 2001, 2003, 1997, 1993, 2007, 2011, 1989, 1987, 2013, 2017, 1983];
/** Two chapters ship a 20,000 px image that has not been sliced at all. */
const UNSLICED = [20000, 4000];

export function buildWebtoonChapter(chapter: number) {
  const rand = prng(50_000 + chapter);
  const r = raster(W, H, WHITE);
  const sections: { y0: number; y1: number; matte: string }[] = [];
  for (let y0 = 0, i = chapter; y0 < H; i++) {
    const y1 = H - y0 < 5000 ? H : y0 + 2400 + rand(1600);
    const matte = MATTES[i % MATTES.length]!;
    fillRect(r, [0, y0, W, y1 - y0], matte.ink);
    for (let y = y0 + 120; y + 900 < y1; y += 1000) {
      const inset = MATTE_WIDTH + 32 + rand(200);
      const box: Rect = [inset, y, W - inset - MATTE_WIDTH - 32 - rand(200), 700 + rand(180)];
      const base = cube(rand(6), rand(6), rand(6));
      const stripe = cube(rand(6), rand(6), rand(6));
      fillRect(r, box, (px, py) => ((px + py) % 64 < 20 ? stripe : base), 64);
      fillEllipse(r, [box[0] + rand(300), box[1] + 100, 420, 480], cube(rand(6), rand(6), rand(6)), box);
      strokeRect(r, box, 6, matte.ink === WHITE ? BLACK : WHITE);
    }
    sections.push({ y0, y1, matte: matte.hex });
    y0 = y1;
  }
  for (let y = 0; y < H; y += DETAIL_PITCH) {
    for (let x = MATTE_WIDTH + 16; x + 44 <= W - MATTE_WIDTH; x += DETAIL_PITCH) {
      fillRect(r, [x, y + 40, 40, 40], BLACK);
      fillRect(r, [x + 10, y + 50, 20, 20], WHITE);
      strokeRect(r, [x - 4, y + 36, 48, 48], 4, WHITE);
    }
  }
  const heights = chapter === 3 || chapter === 7 ? UNSLICED : SEGMENTS;
  let top = 0;
  const slices = heights.map((h, i) => {
    const slice = { name: `${String(i + 1).padStart(3, '0')}.png`, y: top, w: W, h };
    top += h;
    return slice;
  });
  const info = comicInfo({ Title: `Chapter ${chapter}`, Series: 'Synthetic Webtoon', Number: chapter, LanguageISO: 'ko', Manga: 'No', Format: 'Web' }, slices.length);
  const bytes = writeZip([
    { name: 'ComicInfo.xml', data: Buffer.from(info) },
    ...slices.map(({ name, y, h }) => ({ name, data: encodePng(crop(r, [0, y, W, h]), PALETTE) })),
  ]);
  return { bytes, golden: { chapter, slices, sections } };
}

export const webtoonGolden = (chapters: ReturnType<typeof buildWebtoonChapter>['golden'][]) => ({
  direction: 'ttb',
  stripSize: [W, H],
  matteWidth: MATTE_WIDTH,
  detailPitch: DETAIL_PITCH,
  chapters,
});
