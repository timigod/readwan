#!/usr/bin/env node
/**
 * Builds the sample library for try.readwan.org from the works listed in demo-manifest.json.
 *
 *   node web/landing/scripts/build-try-pack.mjs          download, verify, pack into web/landing/dist-try/
 *   ... --refresh                                        ignore cached downloads
 *   ... --pin                                            record the size and SHA-256 of what was built
 *   ... --app <folder>                                   the built web app (default: web/app/dist)
 *   ... --art                                            also redraw the small stills in src/art/
 *
 * Every download must match its SHA-256, or the commit named in its address. Every source page must
 * still state the licence. With a built web app, dist-try/ is a complete site: the app, these books
 * in place of its own samples, and an offline list that matches. Without one it holds only the books.
 */
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { strToU8, unzipSync, zipSync } from 'fflate';
import sharp from 'sharp';
import { writeServiceWorker } from '../../app/service-worker.mjs';

const root = resolve(import.meta.dirname, '..');
const cache = join(root, '.try-pack');
const out = join(root, 'dist-try');
const manifestFile = join(root, 'demo-manifest.json');
const manifest = JSON.parse(readFileSync(manifestFile, 'utf8'));
const args = process.argv.slice(2);
const has = (flag) => args.includes(flag);
const app = resolve(has('--app') ? args[args.indexOf('--app') + 1] : join(root, '../app/dist'));

const LICENSES = ['Public Domain', 'CC0-1.0', 'CC-BY-4.0', 'Sato Manga Works Free Use'];
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const mb = (bytes) => (bytes / 1e6).toFixed(2) + ' MB';

const USER_AGENT = 'Readwan/1.0 (https://readwan.org; https://github.com/timigod/readwan)';
const hostQueue = new Map();

function paceHost(url, gapMs = 1200) {
  const host = new URL(url).host;
  const prev = hostQueue.get(host) ?? Promise.resolve();
  const next = prev.then(
    () => new Promise((done) => setTimeout(done, gapMs)),
    () => new Promise((done) => setTimeout(done, gapMs)),
  );
  hostQueue.set(host, next);
  return prev;
}

function retryAfterMs(response, attempt) {
  const header = response.headers.get('retry-after');
  if (header) {
    const seconds = Number(header);
    if (Number.isFinite(seconds) && seconds > 0) return Math.min(seconds * 1000, 60_000);
    const dateMs = Date.parse(header) - Date.now();
    if (Number.isFinite(dateMs) && dateMs > 0) return Math.min(dateMs, 60_000);
  }
  return Math.min(attempt * attempt * 2000, 30_000);
}

async function get(url) {
  for (let attempt = 1; ; attempt++) {
    let waitMs = Math.min(attempt * 2000, 15_000);
    try {
      if (new URL(url).host.endsWith('wikimedia.org')) await paceHost(url);
      const response = await fetch(url, {
        signal: AbortSignal.timeout(60_000),
        headers: { 'user-agent': USER_AGENT },
      });
      if (!response.ok) {
        if (response.status === 429 || response.status === 503) waitMs = retryAfterMs(response, attempt);
        throw new Error('HTTP ' + response.status);
      }
      return Buffer.from(await response.arrayBuffer());
    } catch (error) {
      if (attempt === 6) throw new Error(`Could not fetch ${url}`, { cause: error });
      await new Promise((done) => setTimeout(done, waitMs));
    }
  }
}

async function download({ file, url, sha256: pinned }) {
  if (!pinned && !/[0-9a-f]{40}$/.test(url)) throw new Error(`${url} has neither a SHA-256 nor a commit`);
  const path = join(cache, file);
  if (!has('--refresh') && existsSync(path)) {
    const bytes = readFileSync(path);
    if (!pinned || sha256(bytes) === pinned) return bytes;
  }
  const bytes = await get(url);
  if (pinned && sha256(bytes) !== pinned)
    throw new Error(`${url} has changed.\n  pinned ${pinned}\n  actual ${sha256(bytes)}\nCheck its licence and pages before pinning it again.`);
  writeFileSync(path, bytes);
  return bytes;
}

/** The source must still say what the credits say it says. */
async function checkLicense(book) {
  if (!LICENSES.includes(book.license)) throw new Error(`${book.title}: ${book.license} is not allowed here`);
  const { url, text, count = 1 } = book.evidence;
  if ((await get(url)).toString('utf8').split(text).length - 1 < count) throw new Error(`${book.title}: "${text}" is no longer stated at ${url}`);
}

