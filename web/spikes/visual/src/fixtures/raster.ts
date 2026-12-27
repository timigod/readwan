import {
  COMIC,
  MANGA,
  WEBTOON,
  between,
  isBlackChapter,
  seeded,
  webtoonChapterHeight,
  type FixtureManifest,
  type FixturePage,
  type Random,
  type Rect,
  type Rgb,
} from './spec.ts';

/** 8-bit pixels, grey (1 channel) or RGB (3), drawn with integer maths so every machine makes the same bytes. */
export class Raster {
  readonly w: number;
  readonly h: number;
  readonly channels: 1 | 3;
  readonly data: Uint8Array;

  constructor(w: number, h: number, channels: 1 | 3) {
    this.w = w;
    this.h = h;
    this.channels = channels;
    this.data = new Uint8Array(w * h * channels);
  }

  rect(x: number, y: number, w: number, h: number, c: Rgb): void {
    const x0 = Math.max(0, Math.round(x));
    const y0 = Math.max(0, Math.round(y));
    const x1 = Math.min(this.w, Math.round(x + w));
    const y1 = Math.min(this.h, Math.round(y + h));
    if (x1 <= x0 || y1 <= y0) return;
    const n = this.channels;
    const stride = this.w * n;
    const start = y0 * stride + x0 * n;
    const len = (x1 - x0) * n;
    if (n === 1 || (c[0] === c[1] && c[1] === c[2])) this.data.fill(c[0], start, start + len);
    else for (let i = start; i < start + len; i += 3) this.data.set(c, i);
    if (x0 === 0 && x1 === this.w) {
      // Full-width rows are contiguous, so grow the filled block by doubling.
      const end = y1 * stride;
      for (let filled = len; start + filled < end; filled *= 2) {
        this.data.copyWithin(start + filled, start, Math.min(start + filled, end - filled));
      }
      return;
    }
    for (let y2 = y0 + 1; y2 < y1; y2++) this.data.copyWithin(y2 * stride + x0 * n, start, start + len);
  }

  frame(x: number, y: number, w: number, h: number, t: number, c: Rgb): void {
    this.rect(x, y, w, t, c);
    this.rect(x, y + h - t, w, t, c);
    this.rect(x, y, t, h, c);
    this.rect(x + w - t, y, t, h, c);
  }

  disc(cx: number, cy: number, radius: number, c: Rgb): void {
    const y0 = Math.max(0, Math.ceil(cy - radius));
    const y1 = Math.min(this.h - 1, Math.floor(cy + radius));
    for (let y = y0; y <= y1; y++) {
      const half = Math.sqrt(radius * radius - (y - cy) ** 2);
      this.rect(cx - half, y, half * 2, 1, c);
    }
  }

  /** Halftone dots: the high-frequency pattern that shows up bad scaling as moire. */
  tone(x: number, y: number, w: number, h: number, pitch: number, dot: number, c: Rgb): void {
    for (let row = 0; row * pitch < h; row++) {
      const shift = row % 2 ? pitch / 2 : 0;
      for (let col = 0; col * pitch + shift < w; col++) this.rect(x + col * pitch + shift, y + row * pitch, dot, dot, c);
    }
  }
}

const BLACK: Rgb = [16, 16, 16];
const WHITE: Rgb = [255, 255, 255];
const hue = (r: Random): Rgb => [between(r, 40, 235), between(r, 40, 235), between(r, 40, 235)];
const grey = (v: number): Rgb => [v, v, v];

/** One panel's drawing: ground, tone, figures and a speech bubble. Everything stays inside the box. */
function scene(img: Raster, r: Random, x: number, y: number, w: number, h: number, colour: boolean): void {
  const ink = (): Rgb => (colour ? hue(r) : grey(between(r, 30, 200)));
  img.rect(x, y, w, h, colour ? hue(r) : grey(between(r, 215, 250)));
  img.tone(x, y + h * 0.55, w, h * 0.45, 12, 5, colour ? hue(r) : grey(90));
  for (let i = 0; i < 4; i++) {
    const radius = Math.min(w, h) * (0.06 + r() * 0.12);
    img.disc(x + radius + r() * (w - radius * 2), y + radius + r() * (h - radius * 2), radius, ink());
  }
  for (let i = 0; i < 14; i++) img.rect(x + r() * w * 0.8, y + r() * h, w * 0.2 * r(), between(r, 2, 5), BLACK);
  const radius = Math.min(w, h) * 0.16;
  const cx = x + radius * 1.5 + r() * (w - radius * 3);
  const cy = y + radius * 1.4;
  img.disc(cx, cy, radius + 4, BLACK);
  img.disc(cx, cy, radius, WHITE);
  for (let line = -2; line <= 2; line++) {
    img.rect(cx - radius * 0.6, cy + line * radius * 0.24, radius * (0.8 + r() * 0.4), Math.max(3, radius * 0.07), BLACK);
  }
  img.frame(x, y, w, h, 6, BLACK);
}

