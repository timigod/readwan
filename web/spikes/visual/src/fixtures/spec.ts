/** Bump when any generated pixel or manifest field changes: it names the on-disk cache. */
export const FIXTURE_VERSION = 1;

/** Fractions of the page, 0..1, measured on the original uncropped image. */
export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface PanelSet {
  boxes: Rect[];
  confidence: number;
  orderConfidence: number;
}

export type Rgb = readonly [number, number, number];

export interface FixturePage {
  file: string;
  w: number;
  h: number;
  chapter: number;
  isGreyscale: boolean;
  crop: Rect;
  /** Half of one drawing scanned as two files; 'first' is read first. */
  split: 'first' | 'second' | null;
  panels: PanelSet | null;
  /** Webtoon slices only: where this slice starts in its chapter, in source pixels. */
  chapterTop: number;
}

export type FixtureId = 'manga' | 'comic' | 'webtoon';

export interface FixtureManifest {
  id: FixtureId;
  format: 'manga' | 'comic' | 'webtoon';
  direction: 'ltr' | 'rtl';
  pages: FixturePage[];
}

export type Random = () => number;

export function seeded(seed: number): Random {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const between = (r: Random, lo: number, hi: number): number => lo + Math.floor(r() * (hi - lo + 1));

const WHOLE: Rect = { x: 0, y: 0, w: 1, h: 1 };
const name = (id: FixtureId, i: number) => `${id}/${String(i).padStart(4, '0')}.png`;

export const MANGA = { count: 200, w: 1600, h: 2400, chapterPages: 20 };
export const COMIC = { count: 40, w: 1988, h: 3056 };
export const WEBTOON = { chapters: 50, w: 1440, minChapterH: 24000 };

/** 200 pages: each 20-page chapter opens with 2 colour pages and holds one drawing split over 2 pages. */
function manga(): FixtureManifest {
  const pages = Array.from({ length: MANGA.count }, (_, i): FixturePage => {
    const r = seeded(1000 + i);
    const place = i % MANGA.chapterPages;
    const split = place === 10 ? 'first' : place === 11 ? 'second' : null;
    const left = between(r, 30, 170);
    const top = between(r, 40, 190);
    const right = between(r, 30, 170);
    const bottom = between(r, 40, 190);
    return {
      file: name('manga', i),
      w: MANGA.w,
      h: MANGA.h,
      chapter: Math.floor(i / MANGA.chapterPages),
      isGreyscale: place >= 2,
      crop: split
        ? WHOLE
        : {
            x: left / MANGA.w,
            y: top / MANGA.h,
            w: (MANGA.w - left - right) / MANGA.w,
            h: (MANGA.h - top - bottom) / MANGA.h,
          },
      split,
      panels: null,
      chapterTop: 0,
    };
  });
  return { id: 'manga', format: 'manga', direction: 'rtl', pages };
}

/** Uneven rows of 1 to 3 panels, in left-to-right reading order. */
function gridPanels(r: Random): Rect[] {
  const margin = 0.035;
  const gap = 0.014;
  const rows = between(r, 3, 4);
  const weights = Array.from({ length: rows }, () => 0.8 + r() * 0.5);
  const totalWeight = weights.reduce((a, b) => a + b, 0);
  const usableH = 1 - margin * 2 - gap * (rows - 1);
  const boxes: Rect[] = [];
  let y = margin;
  for (const weight of weights) {
    const h = (usableH * weight) / totalWeight;
    const cols = between(r, 1, 3);
    const w = (1 - margin * 2 - gap * (cols - 1)) / cols;
    for (let c = 0; c < cols; c++) boxes.push({ x: margin + c * (w + gap), y, w, h });
    y += h + gap;
  }
  return boxes;
}

/** 40 colour pages; 6 of them (15%) have overlapping, badly detected panels. */
function comic(): FixtureManifest {
  const pages = Array.from({ length: COMIC.count }, (_, i): FixturePage => {
    const r = seeded(5000 + i);
    const irregular = i % 7 === 6 || i === 39;
    const boxes = irregular
      ? Array.from({ length: 5 }, () => ({ x: r() * 0.5, y: r() * 0.6, w: 0.3 + r() * 0.2, h: 0.2 + r() * 0.2 }))
      : gridPanels(r);
    return {
      file: name('comic', i),
      w: COMIC.w,
      h: COMIC.h,
      chapter: 0,
      isGreyscale: false,
      crop: WHOLE,
      split: null,
      panels: {
        boxes,
        confidence: irregular ? 0.35 + r() * 0.3 : 0.9 + r() * 0.09,
        orderConfidence: irregular ? 0.3 + r() * 0.3 : 0.88 + r() * 0.11,
      },
      chapterTop: 0,
    };
  });
  return { id: 'comic', format: 'comic', direction: 'ltr', pages };
}

/** 50 chapters of 24,000 px or taller, cut into slices with deliberately awkward heights. */
function webtoon(): FixtureManifest {
  const pages: FixturePage[] = [];
  for (let chapter = 0; chapter < WEBTOON.chapters; chapter++) {
    const r = seeded(9000 + chapter);
    const height = webtoonChapterHeight(chapter);
    for (let top = 0; top < height; ) {
      const h = Math.min(height - top, between(r, 1601, 2048));
      pages.push({
        file: name('webtoon', pages.length),
        w: WEBTOON.w,
        h,
        chapter,
        isGreyscale: false,
        crop: WHOLE,
        split: null,
        panels: null,
        chapterTop: top,
      });
      top += h;
    }
  }
  return { id: 'webtoon', format: 'webtoon', direction: 'ltr', pages };
}

export const webtoonChapterHeight = (chapter: number): number => WEBTOON.minChapterH + ((chapter * 977) % 7001);
export const isBlackChapter = (chapter: number): boolean => chapter % 5 === 3;

export function buildManifest(id: FixtureId): FixtureManifest {
  if (id === 'manga') return manga();
  return id === 'comic' ? comic() : webtoon();
}