const zip = (entries) => zipSync(entries, { mtime: new Date('2024-01-01T00:00Z') });
const stored = (bytes) => [bytes, { level: 0 }];
const xml = (text) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;');

/** Pages in order, with the credit (and optional ACBF panels) inside the archive so they travel with the file. */
function cbz(book, pages, panelLists = []) {
  const info = `<?xml version="1.0" encoding="utf-8"?>\n<ComicInfo><Title>${xml(book.title)}</Title><Writer>${xml(book.creator)}</Writer><Notes>${xml(`${book.credit} ${book.changes}`)}</Notes><Web>${xml(book.sourceUrl)}</Web><PageCount>${pages.length}</PageCount><Manga>${book.format === 'manga' ? 'YesAndRightToLeft' : 'No'}</Manga></ComicInfo>\n`;
  const entries = { 'ComicInfo.xml': strToU8(info) };
  const acbfPages = [];
  pages.forEach(({ data, width, height }, i) => {
    const file = String(i + 1).padStart(3, '0') + '.webp';
    entries[file] = stored(data);
    const boxes = panelLists[i];
    if (Array.isArray(boxes) && boxes.length >= 2) {
      const frames = boxes
        .map(([x, y, w, h]) => {
          const x0 = Math.max(0, Math.min(width - 1, Math.round(x * width)));
          const y0 = Math.max(0, Math.min(height - 1, Math.round(y * height)));
          const x1 = Math.max(x0 + 1, Math.min(width, Math.round((x + w) * width)));
          const y1 = Math.max(y0 + 1, Math.min(height, Math.round((y + h) * height)));
          return `<frame points="${x0},${y0} ${x1},${y0} ${x1},${y1} ${x0},${y1}"/>`;
        })
        .join('');
      acbfPages.push(`<page><image href="${file}"/>${frames}</page>`);
    }
  });
  if (acbfPages.length) {
    const acbf = `<?xml version="1.0" encoding="utf-8"?>\n<ACBF xmlns="http://www.acbf.info/xml/acbf/1.1"><body>${acbfPages.join('')}</body></ACBF>\n`;
    entries['ComicBook.acbf'] = strToU8(acbf);
  }
  return zip(entries);
}

const region = ([left, top, width, height]) => ({ left, top, width, height });
const cover = (image) => image.resize({ width: 500 }).jpeg({ quality: 84, mozjpeg: true }).toBuffer();
const webp = async (image, quality) => {
  const { data, info } = await image.webp({ quality, effort: 4 }).toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height };
};

