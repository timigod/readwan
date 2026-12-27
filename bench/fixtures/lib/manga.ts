import { encodePng } from './png.ts';
import { BLACK, PALETTE, WHITE, YELLOWED, crop, cube, fillEllipse, fillRect, gridPanels, prng, raster, strokeRect } from './raster.ts';
import type { Rand, Rect } from './raster.ts';
import type { Raster } from './png.ts';
import { writeZip } from './zip.ts';
import type { ZipEntry } from './zip.ts';

const W = 1200;
const H = 1800;
const PAGES = 200;
/** Luminance below this is ink; scanner dust sits above it. */
const INK = 200;
const DUST = 232;
/** Reading-order page numbers: the first of a pair is the right-hand half. Both parities occur on purpose. */
const SPREADS = [[24, 25], [57, 58], [92, 93], [133, 134], [176, 177]] as const;
/** Neighbouring full-bleed pages that are NOT one picture; a joiner that only looks for bleed gets these wrong. */
const DECOYS = [[115, 116], [164, 165]] as const;

export interface MangaPage {
  name: string;
  tone: 'mono' | 'colour' | 'yellowed';
  /** Bounding box of all ink: the tightest crop that loses nothing. */
  crop: Rect;
  /** Right-to-left reading order; empty on full-bleed art. */
  panels: Rect[];
}

export const comicInfo = (fields: Record<string, string | number>, pages: number): string =>
  `<?xml version="1.0" encoding="utf-8"?>\n<ComicInfo>\n${Object.entries({ ...fields, PageCount: pages })
    .map(([key, value]) => `  <${key}>${value}</${key}>\n`)
    .join('')}  <Pages>\n${Array.from({ length: pages }, (_, i) => `    <Page Image="${i}"${i === 0 ? ' Type="FrontCover"' : ''}/>\n`).join('')}  </Pages>\n</ComicInfo>\n`;

/** Screentone, solid blacks, a figure, a balloon and lettering inside one panel. */
function drawPanel(r: Raster, box: Rect, rand: Rand, colour: boolean): void {
  const [x, y, w, h] = box;
  const white = colour ? WHITE : 255;
  const black = colour ? BLACK : 0;
  const hue = () => cube(rand(6), rand(6), rand(6));
  const pitch = 6 + rand(4);
  const base = colour ? hue() : 200 + rand(40);
  const dot = colour ? hue() : 90 + rand(60);
  fillRect(r, box, (px, py) => (px % pitch < 2 && py % pitch < 2 ? dot : base), pitch);
  fillRect(r, [x, y + h - Math.floor(h / 4), w, Math.floor(h / 4)], colour ? hue() : 40 + rand(60));
  const fw = Math.floor(w / 3);
  fillEllipse(r, [x + rand(w - fw), y + Math.floor(h / 3), fw, Math.floor((h * 3) / 5)], colour ? hue() : rand(50), box);
  const balloon: Rect = [x + 20 + rand(Math.max(1, w >> 2)), y + 20, Math.min(230, w - 60), Math.min(130, h >> 1)];
  fillEllipse(r, balloon, black, box);
  fillEllipse(r, [balloon[0] + 4, balloon[1] + 4, balloon[2] - 8, balloon[3] - 8], white, box);
  for (let line = 0; line < 3; line++) {
    const ly = balloon[1] + Math.floor((balloon[3] * (line + 2)) / 6);
    for (let c = 0; c < 6; c++) {
      fillRect(r, [balloon[0] + (balloon[2] >> 2) + c * 18, ly, 6 + rand(9), 8], black);
    }
  }
  strokeRect(r, box, 6, black);
}

/** Wide continuous picture; hatching and ellipses cross the middle so both cut edges carry matching detail. */
function drawBleed(w: number, seed: number): Raster {
  const rand = prng(seed);
  const r = raster(w, H, 255);
  const art: Rect = [0, 0, w, H];
  const slope = 3 + rand(3);
  const band = 40 + rand(50);
  fillRect(r, art, (x, y) => ((x + slope * y) % (band * slope) < band ? 60 : 210 - ((y >> 3) % 80)));
  for (let i = 0; i < 12; i++) {
    const size = 200 + rand(500);
    fillEllipse(r, [(w >> 1) - (size >> 1) + rand(300) - 150, rand(H - 200), size, 90 + rand(260)], rand(256));
  }
  for (let i = 0; i < 6; i++) fillEllipse(r, [rand(w), rand(H), 160 + rand(200), 160 + rand(200)], rand(256));
  return r;
}

export function buildManga() {
  const entries: ZipEntry[] = [];
  const pages: MangaPage[] = [];
  const halves = new Map<number, Raster>();
  for (const [first, second] of SPREADS) {
    const wide = drawBleed(W * 2, 9000 + first);
    halves.set(first, crop(wide, [W, 0, W, H]));
    halves.set(second, crop(wide, [0, 0, W, H]));
  }
  for (const page of DECOYS.flat()) halves.set(page, drawBleed(W, 7000 + page));

  for (let page = 1; page <= PAGES; page++) {
    const name = `${String(page).padStart(3, '0')}.png`;
    const bleed = halves.get(page);
    if (bleed) {
      entries.push({ name, data: encodePng(bleed) });
      pages.push({ name, tone: 'mono', crop: [0, 0, W, H], panels: [] });
      continue;
    }
    const rand = prng(page);
    const tone = page % 10 === 1 ? 'colour' : page >= 152 && page <= 159 ? 'yellowed' : 'mono';
    const colour = tone === 'colour';
    const r = raster(W, H, colour ? WHITE : 255);
    if (!colour) for (let i = 0; i < 40; i++) fillRect(r, [rand(W), rand(H), 2, 2], DUST);
    const [left, top, right, bottom] = [24 + rand(150), 24 + rand(150), 24 + rand(150), 24 + rand(150)];
    const ink: Rect = [left, top, W - left - right, H - top - bottom];
    const rows = page === 1 ? [1] : Array.from({ length: 2 + rand(3) }, () => 1 + rand(3));
    const panels = gridPanels(ink, rows, 18, rand).flatMap((row) => row.reverse());
    for (const panel of panels) drawPanel(r, panel, rand, colour);
    entries.push({ name, data: encodePng(r, colour ? PALETTE : tone === 'yellowed' ? YELLOWED : undefined) });
    pages.push({ name, tone, crop: ink, panels });
  }
  const info = comicInfo({ Title: 'Synthetic Manga', Series: 'Synthetic Manga', Number: 1, LanguageISO: 'ja', Manga: 'YesAndRightToLeft' }, PAGES);
  entries.unshift({ name: 'ComicInfo.xml', data: Buffer.from(info) });
  return {
    bytes: writeZip(entries),
    golden: { direction: 'rtl', pageCount: PAGES, pageSize: [W, H], inkThreshold: INK, spreadPairs: SPREADS, decoyPairs: DECOYS, pages },
  };
}
