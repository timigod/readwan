// Build the web app and release server first. Run with --fast or --commercial.
// Every run uses a new database and fresh browser contexts. Only source media is cached.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { crc32, createGzip, deflateSync } from 'node:zlib';
import { upstream, MODELS } from '../web/app/e2e/upstream.mjs';

const root = resolve(import.meta.dirname, '..');
const app = resolve(process.env.READWAN_APP_DIR || join(root, 'web/app'));
const require = createRequire(join(app, 'package.json'));
const sharp = require('sharp');
const { chromium, webkit } = require('playwright');
const { zipSync, strToU8 } = require('fflate');
const mode = process.argv[2];
assert(['--fast', '--commercial'].includes(mode), 'Expected --fast or --commercial');
const large = mode === '--commercial';
const bin = resolve(root, process.env.CARGO_TARGET_DIR || 'target', 'release/readwan');
const cache = join(tmpdir(), 'readwan-media-fixtures', 'v3-' + mode.slice(2));
const names = [
  'M1-comic-pdf-icc',
  'M2-mixed-pdf-nonlinear',
  'M3-heavy-cbz',
  'M4-printed-manhwa-under-webtoon',
  'M5-true-webtoon-strip',
  'M6-cbr-rar4',
  'M6-cbr-rar5',
  'M7-commercial-epub',
];
const counts = large ? [130, 452, 48, 300, 108, 12, 12, 60] : [6, 50, 5, 12, 24, 2, 2, 6];
const files = names.map((name, i) =>
  join(
    ['Comics', 'Books', 'Comics', 'Webtoons', 'Webtoons', 'Comics', 'Comics', 'Books'][i],
    name + ['.pdf', '.pdf', '.cbz', '.cbz', '.cbz', '.cbr', '.cbr', '.epub'][i],
  ),
);
const source = (i) => join(cache, files[i]);
const recorded = new Date(2020, 0, 1);
const zip = (entries) => zipSync(entries, { level: 0, mtime: recorded });
const pageName = (i) => String(i + 1).padStart(4, '0') + '.jpg';
const MiB = 1 << 20;

async function jpeg(width, height, quality, seed) {
  const pixels = Buffer.alloc(width * height * 3);
  let state = seed;
  for (let i = 0; i < pixels.length; i++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    pixels[i] = (state >>> 24) ^ ((i / 3 / width) & 255);
  }
  // Registration bars make actual paint and cumulative drift measurable in screenshots.
  const bar = seed === 17 ? [15, 30, 240] : [245, 25, 20];
  for (let y = Math.floor(height * 0.4); y < height * 0.6; y++)
    for (let x = Math.floor(width * 0.18); x < width * 0.29; x++) pixels.set(bar, (width * y + x) * 3);
  return sharp(pixels, { raw: { width, height, channels: 3 } })
    .jpeg({ quality })
    .toBuffer();
}

