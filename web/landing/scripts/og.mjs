/**
 * Draws public/og.png, the picture that shows when someone shares the page: the mark and the name,
 * the page's own headline, and one book of each kind standing in a row. `node scripts/og.mjs` draws
 * it again.
 */
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';
import sharp from 'sharp';

const root = resolve(import.meta.dirname, '..');
const file = (...path) => pathToFileURL(join(root, ...path)).href;
const cover = (name) => file('src/art', `cover-${name}.webp`);
const out = join(root, 'public/og.png');
// A PDF, a comic, a webtoon, a novel and a manga, back to front.
const COVERS = ['calculus-made-easy', 'little-nemo', 'potion-of-flight', 'frankenstein', 'black-jack'];
const WIDE = 150, STEP = 100, LEFT = 566, FOOT = 104;

const page = `<!doctype html><meta charset="utf-8"><style>
@font-face { font-family: News; src: url(${file('../design-system/fonts/newsreader.woff2')}); font-weight: 200 800; }
@font-face { font-family: News; src: url(${file('../design-system/fonts/newsreader-italic.woff2')}); font-weight: 200 800; font-style: italic; }
@font-face { font-family: Inter; src: url(${file('../design-system/fonts/inter.woff2')}); font-weight: 100 900; }
* { box-sizing: border-box; margin: 0; }
body { position: relative; width: 1200px; height: 630px; overflow: hidden; color: #ece9df;
  background:
    repeating-linear-gradient(0deg, rgb(255 255 255 / 0.035) 0 1px, transparent 1px 3px),
    repeating-linear-gradient(90deg, rgb(0 0 0 / 0.13) 0 1px, transparent 1px 3px),
    radial-gradient(120% 120% at 20% 10%, #24403a, #132320 78%);
  font-family: News, serif; }
header { position: absolute; left: 76px; top: 70px; display: flex; align-items: center; gap: 16px; font-size: 40px; font-weight: 500; letter-spacing: -0.035em; }
header img { width: 54px; height: 54px; border-radius: 12px; box-shadow: 0 6px 16px -6px rgb(0 0 0 / 0.6); }
h1 { position: absolute; left: 76px; top: 200px; width: 500px; font-weight: 400; font-size: 88px; line-height: 0.98; letter-spacing: -0.036em; }
p { position: absolute; left: 76px; top: 506px; width: 440px; color: #c9c6bb; font: 400 25px/1.4 Inter, sans-serif; letter-spacing: -0.005em; }
/* The shelf the books stand on. */
hr { position: absolute; left: ${LEFT - 28}px; right: 0; bottom: ${FOOT}px; height: 1px; border: 0; background: rgb(236 233 223 / 0.34); }
figure { position: absolute; bottom: ${FOOT + 1}px; width: ${WIDE}px; aspect-ratio: 2 / 3; overflow: hidden; border-radius: 3px 3px 0 0; background: #fff; box-shadow: 0 0 0 1px rgb(0 0 0 / 0.3), -14px 0 26px -10px rgb(0 0 0 / 0.6), 0 -10px 40px -14px rgb(0 0 0 / 0.55); }
figure img { display: block; width: 100%; height: 100%; object-fit: cover; object-position: top; }
</style>
<header><img src="${file('public/icon.svg')}">Readwan</header>
<h1>Read your <i>library</i> anywhere.</h1>
<p>Books, PDFs, comics, manga, and webtoons. Free and open source.</p>
<hr>
${COVERS.map((name, i) => `<figure style="left:${LEFT + i * STEP}px;width:${WIDE + i * 8}px"><img src="${cover(name)}"></figure>`).join('\n')}`;

const folder = mkdtempSync(join(tmpdir(), 'readwan-og-'));
const browser = await chromium.launch();
try {
  writeFileSync(join(folder, 'og.html'), page);
  const view = await browser.newPage({ viewport: { width: 1200, height: 630 } });
  await view.goto(pathToFileURL(join(folder, 'og.html')).href);
  await view.evaluate(async () => {
    await document.fonts.ready;
    await Promise.all([...document.images].map((image) => image.decode()));
  });
  await sharp(await view.screenshot()).png({ compressionLevel: 9, palette: true, quality: 92, effort: 10 }).toFile(out);
  console.log(`${out}: ${(statSync(out).size / 1000).toFixed(0)} kB`);
} finally {
  await browser.close();
  rmSync(folder, { recursive: true });
}
