/** The small stills the page's scenes show, drawn from the same verified books as the sample library. */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { unzipSync } from 'fflate';
import sharp from 'sharp';

/** One page of a PDF as a picture. Needs pdftoppm, from poppler. Without it the picture in src/art stays as it is. */
function pdfPage(bytes, page, dpi) {
  const folder = mkdtempSync(join(tmpdir(), 'readwan-art-'));
  try {
    writeFileSync(join(folder, 'book.pdf'), bytes);
    return execFileSync('pdftoppm', ['-f', String(page), '-l', String(page), '-r', String(dpi), '-png', join(folder, 'book.pdf')], { maxBuffer: 64e6 });
  } catch {
    console.warn(`art      pdftoppm is not installed, so page ${page} was not redrawn`);
    return null;
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

const PAPER = { r: 243, g: 234, b: 214 };
/** A title page as a cover: its margins trimmed to the shape of a book, and its white turned to paper. */
async function titleCover(page) {
  const type = await sharp(page).greyscale().trim({ background: '#fff', threshold: 20 }).resize({ width: 412, height: 640, fit: 'inside' }).png().toBuffer();
  return sharp({ create: { width: 500, height: 750, channels: 3, background: PAPER } }).composite([{ input: type, blend: 'multiply' }]).png().toBuffer();
}

async function save(folder, name, image, options) {
  const file = join(folder, name + '.webp');
  writeFileSync(file, await image.webp({ effort: 6, ...options }).toBuffer());
  console.log(`art      ${name}.webp ${(statSync(file).size / 1000).toFixed(0)} kB`);
}

export async function drawArt({ books, pictured, folder }) {
  mkdirSync(folder, { recursive: true });
  const by = (name) => books.find(({ book }) => book.name === name);
  const file = ({ book, files }, name) => sharp(files[book.downloads.findIndex((d) => d.file === name)]);

  const manga = by('black-jack');
  const mangaPages = Object.entries(unzipSync(manga.files[0]))
    .filter(([name]) => /\.(jpe?g|png|webp)$/i.test(name) && !name.includes('__MACOSX'))
    .sort(([a], [b]) => (a < b ? -1 : 1));
  const spread = async (name, rightPage, leftPage) => {
    const half = (n) =>
      sharp(Buffer.from(mangaPages[n - 1][1])).resize(620, 876, { fit: 'cover' }).greyscale().png().toBuffer();
    const [left, right] = await Promise.all([half(leftPage), half(rightPage)]);
    await save(
      folder,
      name,
      sharp({ create: { width: 1240, height: 876, channels: 3, background: { r: 255, g: 255, b: 255 } } }).composite([
        { input: left, left: 0, top: 0 },
        { input: right, left: 620, top: 0 },
      ]),
      { quality: 58 },
    );
  };
  await spread('black-jack-01', 10, 11);
  await spread('black-jack-02', 12, 13);
  await save(folder, 'nemo', file(by('little-nemo'), 'nemo-1905-10-15.jpg').resize({ width: 1400 }), { quality: 58 });

  const pepper = by('potion-of-flight');
  const { panels, width, gap, background } = pepper.book.build;
  let y = gap;
  const layers = [];
  for (const [page, left, top, w, h] of panels) {
    layers.push({ input: await sharp(pepper.files[page]).extract({ left, top, width: w, height: h }).toBuffer(), left: 0, top: y });
    y += h + gap;
  }
  const strip = await sharp({ create: { width, height: y, channels: 3, background } }).composite(layers).png().toBuffer();
  await save(folder, 'pepper', sharp(strip).resize({ width: 760 }), { quality: 70 });

  // The PDF: its title page as a cover, and the page the opening scene reads.
  const { book, files: [pdf] } = by('calculus-made-easy');
  const title = pdfPage(pdf, book.build.titlePage, 300);
  if (title) await save(folder, 'cover-' + book.name, sharp(await titleCover(title)), { quality: 88 });
  const page = pdfPage(pdf, book.build.picturedPage, 300);
  if (page) await save(folder, 'calculus', sharp(page).greyscale().resize({ width: 1500 }), { nearLossless: true, quality: 40 });

  for (const { book, file } of pictured) await save(folder, 'cover-' + book.name, sharp(file).resize({ width: 300 }), { quality: 78 });
}

/** The other covers are the ones on the demo's own shelf. */
export async function drawCovers(built, folder) {
  for (const { book, cover } of built) if (!book.build.cover) await save(folder, 'cover-' + book.name, sharp(cover).resize({ width: 300 }), { quality: 78 });
}
