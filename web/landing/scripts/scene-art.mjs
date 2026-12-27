/** The small stills the page's scenes show, drawn from the same verified books as the sample library. */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';

/** One page of a PDF as a picture. Needs pdftoppm, from poppler. Without it the picture in src/art stays as it is. */
function pdfPage(bytes, page) {
  const folder = mkdtempSync(join(tmpdir(), 'readwan-art-'));
  try {
    writeFileSync(join(folder, 'book.pdf'), bytes);
    return execFileSync('pdftoppm', ['-f', String(page), '-l', String(page), '-r', '110', '-png', join(folder, 'book.pdf')], { maxBuffer: 64e6 });
  } catch {
    console.warn('art      pdftoppm is not installed, so the PDF title page was not redrawn');
    return null;
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

export async function drawArt(built, folder) {
  mkdirSync(folder, { recursive: true });
  const by = (name) => built.find(({ book }) => book.name === name);
  const file = (made, name) => sharp(made.files[made.book.downloads.findIndex((d) => d.file === name)]);
  const jobs = [];
  const save = (name, image, quality) =>
    jobs.push(
      image.webp({ quality, effort: 6 }).toBuffer().then((bytes) => writeFileSync(join(folder, name + '.webp'), bytes)),
    );

  const demons = by('one-hundred-demons');
  const { black, white } = demons.book.build;
  const contrast = 255 / (white - black);
  for (const n of ['07', '10']) {
    const { crop: [left, top, width, height] } = demons.book.downloads.find((d) => d.file === `demons-${n}.jpg`);
    save(
      'demons-' + n,
      file(demons, `demons-${n}.jpg`).extract({ left, top, width, height }).resize(1240, 808, { fit: 'fill' }).greyscale().linear(contrast, -black * contrast),
      50,
    );
  }
  save('nemo', file(by('little-nemo'), 'nemo-1905-10-15.jpg').resize({ width: 1400 }), 58);

  const pepper = by('potion-of-flight');
  const { panels, width, gap, background } = pepper.book.build;
  let y = gap;
  const layers = [];
  for (const [page, left, top, w, h] of panels) {
    layers.push({ input: await sharp(pepper.files[page]).extract({ left, top, width: w, height: h }).toBuffer(), left: 0, top: y });
    y += h + gap;
  }
  const strip = await sharp({ create: { width, height: y, channels: 3, background } }).composite(layers).png().toBuffer();
  save('pepper', sharp(strip).resize({ width: 760 }), 70);

  for (const { book, cover } of built) if (cover) save('cover-' + book.name, sharp(cover).resize({ width: 300 }), 78);
  // A PDF has no cover of its own. Its title page stands for it.
  const titles = [];
  for (const { book, files: [file] } of built) {
    const page = book.build.titlePage && pdfPage(file, book.build.titlePage);
    if (!page) continue;
    save('cover-' + book.name, sharp(page).resize({ width: 300 }), 82);
    titles.push('cover-' + book.name);
  }
  await Promise.all(jobs);
  const names = ['demons-07', 'demons-10', 'nemo', 'pepper', ...built.filter((b) => b.cover).map((b) => 'cover-' + b.book.name), ...titles];
  for (const name of names) console.log(`art      ${name}.webp ${(statSync(join(folder, name + '.webp')).size / 1000).toFixed(0)} kB`);
}