// Scatter the page dictionaries among unique full-bleed images. A classic xref
// and a flat Kids array force the last-page check to walk the entire input.
function pdf(path, n, jpg, width, height, profile, mixed) {
  const fd = fs.openSync(path, 'w');
  let pos = 0;
  const offsets = [0];
  const write = (data) => {
    pos += fs.writeSync(fd, data);
  };
  function object(id, body, bytes) {
    offsets[id] = pos;
    write(id + ' 0 obj\n');
    if (bytes) {
      write('<< ' + body + ' /Length ' + bytes.length + ' >>\nstream\n');
      write(bytes);
      write('\nendstream');
    } else write(body);
    write('\nendobj\n');
  }
  try {
    write('%PDF-1.7\n');
    object(1, '<< /Type /Catalog /Pages 2 0 R >>');
    const kids = Array.from({ length: n }, (_, i) => 5 + 3 * i + ' 0 R');
    object(2, '<< /Type /Pages /Count ' + n + ' /Kids [' + kids.join(' ') + '] >>');
    object(3, '/N 3 /Alternate /DeviceRGB /Filter /FlateDecode', deflateSync(profile));
    object(4, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
    for (let i = 0; i < n; i++) {
      const id = 5 + i * 3;
      object(
        id,
        '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 400 600] /CropBox [0 0 400 599.999] /Annots [] ' +
          '/Resources << /Font << /F 4 0 R >> /XObject << /Im ' +
          (id + 2) +
          ' 0 R >> >> /Contents ' +
          (id + 1) +
          ' 0 R >>',
      );
      const ink =
        'q 400 0 0 600 0 0 cm /Im Do Q' +
        (mixed ? ' BT /F 14 Tf 15 570 Td (Witness page ' + (i + 1) + '.) Tj ET' : '');
      object(id + 1, '', Buffer.from(ink));
      const marker = Buffer.from([255, 254, 0, 6, 0, 0, i >> 8, i & 255]);
      object(
        id + 2,
        '/Type /XObject /Subtype /Image /Width ' +
          width +
          ' /Height ' +
          height +
          ' /ColorSpace [/ICCBased 3 0 R] /BitsPerComponent 8 /Filter [/DCTDecode]',
        Buffer.concat([jpg.subarray(0, 2), marker, jpg.subarray(2)]),
      );
    }
    const xref = pos;
    write('xref\n0 ' + offsets.length + '\n0000000000 65535 f \n');
    for (const offset of offsets.slice(1)) write(String(offset).padStart(10, '0') + ' 00000 n \n');
    write('trailer\n<< /Root 1 0 R /Size ' + offsets.length + ' >>\nstartxref\n' + xref + '\n%%EOF\n');
  } finally {
    fs.closeSync(fd);
  }
}

const le = (n, size = 4) => {
  const b = Buffer.alloc(size);
  b.writeUIntLE(n, 0, size);
  return b;
};
function vint(n) {
  const bytes = [];
  while (n >= 128) {
    bytes.push(128 | (n & 127));
    n >>>= 7;
  }
  return Buffer.from([...bytes, n]);
}

// Stored records, including file CRCs and real end markers, need no RAR binary.
function rar(entries, five) {
  const out = [Buffer.from(five ? '526172211a070100' : '526172211a0700', 'hex')];
  const header = (type, flags, ...fields) => {
    let body = Buffer.concat(fields);
    if (five) {
      body = Buffer.concat([vint(type), vint(flags), body]);
      body = Buffer.concat([vint(body.length), body]);
      out.push(le(crc32(body)), body);
    } else {
      body = Buffer.concat([le(type, 1), le(flags, 2), le(7 + body.length, 2), body]);
      out.push(le(crc32(body) & 65535, 2), body);
    }
  };
  if (five) header(1, 0, vint(0));
  else header(0x73, 0, Buffer.alloc(6));
  for (const [name, bytes] of Object.entries(entries)) {
    const len = bytes.length;
    if (five)
      header(
        2,
        2,
        vint(len),
        vint(4),
        vint(len),
        vint(0),
        le(crc32(bytes)),
        vint(0),
        vint(1),
        vint(name.length),
        Buffer.from(name),
      );
    else
      header(
        0x74,
        0x8000,
        le(len),
        le(len),
        le(2, 1),
        le(crc32(bytes)),
        le(0),
        Buffer.from([20, 48]),
        le(name.length, 2),
        le(32),
        Buffer.from(name),
      );
    out.push(bytes);
  }
  if (five) header(5, 0, vint(0));
  else header(0x7b, 0);
  return Buffer.concat(out);
}

function epub(n, cover) {
  const entries = {
    mimetype: strToU8('application/epub+zip'),
    'META-INF/container.xml': strToU8(
      '<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="book.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
    ),
    'art.jpg': cover,
  };
  const page = (body) =>
    strToU8(
      '<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><head><title>Harbour</title></head><body>' +
        body +
        '</body></html>',
    );
  let manifest =
    '<item id="art" properties="cover-image" href="art.jpg" media-type="image/jpeg"/><item id="nav" properties="nav" href="nav.xhtml" media-type="application/xhtml+xml"/>';
  let spine = '',
    nav = '';
  for (let i = 1; i <= n; i++) {
    manifest += '<item id="c' + i + '" href="' + i + '.xhtml" media-type="application/xhtml+xml"/>';
    spine += '<itemref idref="c' + i + '"/>';
    nav += '<li><a href="' + i + '.xhtml">Chapter ' + i + '</a></li>';
    entries[i + '.xhtml'] = [
      page(
        '<h1>Chapter ' +
          i +
          '</h1>' +
          '<p>The tide had turned. A blue sail appeared at the mouth of the harbour.</p>'.repeat(80) +
          '<img src="art.jpg" alt="Sail"/>',
      ),
      { level: 6 },
    ];
  }
  entries['nav.xhtml'] = page('<nav epub:type="toc"><ol>' + nav + '</ol></nav>');
  entries['book.opf'] = strToU8(
    '<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="uid">urn:readwan:harbour</dc:identifier><dc:title>' +
      names[7] +
      '</dc:title><dc:language>en</dc:language><meta property="dcterms:modified">2020-01-01T00:00:00Z</meta></metadata><manifest>' +
      manifest +
      '</manifest><spine>' +
      spine +
      '</spine></package>',
  );
  return zip(entries);
}

async function fixtures() {
  if (files.every((_, i) => fs.existsSync(source(i)))) return;
  const tagged = await sharp({ create: { width: 4, height: 4, channels: 3, background: 'blue' } })
    .withIccProfile('srgb')
    .jpeg()
    .toBuffer();
  const { icc } = await sharp(tagged).metadata();
  assert(icc);
  const normal = await jpeg(large ? 800 : 320, large ? 1200 : 480, 35, 13);
  const tall = await jpeg(large ? 480 : 144, large ? 4320 : 1296, 30, 14);
  const heavyPage = (seed) => jpeg(large ? 1800 : 1260, large ? 2700 : 1890, large ? 94 : 82, seed);
  const heavy = await heavyPage(15),
    odd = await heavyPage(17);
  if (large) assert(heavy.length > 2 * MiB);
  for (let i = 0; i < files.length; i++) {
    const dest = source(i);
    if (fs.existsSync(dest)) continue;
    fs.mkdirSync(dirname(dest), { recursive: true });
    const scratch = dest + '.' + process.pid;
    if (i < 2) {
      const width = large ? (i === 1 ? 1000 : 1500) : 400;
      pdf(
        scratch,
        counts[i],
        await jpeg(width, width * 1.5, i === 1 ? 31 : 70, 42),
        width,
        width * 1.5,
        icc,
        i === 1,
      );
    } else if (i === 7) fs.writeFileSync(scratch, epub(counts[i], normal));
    else {
      const entries = {};
      const alt = i === 2 && large ? await jpeg(2700, 1800, 94, 16) : null;
      for (let j = 0; j < counts[i]; j++) {
        entries[pageName(j)] =
          i === 2
            ? alt && [24, 36].includes(j)
              ? alt
              : j % 2
                ? odd
                : heavy
            : i === 4 && j >= 8
              ? tall
              : i >= 5 && large
                ? heavy
                : normal;
      }
      entries['ComicInfo.xml'] = strToU8(
        '<ComicInfo><Title>' + names[i] + '</Title><Manga>No</Manga></ComicInfo>',
      );
      fs.writeFileSync(scratch, i >= 5 ? rar(entries, i === 6) : zip(entries));
    }
    fs.renameSync(scratch, dest);
  }
}
await fixtures();

async function transport(path) {
  const { getDocument, PDFDataRangeTransport } = await import(
    join(app, 'node_modules/pdfjs-dist/legacy/build/pdf.mjs')
  );
  const fd = fs.openSync(path, 'r'),
    size = fs.fstatSync(fd).size;
  let reads = 0,
    bytes = 0;
  const read = (a, b) => {
    const buf = new Uint8Array(b - a);
    assert.equal(fs.readSync(fd, buf, 0, buf.length, a), buf.length);
    reads++;
    bytes += buf.length;
    return buf;
  };
  class Transport extends PDFDataRangeTransport {
    requestDataRange(a, b) {
      queueMicrotask(() => this.onDataRange(a, read(a, b)));
    }
  }
  const chunk = 1 << 18;
  const task = getDocument({
    range: new Transport(size, read(0, Math.min(chunk, size))),
    rangeChunkSize: chunk,
    disableAutoFetch: true,
    disableStream: true,
    verbosity: 0,
  });
  try {
    const doc = await task.promise;
    const startup = { reads, bytes };
    assert.equal(doc.numPages, counts[1]);
    for (const n of [1, doc.numPages]) {
      const page = await doc.getPage(n);
      const text = await page.getTextContent();
      assert(text.items.some((item) => item.str === 'Witness page ' + n + '.'));
    }
    return startup;
  } finally {
    await task.destroy();
    fs.closeSync(fd);
  }
}

// One bucket across all TCP connections, including scripts, covers and prefetch.
// Reserve each small packet before sleeping so simultaneous requests share capacity.
async function lte() {
  const rate = 15e6 / 8 / 1000,
    burst = 16 * 1024;
  let tokens = burst,
    last = performance.now();
  const requests = [];
  const pending = new Set();
  const proxy = http.createServer(async (req, res) => {
    pending.add(res);
    res.once('close', () => pending.delete(res));
    const upstream = http.request(
      new URL(req.url, proxy.target),
      { method: req.method, headers: req.headers, agent: false },
      async (response) => {
        const row = {
          url: req.url,
          status: response.statusCode,
          range: req.headers.range,
          bytes: 0,
          length: Number(response.headers['content-length']),
        };
        requests.push(row);
        try {
          // Match an HTTP edge with gzip for static reader code. File ranges and
          // media always go through unchanged, and the bucket charges wire bytes.
          const headers = { ...response.headers };
          let body = response;
          if (
            /\.(?:m?js|css|wasm)$/.test(req.url) &&
            !headers['content-encoding'] &&
            !row.range &&
            req.headers['accept-encoding']?.includes('gzip')
          ) {
            delete headers['content-length'];
            headers['content-encoding'] = 'gzip';
            body = response.pipe(createGzip({ level: 3 }));
          }
          await sleep(50);
          res.writeHead(response.statusCode, headers);
          for await (const data of body) {
            for (let i = 0; i < data.length; i += burst) {
              if (res.destroyed) return;
              const part = data.subarray(i, i + burst);
              const now = performance.now();
              tokens = Math.min(burst, tokens + (now - last) * rate) - part.length;
              last = now;
              if (tokens < 0) await sleep(-tokens / rate);
              row.bytes += part.length;
              res.write(part);
            }
          }
          res.end();
        } catch {
          res.destroy();
        }
      },
    );
    upstream.on('error', () => res.destroy());
    res.on('close', () => upstream.destroy());
    req.pipe(upstream);
  });
  proxy.keepAliveTimeout = 60_000;
  proxy.headersTimeout = 65_000;
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  // A page's networkidle can fire before another shelf starts loading its
  // covers. Drain the shared link before timing a cold open in any context.
  async function idle() {
    const deadline = performance.now() + 30000;
    while (pending.size || tokens + (performance.now() - last) * rate < burst) {
      assert(performance.now() < deadline, 'The LTE link did not drain');
      await sleep(20);
    }
  }
  return { proxy, requests, idle, url: 'http://127.0.0.1:' + proxy.address().port };
}

async function digest(path) {
  const hash = createHash('sha256');
  for await (const chunk of fs.createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

async function checkShelf(server, data, up) {
  const response = await fetch(server + '/api/library');
  assert(response.ok, 'library ' + response.status);
  const { items } = await response.json();
  assert.equal(items.length, files.length, JSON.stringify(items.map((x) => x.title)));
  const rows = names.map((name, i) => {
    const row = items.find((x) => x.title === name);
    assert(row, 'missing ' + name + ' in ' + items.map((x) => x.title));
    assert.equal(
      row.format,
      ['comic', 'pdf', 'comic', 'comic', 'webtoon', 'comic', 'comic', 'epub'][i],
      name,
    );
    if (i !== 7) assert.equal(row.pageCount, counts[i], name);
    if (i === 3) assert.equal(row.defaultDirection, 'ltr');
    if (i !== 1) assert(row.hasCover, name);
    assert.equal(
      row.formatFamily,
      ['comic', 'book', 'comic', 'comic', 'webtoon', 'comic', 'comic', 'book'][i],
      name,
    );
    assert.equal(
      row.unitKind,
      ['issue', 'book', 'issue', 'issue', 'chapter', 'issue', 'issue', 'book'][i],
      name,
    );
    return row;
  });
  const url = (i) => server + '/api/editions/' + rows[i].editionId;
  for (const i of [0, 5, 6]) {
    const cover = await fetch(url(i) + '/cover');
    assert(cover.ok);
    assert((await sharp(Buffer.from(await cover.arrayBuffer())).metadata()).width > 0);
    const res = await fetch(url(i) + '/file', { headers: { Range: 'bytes=0-3' } });
    assert.equal(res.status, 206);
    assert.equal(Buffer.from(await res.arrayBuffer()).toString('hex'), '504b0304');
  }
  const page = Buffer.from(await (await fetch(url(0) + '/pages/0')).arrayBuffer());
  assert((await sharp(page).metadata()).icc);
  const sample = fs.openSync(source(0), 'r'),
    head = Buffer.alloc(page.length + 8192);
  fs.readSync(sample, head);
  fs.closeSync(sample);
  const start = head.indexOf(Buffer.from([255, 216, 255, 254]));
  const original = head.subarray(start, head.indexOf(Buffer.from([255, 217]), start) + 2);
  const marker = page.indexOf('ICC_PROFILE\0');
  assert(marker > 4 && start > 0);
  assert(
    Buffer.concat([
      page.subarray(0, marker - 4),
      page.subarray(marker - 2 + page.readUInt16BE(marker - 2)),
    ]).equals(original),
    'JPEG scan changed',
  );
  const packed = join(data, 'converted', rows[1].editionId + '.pdf');
  console.log(
    'Lossless JPEG with ICC',
    rows[0].pageCount,
    'pages,',
    fs.statSync(source(0)).size,
    'PDF bytes',
  );
  assert.equal(await digest(packed), rows[1].contentHash);
  assert.notEqual(rows[1].contentHash, await digest(source(1)));
  const before = await transport(source(1)),
    after = await transport(packed);
  console.log('PDF.js document startup', JSON.stringify({ pages: counts[1], before, after }));
  if (large) assert(before.reads > 100 && before.bytes > 50 * MiB);
  assert(after.reads <= 8 && after.bytes <= 2 * MiB);
  const currentPage = counts[1] - 2;
  if (large) assert(rows[1].byteLength > 65 * MiB);
  const answer = await fetch(server + '/api/companion/ask', {
    method: 'POST',
    headers: { Origin: server, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      threadId: 'media',
      editionId: rows[1].editionId,
      editionHash: rows[1].contentHash,
      format: 'pdf',
      direction: 'ltr',
      taskId: 'discuss',
      locator: { pageIndex: currentPage - 1 },
      horizonFraction: currentPage / counts[1],
      horizonLabel: 'p. ' + currentPage,
      currentPage,
      focus: { kind: 'book' },
      before: [],
      history: [],
      question: 'What is on this page?',
      scope: 'through_here',
    }),
  });
  const body = await answer.text();
  assert(answer.ok && body.includes('"type":"complete"'), 'Ask ' + answer.status);
  const book = up.asked.at(-1)?.book;
  assert(
    book?.includes('Witness page ' + currentPage + '.') &&
      !book.includes('Witness page ' + (currentPage + 1) + '.'),
    'Ask horizon',
  );
  console.log('Ask grounded', rows[1].byteLength, 'bytes, through page', currentPage);
  console.log('PASS', names.slice(3, 7).join(', '));
  return rows;
}

async function paintedBar(page, blue) {
  const deadline = performance.now() + 6000;
  do {
    const shot = await page.screenshot({ clip: { x: 0, y: 415, width: 160, height: 14 } });
    const rgb = await sharp(shot).removeAlpha().raw().toBuffer();
    let run = 0;
    for (let x = 0; x < 160; x++) {
      let match = 0;
      for (let y = 0; y < 14; y++) {
        const j = (y * 160 + x) * 3;
        if ((rgb[j] - rgb[j + 2]) * (blue ? -1 : 1) > 120) match++;
      }
      run = match >= 10 ? run + 1 : 0;
      if (run === 10) return x - 9;
    }
    await sleep(30);
  } while (performance.now() < deadline);
  assert.fail('The page registration bar was not painted');
}

async function shelf(browser, proxy, row) {
  const p = await browser.newPage({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    serviceWorkers: 'block',
  });
  p.setDefaultTimeout(30000);
  const errors = [];
  p.on('pageerror', (e) => errors.push(e.message));
  await p.goto(proxy.url + '/#library');
  const link = p.locator('.shelf a[data-book="' + row.editionId + '"]').first();
  await link.waitFor();
  await p.waitForLoadState('networkidle');
  return { p, link, errors };
}

async function open(browser, proxy, row, i, { p, link, errors }) {
  try {
    await proxy.idle();
    const start = proxy.requests.length;
    const elapsed = await link.evaluate(async (link, i) => {
      const started = performance.now();
      link.click();
      while (performance.now() - started < 10000) {
        await new Promise(requestAnimationFrame);
        const stage = document.querySelector('#stage');
        if (!stage || document.querySelector('.busy')) continue;
        if (i === 7) {
          if (!stage.dataset.ready || !stage.querySelector('iframe')) continue;
        } else {
          const canvas = stage.querySelector(i === 1 ? '.opening-preview, .pdf-page canvas' : 'canvas');
          if (!canvas?.width || !canvas.height || !canvas.getBoundingClientRect().width) continue;
          const sample = document.createElement('canvas');
          sample.width = sample.height = 48;
          const context = sample.getContext('2d');
          context.drawImage(canvas, 0, 0, 48, 48);
          const pixels = context.getImageData(0, 0, 48, 48).data;
          let reds = 0;
          for (let k = 0; k < pixels.length; k += 4) if (pixels[k] - pixels[k + 2] > 120) reds++;
          if (reds < 10) continue;
        }
        await new Promise(requestAnimationFrame);
        return performance.now() - started;
      }
      throw Error('No reading frame: ' + document.body.innerText.slice(0, 100));
    }, i);
    const requests = proxy.requests.slice(start).filter((r) => r.url.includes(row.editionId));
    const ranges = requests.filter((r) => r.url.endsWith('/file'));
    const bytes = ranges.reduce((n, r) => n + r.length, 0);
    console.log(
      browser.browserType().name(),
      names[i],
      Math.round(elapsed) + 'ms',
      i === 1 ? JSON.stringify({ reads: ranges.length, bytes }) : '',
    );
    if (i === 7) {
      const transfers = await p.evaluate(() =>
        performance
          .getEntriesByType('resource')
          .filter((r) => r.name.endsWith('/file') || r.name.includes('/assets/controller-'))
          .map((r) => ({
            file: r.name.split('/').pop(),
            ms: Math.round(r.duration),
            bytes: r.encodedBodySize,
          })),
      );
      console.log('EPUB transfers', JSON.stringify(transfers));
    }
    if (i !== 7) await paintedBar(p, false);
    else {
      const shot = await p.screenshot({ clip: { x: 40, y: 250, width: 310, height: 300 } });
      assert((await sharp(shot).stats()).channels[0].stdev > 10, 'Blank EPUB');
    }
    if (i === 1) {
      assert(ranges.length > 0 && ranges.length <= 8 && bytes <= 2 * MiB, JSON.stringify(ranges));
      assert(ranges.every((r) => r.range && r.status === 206));
    }
    if (i === 2) {
      const resized = requests.find((r) => r.url.includes('/pages/0?w='));
      assert(
        resized && resized.status === 200 && resized.length < fs.statSync(source(i)).size / counts[i],
        JSON.stringify(requests),
      );
      console.log('Resized page', resized.length, 'bytes');
      if (await p.locator('body.controls').count()) await p.touchscreen.tap(195, 422);
      await p.waitForTimeout(400);
      const initial = await paintedBar(p, false);
      const turns = large ? 20 : 3;
      for (let n = 1; n <= turns; n++) {
        await p.keyboard.press('ArrowRight');
        await p.locator('#stage[data-page="' + n + '"]').waitFor();
        // The page counter changes at the start of the 220 ms slide.
        // Compare final registration, after the animation has been composited.
        await p.waitForTimeout(230);
        await p.evaluate(
          () => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))),
        );
        assert.equal(await paintedBar(p, !!(n % 2)), initial, 'turn drift');
      }
      console.log('PASS', turns, 'turns, 0 px drift');
    }
    assert.deepEqual(errors, []);
    // Linux WebKit runs software Cairo compositing without a GPU, so give its
    // wall-clock cold-open cap 2x headroom while keeping Chromium, macOS WebKit,
    // and every byte, range-read, drift and rendering assertion strict.
    const softwareWebkit = process.platform === 'linux' && browser.browserType().name() === 'webkit';
    const limit = (i === 1 ? 4000 : 2000) * (softwareWebkit ? 2 : 1);
    assert(elapsed <= limit, names[i] + ' cold open (' + Math.round(elapsed) + 'ms > ' + limit + 'ms)');
  } finally {
    await p.close();
    if (i === 2) {
      const reset = await fetch(proxy.url + '/api/editions/' + row.editionId + '/completion', {
        method: 'POST',
        headers: { Origin: proxy.url, 'Content-Type': 'application/json' },
        body: JSON.stringify({ completed: false, resetProgress: true }),
      });
      assert(reset.ok);
    }
  }
}

