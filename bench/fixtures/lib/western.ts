import { encodePng } from './png.ts';
import type { Raster } from './png.ts';
import { BLACK, PALETTE, WHITE, cube, fillEllipse, fillRect, gridPanels, prng, raster, strokeRect } from './raster.ts';
import type { Rand, Rect } from './raster.ts';
import { comicInfo } from './manga.ts';
import { writeZip } from './zip.ts';

const W = 1300;
const H = 2000;
const LIVE: Rect = [60, 60, W - 120, H - 120];
/** Panels per row, top to bottom. */
const GRIDS = [[3, 3, 3], [2, 2, 2], [2, 3, 2], [1, 2, 3], [2, 2], [3, 1, 2], [1, 3, 3], [4, 4, 4], [1, 1, 1], [2, 1, 2], [3, 2, 3], [1, 2, 1], [3, 3], [2, 2, 2, 2], [1, 4, 2], [3, 3, 3, 3]];

export interface WesternPage {
  name: string;
  layout: 'grid' | 'splash' | 'bleed' | 'inset' | 'diagonal' | 'borderless';
  /** What Guided View must do: step through `panels`, or show the full page without comment. */
  guidedView: 'accept' | 'fallback';
  /** Left-to-right reading order. Null where no set of rectangles describes the page. */
  panels: Rect[] | null;
}

function drawArt(r: Raster, box: Rect, rand: Rand, border: number): void {
  const [x, y, w, h] = box;
  const sky = cube(rand(5), rand(5), 1 + rand(4));
  const tint = cube(rand(5), 1 + rand(4), rand(5));
  fillRect(r, box, (px, py) => ((px >> 2) + (py >> 2)) % 4 === 0 ? tint : sky, 16);
  fillRect(r, [x, y + Math.floor((h * 3) / 4), w, h - Math.floor((h * 3) / 4)], cube(rand(4), rand(4), rand(4)));
  fillEllipse(r, [x + Math.floor(w / 4), y + Math.floor(h / 4), Math.floor(w / 2), Math.floor(h / 2)], cube(5, rand(5), rand(3)), box);
  // Caption box touching the frame: a white region a careless gutter finder reads as a gutter.
  fillRect(r, [x + border, y + border, Math.floor(w / 2), Math.min(70, h >> 2)], WHITE);
  for (let c = 0; c < Math.floor(w / 2 / 22) - 1; c++) fillRect(r, [x + border + 12 + c * 22, y + border + 20, 8 + rand(10), 12], BLACK);
  if (border) strokeRect(r, box, border, BLACK);
}

function irregular(r: Raster, layout: WesternPage['layout'], rand: Rand): Rect[] | null {
  if (layout === 'splash') {
    drawArt(r, [0, 0, W, H], rand, 0);
    return [[0, 0, W, H]];
  }
  if (layout === 'bleed') {
    const panels: Rect[] = [[0, 0, W, 900], [0, 920, 640, H - 920], [660, 920, W - 660, H - 920]];
    for (const panel of panels) drawArt(r, panel, rand, 5);
    return panels;
  }
  if (layout === 'inset') {
    const panels: Rect[] = [LIVE, [120, 1300, 420, 460], [700, 1420, 440, 400]];
    for (const panel of panels) drawArt(r, panel, rand, 5);
    return panels;
  }
  if (layout === 'diagonal') {
    drawArt(r, LIVE, rand, 5);
    const cut = (offset: number) => (x: number, y: number) => {
      const d = y - offset - ((x * 3) >> 3);
      return d >= 0 && d < 24 ? WHITE : r.data[y * W + x]!;
    };
    fillRect(r, LIVE, cut(400));
    fillRect(r, LIVE, cut(1000));
    return null;
  }
  for (let i = 0; i < 5; i++) {
    fillEllipse(r, [80 + rand(500), 80 + i * 370, 500 + rand(150), 300 + rand(120)], cube(rand(5), rand(5), rand(5)));
  }
  return null;
}

export function buildWestern() {
  const layouts: WesternPage['layout'][] = ['splash', 'bleed', 'inset', 'diagonal', 'borderless', 'bleed', 'diagonal', 'splash'];
  const pages: WesternPage[] = [];
  const entries = [];
  for (let i = 0; i < GRIDS.length + layouts.length; i++) {
    const rand = prng(30_000 + i);
    const r = raster(W, H, WHITE);
    const name = `${String(i + 1).padStart(3, '0')}.png`;
    // Every third page is irregular until the irregular layouts run out.
    const odd = i % 3 === 2 ? layouts[(i - 2) / 3] : undefined;
    if (odd) {
      pages.push({ name, layout: odd, guidedView: 'fallback', panels: irregular(r, odd, rand) });
    } else {
      const panels = gridPanels(LIVE, GRIDS[i - Math.floor(i / 3)]!, 22, rand).flat();
      for (const panel of panels) drawArt(r, panel, rand, 5);
      pages.push({ name, layout: 'grid', guidedView: 'accept', panels });
    }
    entries.push({ name, data: encodePng(r, PALETTE), deflate: true });
  }
  const info = comicInfo({ Title: 'Synthetic Western', Series: 'Synthetic Western', Number: 1, LanguageISO: 'en', Manga: 'No' }, pages.length);
  return {
    bytes: writeZip([{ name: 'ComicInfo.xml', data: Buffer.from(info), deflate: true }, ...entries]),
    golden: { direction: 'ltr', pageSize: [W, H], pages },
  };
}