const builders = {
  /** Numbered single manga pages inside one verified archive, cover first. */
  async 'manga-zip'(book, [archive]) {
    const { width, colorPages = [], colorQuality = 64, bwQuality = 30 } = book.build;
    const color = new Set(colorPages);
    const entries = Object.entries(unzipSync(archive))
      .filter(([name]) => /\.(jpe?g|png|webp)$/i.test(name) && !name.includes('__MACOSX'))
      .sort(([a], [b]) => (a < b ? -1 : 1));
    if (!entries.length) throw new Error(`${book.title}: archive has no pages`);
    const pages = await Promise.all(
      entries.map(([, data], i) => {
        const isColor = color.has(i + 1);
        let img = sharp(Buffer.from(data)).resize({ width });
        if (!isColor) img = img.greyscale();
        return webp(img, isColor ? colorQuality : bwQuality);
      }),
    );
    return {
      bytes: cbz(book, pages),
      geometry: pages.map(({ width: w, height: h }) => ({ width: w, height: h })),
      cover: await cover(sharp(Buffer.from(entries[0][1]))),
    };
  },

  /** Photographs of an open book: the printed area of each, cut into its right page and then its left. */
  async openings(book, files) {
    const { pageWidth, pageHeight, quality, black, white } = book.build;
    const contrast = 255 / (white - black);
    const ink = (image) => image.greyscale().linear(contrast, -black * contrast);
    const page = (bytes, box) =>
      webp(ink(sharp(bytes).extract(region(box)).resize(pageWidth, pageHeight, { fit: 'fill' })), quality);
    const pages = await Promise.all(
      book.downloads.flatMap(({ crop, cover: single }, i) => {
        if (single) return [page(files[i], crop)];
        const [x, y, w, h] = crop;
        const half = Math.floor(w / 2);
        return [page(files[i], [x + half, y, half, h]), page(files[i], [x, y, half, h])];
      }),
    );
    const front = book.downloads.findIndex((d) => d.cover);
    return {
      bytes: cbz(book, pages),
      geometry: pages.map(({ width, height }) => ({ width, height })),
      cover: await cover(sharp(files[front]).extract(region(book.downloads[front].crop))),
    };
  },

  /** Whole pages with the panels measured by hand, embedded as ACBF so Guided View works everywhere. */
  async pages(book, files) {
    const pages = await Promise.all(files.map((file) => webp(sharp(file), book.build.quality)));
    const panelLists = book.downloads.map((d) => d.panels);
    return {
      bytes: cbz(book, pages, panelLists),
      geometry: pages.map(({ width, height }, i) => ({ width, height, boxes: panelLists[i] })),
      cover: await cover(sharp(files[0])),
    };
  },

  /** Panels one under the other on a single strip, cut at even heights the way webtoons are published. */
  async strip(book, files) {
    const { width, gap, background, slices, quality, panels } = book.build;
    let y = gap;
    const layers = [];
    for (const [file, ...box] of panels) {
      layers.push({ input: await sharp(files[file]).extract(region(box)).png().toBuffer(), left: 0, top: y });
      y += box[3] + gap;
    }
    const height = Math.ceil(y / slices) * slices;
    const strip = await sharp({ create: { width, height, channels: 3, background } }).composite(layers).png().toBuffer();
    const pages = await Promise.all(
      Array.from({ length: slices }, (_, i) =>
        webp(sharp(strip).extract({ left: 0, top: (i * height) / slices, width, height: height / slices }), quality),
      ),
    );
    // The reader treats a page as part of a strip from this shape on.
    if (pages.some((p) => p.height * 2 <= p.width * 5)) throw new Error(`${book.title}: slices are too short for a strip`);
    const [file, ...last] = panels.at(-1);
    return {
      bytes: cbz(book, pages),
      geometry: pages.map((p) => ({ width: p.width, height: p.height })),
      cover: await cover(sharp(files[file]).extract(region(last)).resize({ width: 500, height: 750, fit: 'cover' })),
    };
  },

  /** The publisher keeps the unpacked book in src/. That tree is packed as it is. */
  async 'standard-ebooks'(_book, [archive]) {
    const tree = Object.entries(unzipSync(archive))
      .map(([name, data]) => [name.split('/src/')[1], data])
      .filter(([name]) => name && !name.endsWith('/'))
      .sort(([a], [b]) => (a < b ? -1 : 1));
    const files = Object.fromEntries(tree);
    if (!files.mimetype) throw new Error('No src/mimetype in the archive');
    const { mimetype, ...rest } = files;
    const entries = { mimetype: stored(mimetype) };
    for (const [name, data] of Object.entries(rest)) entries[name] = /\.(xhtml|opf|ncx|xml|css|svg)$/.test(name) ? data : stored(data);
    return { bytes: zip(entries), geometry: [], cover: await cover(sharp(Buffer.from(files['epub/images/cover.svg']))) };
  },

  /** A PDF carries no cover, so its title page stands on the shelf. The picture is kept in src/art, where --art draws it. */
  async copy(book, [file]) {
    return { bytes: file, geometry: [], cover: await cover(sharp(join(root, book.build.cover))) };
  },
};

async function build(book) {
  const files = [];
  for (const item of book.downloads) files.push(await download(item)); // one at a time: these are shared, free hosts
  const made = await builders[book.build.kind](book, files);
  return { book, files, ...made, sha256: sha256(made.bytes) };
}

/** The app, with these books in place of its own samples and its offline list made again to match. */
function assemble(demo) {
  cpSync(app, out, { recursive: true, filter: (from) => !from.startsWith(join(app, 'assets/demo')) });
  cpSync(demo, join(out, 'assets/demo'), { recursive: true });
  // The address on its own opens the samples. A device's own shelf stays at /?local=1.
  writeFileSync(
    join(out, 'assets/try.js'),
    "if (location.pathname === '/' && !/[?&](demo|local)=/.test(location.search)) history.replaceState(history.state, '', '/?demo=1' + location.hash)\n",
  );
  for (const file of ['index.html', 'assets/offline.txt']) {
    const html = readFileSync(join(out, file), 'utf8');
    if (!html.includes('<title>')) throw new Error(file + ' has no title to follow');
    writeFileSync(join(out, file), html.replace('<title>', '<script src="/assets/try.js"></script>\n    <title>'));
  }
  writeFileSync(
    join(out, '_headers'),
    '/*\n  X-Content-Type-Options: nosniff\n  Referrer-Policy: no-referrer\n  X-Frame-Options: SAMEORIGIN\n/sw.js\n  Cache-Control: no-cache\n',
  );
  writeServiceWorker(out);
}

