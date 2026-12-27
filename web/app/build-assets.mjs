import { readFileSync as read, writeFileSync as write, mkdirSync, cpSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { zipSync, strToU8 } from 'fflate';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import sharp from 'sharp';
import { notices } from './notices.mjs';
import dictionary from './src/dictionary/en-wordnet-3.0.manifest.json' with { type: 'json' };
const out = 'dist/assets',
  art = '../design-system/art';
const data = (name) =>
  JSON.parse(
    read(art + '/' + name + '.js', 'utf8')
      .split(' = ')
      .slice(1)
      .join(' = '),
  );
for (const n of [180, 192, 512])
  await sharp(art + '/app-icon.png')
    .resize(n, n)
    .png({ compressionLevel: 9 })
    .toFile(out + '/icon-' + n + '.png');
for (const folder of ['cmaps', 'standard_fonts', 'iccs', 'wasm'])
  cpSync('node_modules/pdfjs-dist/' + folder, out + '/pdf/' + folder, { recursive: true });
for (const file of readdirSync('../design-system/fonts').filter((f) => f.endsWith('.txt')))
  cpSync('../design-system/fonts/' + file, out + '/' + file);
cpSync('../../packages/foliate-fork/LICENSE', out + '/foliate-LICENSE.txt');
cpSync('node_modules/pdfjs-dist/LICENSE', out + '/pdf-LICENSE.txt');
write(out + '/THIRD-PARTY-NOTICES.txt', notices());
// Vite copies public/ unchanged. Keep the pack and its manifest out of the offline shell.
const dictionaries = out + '/dictionaries/';
const dictionaryBytes = read(dictionaries + dictionary.file);
if (createHash('sha256').update(dictionaryBytes).digest('hex') !== dictionary.sha256)
  throw Error('Rebuild the WordNet dictionary and its manifest together.');
cpSync('src/dictionary/en-wordnet-3.0.manifest.json', dictionaries + 'en-wordnet-3.0.manifest.json');
mkdirSync(out + '/demo');
const demo = out + '/demo/',
  panels = data('pages/panels');
const book = (entries) => zipSync(entries, { mtime: new Date('2024-01-01T00:00Z'), level: 0 });
const books = [];
for (const [format, name, title] of [
  ['epub', 'moby-dick', 'Moby-Dick'],
  ['manga', 'harbour-cat', 'Harbour Cat'],
  ['webtoon', 'moonlit-laundry', 'Moonlit Laundry'],
  ['comic', 'low-orbit', 'Low Orbit'],
  ['pdf', 'walden', 'Field Notes'],
]) {
  const ext = ['pdf', 'epub'].includes(format) ? format : 'cbz';
  const images = {},
    geometry = [];
  if (ext === 'cbz')
    for (const i of [1, 2]) {
      const bytes = read(art + '/pages/' + format + '-' + i + '.webp');
      const { width, height } = await sharp(bytes).metadata();
      images[i + '.webp'] = bytes;
      geometry.push({ width, height, boxes: panels[format + '-' + i] });
    }
  if (ext === 'cbz') write(demo + name + '.cbz', book(images));
  if (ext === 'epub') {
    const chapter = data('moby-dick');
    const html = chapter.html
      .replaceAll('\u2014', ', ')
      .replace(/<button.*?<\/button>/, '<a epub:type="noteref" href="note.xhtml#whales">*</a>');
    const page = (heading, body) =>
      strToU8(
        `<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><head><title>${heading}</title></head><body>${body}</body></html>`,
      );
    write(
      demo + name + '.epub',
      book({
        mimetype: strToU8('application/epub+zip'),
        'META-INF/container.xml': strToU8(
          '<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="book.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
        ),
        'book.opf': strToU8(
          `<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Moby-Dick</dc:title><dc:identifier id="id">urn:gutenberg:2701</dc:identifier><dc:language>en</dc:language><dc:creator>Herman Melville</dc:creator></metadata><manifest><item id="nav" properties="nav" href="nav.xhtml" media-type="application/xhtml+xml"/><item id="chapter" href="chapter.xhtml" media-type="application/xhtml+xml"/><item id="note" href="note.xhtml" media-type="application/xhtml+xml"/><item id="art" href="art.jpg" properties="cover-image" media-type="image/jpeg"/></manifest><spine><itemref idref="chapter"/><itemref idref="note"/></spine></package>`,
        ),
        'nav.xhtml': page(
          'Contents',
          '<nav epub:type="toc"><ol><li><a href="chapter.xhtml">Cetology</a></li><li><a href="note.xhtml">Notes</a></li></ol></nav>',
        ),
        'chapter.xhtml': page(
          'Cetology',
          '<h1>Cetology</h1><p>Chapter 32 <a epub:type="noteref" href="note.xhtml#whales">1</a></p>' +
            html +
            '<img src="art.jpg" alt="Moby-Dick" style="width:80%"/>',
        ),
        'note.xhtml': page(
          'Notes',
          '<h1>Notes</h1><aside id="whales" epub:type="footnote"><p>' + chapter.note + '</p></aside>',
        ),
        'art.jpg': read(art + '/covers/' + name + '.jpg'),
      }),
    );
  }
  if (ext === 'pdf') {
    const pdf = await PDFDocument.create();
    pdf.setTitle(title);
    pdf.setCreationDate(new Date(0));
    pdf.setModificationDate(new Date(0));
    const face = await pdf.embedFont(StandardFonts.TimesRoman);
    for (let n = 1; n <= 4; n++) {
      const page = pdf.addPage([460, 660]);
      page.drawText('Field Notes   /   ' + n, { x: 45, y: 560, font: face, size: 34 });
      page.drawText(
        [
          'A still pond at dawn.',
          'A trail between the trees.',
          'Clouds above the ridge.',
          'The last light on the lake.',
        ][n - 1],
        { x: 45, y: 490, font: face, size: 19 },
      );
      page.drawLine({ start: { x: 45, y: 535 }, end: { x: 416, y: 535 }, thickness: 1 });
    }
    write(demo + name + '.pdf', await pdf.save());
  }
  if (format !== 'pdf') cpSync(art + '/covers/' + name + '.jpg', demo + name + '.jpg');
  books.push({
    editionId: 'demo-' + name,
    title,
    format,
    creator: format === 'epub' ? 'Herman Melville' : '',
    defaultDirection: format === 'manga' ? 'rtl' : 'ltr',
    cover: format === 'pdf' ? null : '/assets/demo/' + name + '.jpg',
    file: '/assets/demo/' + name + '.' + ext,
    geometry,
    pageCount: geometry.length || (format === 'pdf' ? 4 : 0),
    contentHash: createHash('sha256')
      .update(read(demo + name + '.' + ext))
      .digest('hex'),
  });
}
write(demo + 'books.json', JSON.stringify(books));
// All that PDF.js can ask for while it draws, in one file. The app keeps it in memory when a PDF is
// saved. Offline startup uses the separate files, so this is not cached a second time.
const pack = 'pdf.pack';
const parts = {};
for (const [folder, wanted] of [
  ['cmaps', /\.bcmap$/],
  ['standard_fonts', /\.(pfb|ttf)$/],
  ['wasm', /\.wasm$/],
])
  for (const file of readdirSync(out + '/pdf/' + folder).filter((name) => wanted.test(name)))
    parts[folder + '/' + file] = read(out + '/pdf/' + folder + '/' + file);
write(out + '/' + pack, zipSync(parts, { mtime: new Date('2024-01-01T00:00Z') }));
// A public, account-free copy for offline navigation. Never cache a gated response.
write(
  out + '/offline.txt',
  read('dist/index.html', 'utf8').replace('data-entry="index"', 'data-entry="index" data-offline="true"'),
);
const paths = readdirSync(out, { recursive: true, withFileTypes: true })
  .filter((e) => e.isFile() && e.name !== pack)
  .map((e) => e.parentPath.slice(4) + '/' + e.name)
  .filter((path) => !path.startsWith('/assets/dictionaries/'))
  .sort();
paths.push('/manifest.webmanifest');
const sw = read('sw.js', 'utf8');
const hash = createHash('sha256').update(sw);
for (const path of paths) hash.update(path).update(read('dist' + path));
write(
  'dist/sw.js',
  sw.replace('PRECACHE_LIST', JSON.stringify(paths)).replace('CACHE_HASH', hash.digest('hex').slice(0, 16)),
);