const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('READWAN_')));
const work = fs.mkdtempSync(join(tmpdir(), 'readwan-gate-'));
const data = join(work, 'data'),
  library = join(work, 'imports');
const up = await upstream(),
  proxy = await lte();
let server;
try {
  console.log('Gate B', mode, '15 Mbps / 50 ms RTT');
  for (const [i, name] of files.entries()) {
    const file = join(library, name);
    fs.mkdirSync(dirname(file), { recursive: true });
    fs.copyFileSync(source(i), file, fs.constants.COPYFILE_FICLONE);
  }
  execFileSync(bin, ['import', library, '--data-dir', data], { stdio: 'inherit', env });
  server = spawn(
    bin,
    [
      'serve',
      '--bind',
      '127.0.0.1:0',
      '--public-url',
      proxy.url,
      '--web-dir',
      join(app, 'dist'),
      '--data-dir',
      data,
      '--ask-url',
      up.url + '/v1',
      '--ask-model',
      MODELS[0].id,
    ],
    { stdio: ['ignore', 'pipe', 'inherit'], env },
  );
  const line = await Promise.race([
    once(server.stdout, 'data').then(([b]) => String(b)),
    once(server, 'exit').then(() => {
      throw Error('Server stopped');
    }),
  ]);
  proxy.proxy.target = line.match(/http:\/\/127\.0\.0\.1:\d+/)[0];
  const rows = await checkShelf(proxy.url, data, up);
  const failures = [];
  for (const type of [chromium, webkit]) {
    const browser = await type.launch();
    try {
      // Keep one cold tab at a time. The last case starts speculative page downloads.
      for (const i of [0, 1, 7, 2]) {
        try {
          await open(browser, proxy, rows[i], i, await shelf(browser, proxy, rows[i]));
        } catch (error) {
          failures.push(type.name() + ' ' + names[i] + ' ' + error.message);
          console.error('FAIL', failures.at(-1));
        }
      }
    } finally {
      await browser.close();
    }
  }
  assert.deepEqual(failures, []);
  console.log('PASS Gate B', mode);
} finally {
  proxy.proxy.close();
  proxy.proxy.closeAllConnections();
  up.close();
  if (server?.pid && server.exitCode === null && server.signalCode === null) {
    const cmd = execFileSync('ps', ['-o', 'pid,ppid,cmd', '-p', String(server.pid)], { encoding: 'utf8' });
    assert(cmd.includes(bin));
    server.kill('SIGTERM');
    await once(server, 'exit');
  }
  fs.rmSync(work, { recursive: true, force: true });
}