const started = performance.now();
mkdirSync(cache, { recursive: true });
await Promise.all(manifest.books.map(checkLicense)); // before any slow work
if (has('--art')) {
  const { drawArt } = await import('./scene-art.mjs');
  const from = async (items) => {
    const files = [];
    for (const item of items) files.push(await download(item));
    return files;
  };
  await drawArt({
    books: await Promise.all(manifest.books.map(async (book) => ({ book, files: await from(book.downloads) }))),
    pictured: await Promise.all(manifest.pictured.map(async (book) => ({ book, file: await download(book.download) }))),
    folder: join(root, 'src/art'),
  });
}
const built = await Promise.all(manifest.books.map(build));
for (const { book, cover: front } of built) if (!front) throw new Error(`${book.title} has no cover for the shelf`);
if (has('--art')) {
  const { drawCovers } = await import('./scene-art.mjs');
  await drawCovers(built, join(root, 'src/art'));
}

const demo = join(cache, 'demo');
rmSync(demo, { recursive: true, force: true });
rmSync(out, { recursive: true, force: true });
mkdirSync(demo, { recursive: true });
const items = [];
for (const { book, bytes, geometry, cover: front, sha256: digest } of built) {
  const pin = { bytes: bytes.length, sha256: digest };
  if (has('--pin')) book.output = pin;
  else if (book.output?.sha256 !== digest) {
    // Another image encoder may round differently. Text is packed the same everywhere.
    const text = ['epub', 'pdf'].includes(book.format);
    const message = `${book.title}: built ${digest}, pinned ${book.output?.sha256}`;
    if (text) throw new Error(message);
    console.warn('Different image encoding. ' + message);
  }
  const file = book.name + '.' + (['epub', 'pdf'].includes(book.format) ? book.format : 'cbz');
  writeFileSync(join(demo, file), bytes);
  if (front) writeFileSync(join(demo, book.name + '.jpg'), front);
  items.push({
    editionId: 'try-' + book.name,
    title: book.title,
    format: book.format,
    creator: book.creator,
    defaultDirection: book.format === 'manga' ? 'rtl' : 'ltr',
    cover: front && `/assets/demo/${book.name}.jpg`,
    file: `/assets/demo/${file}`,
    geometry,
    openingPage: book.build.openingPage,
    pageCount: geometry.length || book.build.pageCount || 0,
    contentHash: digest,
  });
  console.log(`${book.format.padEnd(8)} ${book.title.padEnd(38)} ${book.license.padEnd(14)} ${mb(bytes.length).padStart(9)}  ${digest}`);
}
writeFileSync(join(demo, 'books.json'), JSON.stringify(items));
writeFileSync(
  join(demo, 'CREDITS.txt'),
  manifest.books.map((b) => `${b.title} (${b.year})\n${b.credit}\nLicence: ${b.license}, ${b.licenseUrl}\nSource: ${b.sourceUrl}\nChanges: ${b.changes}\n`).join('\n'),
);
const total = readdirSync(demo).reduce((sum, file) => sum + statSync(join(demo, file)).size, 0);
if (total > manifest.maxBytes) throw new Error(`The pack is ${mb(total)}. The limit is ${mb(manifest.maxBytes)}.`);

const whole = existsSync(join(app, 'index.html'));
if (whole) assemble(demo);
else cpSync(demo, join(out, 'assets/demo'), { recursive: true });
cpSync(join(root, 'public/robots.txt'), join(out, 'robots.txt'));
if (has('--pin'))
  writeFileSync(
    manifestFile,
    JSON.stringify(manifest, null, 2).replace(/\[\s+((?:-?[\d.]+,?\s*)+)\]/g, (_, list) => '[' + list.trim().split(/,\s*/).join(', ') + ']') + '\n',
  );
console.log(`${built.length} books, ${mb(total)} in all, in ${((performance.now() - started) / 1000).toFixed(1)} s.`);
console.log(whole ? `Site ready in ${out}` : `Books only, in ${out}. Build web/app first for a complete site.`);
