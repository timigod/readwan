/**
 * Draws public/og.png, the picture that shows when someone shares the page: the wordmark on the
 * case's own cloth, and one book of each kind the demo has. `node scripts/og.mjs` draws it again.
 */
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';
import sharp from 'sharp';

const root = resolve(import.meta.dirname, '..');
const file = (...path) => pathToFileURL(join(root, ...path)).href;
const art = (name) => file('src/art', name + '.webp');
const out = join(root, 'public/og.png');

const page = `<!doctype html><meta charset="utf-8"><style>
@font-face { font-family: News; src: url(${file('../design-system/fonts/newsreader.woff2')}); font-weight: 200 800; }
@font-face { font-family: News; src: url(${file('../design-system/fonts/newsreader-italic.woff2')}); font-weight: 200 800; font-style: italic; }
* { box-sizing: border-box; margin: 0; }
body { position: relative; width: 1200px; height: 630px; overflow: hidden; color: #f7f3e8;
  background:
    repeating-linear-gradient(0deg, rgb(255 255 255 / 0.035) 0 1px, transparent 1px 3px),
    repeating-linear-gradient(90deg, rgb(0 0 0 / 0.13) 0 1px, transparent 1px 3px),
    linear-gradient(90deg, #142421 0, #142421 34px, #0e1a18 35px, #2b423e 40px, #203330 62px, #203330 100%);
  font-family: News, serif; }
/* The rule a binder presses round the edge of a case. */
body::after { content: ''; position: absolute; inset: 26px 26px 26px 66px; border: 1.5px solid #cdb887; opacity: 0.6; }
header { position: absolute; left: 112px; top: 0; bottom: 0; width: 460px; display: grid; align-content: center; }
h1 { font-weight: 400; font-size: 112px; line-height: 1; letter-spacing: -0.035em; }
p { margin-top: 22px; font-size: 40px; line-height: 1.16; letter-spacing: -0.015em; }
i { white-space: nowrap; }
figure { position: absolute; margin: 0; border-radius: 3px; overflow: hidden; background: #fff; box-shadow: 0 0 0 1px rgb(0 0 0 / 0.25), 0 22px 44px -10px rgb(0 0 0 / 0.62), 0 4px 10px rgb(0 0 0 / 0.35); }
figure img { position: absolute; display: block; }
.fill img { inset: 0; width: 100%; height: 100%; object-fit: cover; object-position: top; }
.board::after { content: ''; position: absolute; inset: 0; background: linear-gradient(90deg, rgb(0 0 0 / 0.28) 0, rgb(255 255 255 / 0.16) 7px, transparent 14px); }
</style>
<header><h1>Readwan</h1><p>Read your <i>library</i><br>anywhere.</p></header>
<figure class="fill" style="left:905px;top:78px;width:222px;height:303px"><img src="${art('nemo')}"></figure>
<figure class="fill" style="left:612px;top:78px;width:275px;height:205px"><img src="${art('black-jack-01')}"></figure>
<figure class="fill board" style="left:630px;top:219px;width:220px;height:330px"><img src="${art('cover-frankenstein')}"></figure>
<figure class="fill board" style="left:826px;top:267px;width:188px;height:282px"><img src="${art('cover-potion-of-flight')}"></figure>
<figure class="fill board" style="left:980px;top:315px;width:156px;height:234px"><img src="${art('cover-calculus-made-easy')}"></figure>`;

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