function mangaPage(page: FixturePage, index: number): Raster {
  const img = new Raster(page.w, page.h, page.isGreyscale ? 1 : 3);
  if (page.split) {
    // Right-to-left: the first file is the right half of the drawing.
    const first = page.split === 'first' ? index : index - 1;
    const shift = page.split === 'first' ? -MANGA.w : 0;
    const r = seeded(20000 + first);
    img.rect(0, 0, page.w, page.h, grey(236));
    for (let i = 0; i < 26; i++) {
      img.disc(shift + r() * MANGA.w * 2, r() * MANGA.h, between(r, 60, 420), grey(between(r, 20, 230)));
    }
    for (let i = 0; i < 60; i++) img.rect(shift, r() * MANGA.h, MANGA.w * 2, between(r, 2, 9), BLACK);
    return img;
  }
  const r = seeded(20000 + index);
  img.rect(0, 0, page.w, page.h, grey(252));
  // Scanner dust in the margins: must not fool a crop detector, must vanish when cropped.
  for (let i = 0; i < 40; i++) img.rect(r() * page.w, r() < 0.5 ? r() * 38 : page.h - r() * 38, 2, 2, grey(190));
  const art = pixels(page.crop, page.w, page.h);
  const rows = between(r, 3, 4);
  const gap = 22;
  const rowH = (art.h - gap * (rows - 1)) / rows;
  for (let row = 0; row < rows; row++) {
    const cols = between(r, 1, 3);
    const colW = (art.w - gap * (cols - 1)) / cols;
    for (let col = 0; col < cols; col++) {
      scene(img, r, art.x + col * (colW + gap), art.y + row * (rowH + gap), colW, rowH, !page.isGreyscale);
    }
  }
  return img;
}

function comicPage(page: FixturePage, index: number): Raster {
  const img = new Raster(COMIC.w, COMIC.h, 3);
  const r = seeded(30000 + index);
  img.rect(0, 0, page.w, page.h, [246, 240, 226]);
  for (const box of page.panels?.boxes ?? []) {
    const p = pixels(box, page.w, page.h);
    scene(img, r, p.x, p.y, p.w, p.h, true);
  }
  return img;
}

/** The colour of a webtoon's page edges at a height, which the reader's side matte has to match. */
export function webtoonGround(chapter: number, y: number): Rgb {
  if (isBlackChapter(chapter)) return [0, 0, 0];
  const r = seeded(40000 + chapter);
  const a = [between(r, 150, 250), between(r, 150, 250), between(r, 150, 250)];
  const b = [between(r, 150, 250), between(r, 150, 250), between(r, 150, 250)];
  const t = y / webtoonChapterHeight(chapter);
  const mix = (i: number) => Math.round((a[i] as number) * (1 - t) + (b[i] as number) * t);
  return [mix(0), mix(1), mix(2)];
}

function webtoonSlice(page: FixturePage): Raster {
  const img = new Raster(page.w, page.h, 3);
  const top = page.chapterTop;
  const band = 64;
  for (let y = Math.floor(top / band) * band; y < top + page.h; y += band) {
    img.rect(0, y - top, page.w, band, webtoonGround(page.chapter, y));
  }
  // Shapes are placed in chapter space, so drawings run straight across slice cuts.
  const r = seeded(50000 + page.chapter);
  const height = webtoonChapterHeight(page.chapter);
  for (let y = 200; y < height - 1000; y += between(r, 700, 1300)) {
    const x = between(r, 90, 300);
    const w = WEBTOON.w - x - between(r, 90, 300);
    const h = between(r, 420, 900);
    const fill = hue(r);
    const discs = Array.from({ length: 5 }, () => ({
      cx: x + 130 + r() * (w - 260),
      cy: y + 130 + r() * (h - 260),
      radius: between(r, 40, 125),
      c: hue(r),
    }));
    if (y + h < top || y > top + page.h) continue;
    img.rect(x, y - top, w, h, fill);
    for (const d of discs) img.disc(d.cx, d.cy - top, d.radius, d.c);
    img.frame(x, y - top, w, h, 8, BLACK);
  }
  return img;
}

const pixels = (r: Rect, w: number, h: number): Rect => ({ x: r.x * w, y: r.y * h, w: r.w * w, h: r.h * h });

export function drawPage(manifest: FixtureManifest, index: number): Raster {
  const page = manifest.pages[index] as FixturePage;
  if (manifest.id === 'manga') return mangaPage(page, index);
  return manifest.id === 'comic' ? comicPage(page, index) : webtoonSlice(page);
}
