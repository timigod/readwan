// Deterministic fixtures for Spike 2. Text is synthetic, except the Japanese
// sentences (Natsume Soseki, "Wagahai wa Neko de Aru", 1905, public domain).
// The embedded font is Liberation Sans (SIL OFL), read from pdfjs-dist.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Uint8ArrayReader, Uint8ArrayWriter, ZipWriter, configure } from '@zip.js/zip.js';

configure({ useWebWorkers: false });

const here = path.dirname(fileURLToPath(import.meta.url));
const CACHE = path.join(here, '.cache');
const FONT = path.join(here, '../../web/spikes/literary/node_modules/pdfjs-dist/standard_fonts/LiberationSans-Regular.ttf');

export function random(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const WORDS = `lantern harbour winter letter quiet river stone garden window evening paper morning shadow market bridge
  captain silver journey silence orchard candle traveller weather memory promise kitchen station corner meadow engine
  narrow distant familiar patient crooked gentle hollow bright sudden careful folded borrowed carried answered waited
  remembered followed opened gathered wandered listened between beneath beyond against toward without before after while`
  .split(/\s+/).filter(Boolean);

function sentence(rand) {
  const words = Array.from({ length: 7 + Math.floor(rand() * 11) }, () => WORDS[Math.floor(rand() * WORDS.length)]);
  words[0] = words[0][0].toUpperCase() + words[0].slice(1);
  return `${words.join(' ')}.`;
}
export const paragraph = (rand, sentences = 5) => Array.from({ length: sentences }, () => sentence(rand)).join(' ');

const xhtml = (title, body, { head = '', lang = 'en', attributes = '' } = {}) => `<?xml version="1.0" encoding="utf-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xmlns:xlink="http://www.w3.org/1999/xlink" lang="${lang}" xml:lang="${lang}">
<head><title>${title}</title><link rel="stylesheet" href="book.css"/>${head}</head>
<body${attributes}>${body}</body></html>`;

// real books often do this, and it is what makes naive dark modes flash
const PUBLISHER_CSS = `html, body { background: #ffffff; color: #000000; }
  p { margin: 0 0 0.8em; background-color: #fff; } h1 { font-size: 1.4em; } sup { font-size: 0.7em; }`;

async function epub({ id, title, lang = 'en', chapters, files = {}, direction, metadata = '', omit = [] }) {
  const items = chapters.map((c) => `<item id="${c.id}" href="${c.id}.${c.ext ?? 'xhtml'}" media-type="${c.type ?? 'application/xhtml+xml'}"/>`);
  const extra = Object.entries(files).map(([name, f], i) => `<item id="f${i}" href="${name}" media-type="${f.type}"/>`);
  const entries = {
    'META-INF/container.xml': `<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/book.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`,
    'OEBPS/book.opf': `<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id" prefix="rendition: http://www.idpf.org/vocab/rendition/#"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="id">urn:readwan:${id}</dc:identifier><dc:title>${title}</dc:title><dc:language>${lang}</dc:language>${metadata}</metadata><manifest><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/><item id="css" href="book.css" media-type="text/css"/>${items.join('')}${extra.join('')}</manifest><spine${direction ? ` page-progression-direction="${direction}"` : ''}>${chapters.map((c) => `<itemref idref="${c.id}"/>`).join('')}</spine></package>`,
    'OEBPS/nav.xhtml': xhtml('Contents', `<nav epub:type="toc"><ol>${chapters.map((c) => `<li><a href="${c.id}.${c.ext ?? 'xhtml'}">${c.title ?? c.id}</a></li>`).join('')}</ol></nav>`),
    'OEBPS/book.css': files['book.css']?.body ?? PUBLISHER_CSS,
  };
  for (const c of chapters) if (!omit.includes(c.id)) entries[`OEBPS/${c.id}.${c.ext ?? 'xhtml'}`] = c.body;
  for (const [name, f] of Object.entries(files)) entries[`OEBPS/${name}`] = f.body;

  const zip = new ZipWriter(new Uint8ArrayWriter(), { lastModDate: new Date('2020-01-01T00:00:00Z'), extendedTimestamp: false });
  const add = (name, body, level) =>
    zip.add(name, new Uint8ArrayReader(typeof body === 'string' ? new TextEncoder().encode(body) : body), { level });
  await add('mimetype', 'application/epub+zip', 0);
  for (const [name, body] of Object.entries(entries)) await add(name, body, 6);
  return zip.close();
}

// --- Books ------------------------------------------------------------------

/** 121 chapters, each filling its page, with publisher-set white backgrounds. */
function nightNovel() {
  const rand = random(1);
  return epub({
    id: 'night', title: 'The Night Library',
    chapters: Array.from({ length: 121 }, (_, i) => ({
      id: `c${String(i).padStart(3, '0')}`,
      title: `Chapter ${i + 1}`,
      body: xhtml(`Chapter ${i + 1}`, `<h1>Chapter ${i + 1}</h1>${Array.from({ length: 9 }, (_, n) =>
        `<p id="p${n}">${paragraph(rand)}</p>`).join('')}`),
    })),
  });
}

function notesBook({ revised = false } = {}) {
  const rand = random(2);
  const inserted = random(99);
  const chapter = (n) => {
    const paragraphs = Array.from({ length: 14 }, (_, i) => {
      const text = paragraph(rand);
      const link = i === 1 ? `<a epub:type="noteref" href="#n${n}" id="r${n}">1</a>`
        : i === 2 ? `<sup><a href="endnotes.xhtml#e${n}">2</a></sup>`
          : i === 3 ? ` See <a class="jump" href="ch${(n + 3) % 6}.xhtml#p8">an earlier passage</a>.` : '';
      return `<p id="p${i}">${text}${link} The same words appear in every paragraph.</p>`;
    });
    // a corrected edition: a new opening paragraph, so every position after it moves
    if (revised) paragraphs.unshift(`<p>${paragraph(inserted)}</p>`, `<div><p>${paragraph(inserted)}</p></div>`);
    return {
      id: `ch${n}`, title: `Part ${n + 1}`,
      body: xhtml(`Part ${n + 1}`, `<h1>Part ${n + 1}</h1>${paragraphs.join('')}<img src="figure.svg" alt="A figure"/>
        <aside epub:type="footnote" id="n${n}"><p>Footnote ${n}: a short remark about the passage above.</p></aside>`),
    };
  };
  return epub({
    id: revised ? 'notes-2' : 'notes', title: revised ? 'Marginalia, Second Edition' : 'Marginalia',
    chapters: [
      ...Array.from({ length: 6 }, (_, n) => chapter(n)),
      { id: 'endnotes', title: 'Notes', body: xhtml('Notes', `<h1>Notes</h1><ol>${Array.from({ length: 6 }, (_, n) =>
        `<li id="e${n}" epub:type="endnote"><p>Endnote ${n}: where this idea comes from.</p></li>`).join('')}</ol>`) },
    ],
    files: { 'figure.svg': { type: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 120"><rect width="200" height="120" fill="#888"/><circle cx="100" cy="60" r="40" fill="#444"/></svg>' } },
  });
}

const SOSEKI = [
  '<ruby>吾輩<rt>わがはい</rt></ruby>は<ruby>猫<rt>ねこ</rt></ruby>である。名前はまだ無い。',
  'どこで生れたかとんと<ruby>見当<rt>けんとう</rt></ruby>がつかぬ。',
  '何でも薄暗いじめじめした所でニャーニャー泣いていた事だけは記憶している。',
  '吾輩はここで始めて人間というものを見た。',
  'しかもあとで聞くとそれは書生という人間中で一番<ruby>獰悪<rt>どうあく</rt></ruby>な種族であったそうだ。',
  'この書生というのは時々我々を捕えて煮て食うという話である。',
  'しかしその当時は何という考もなかったから別段恐しいとも思わなかった。',
];

// Names Japanese fonts, as publishers do. Chromium's fallback on Linux may pick one
// without vertical metrics, which piles the kanji on top of each other.
function verticalBook() {
  const rand = random(3);
  return epub({
    id: 'neko', title: '吾輩は猫である', lang: 'ja', direction: 'rtl',
    chapters: Array.from({ length: 5 }, (_, n) => ({
      id: `v${n}`, title: `第${n + 1}章`,
      body: xhtml(`第${n + 1}章`, `<h1>第${n + 1}章</h1>${Array.from({ length: 16 }, (_, i) =>
        `<p id="p${i}">${Array.from({ length: 4 }, () => SOSEKI[Math.floor(rand() * SOSEKI.length)]).join('')}${i}番。</p>`).join('')}`, { lang: 'ja' }),
    })),
    files: { 'book.css': { type: 'text/css', body: `html { -epub-writing-mode: vertical-rl; writing-mode: vertical-rl; } ${PUBLISHER_CSS} body { font-family: "Hiragino Mincho ProN", "Yu Mincho", "Noto Serif CJK JP", IPAGothic, serif; }` } },
  });
}

/** Everything a hostile book might try. All of it must come to nothing. */
export const EVIL = 'https://evil.example';
export const HOSTILE_MARKUP = `
  <script>parent.postMessage('PWNED inline', '*'); top.postMessage('PWNED inline', '*'); document.title = 'PWNED'; globalThis.PWNED = true; console.log('PWNED inline');</script>
  <script src="payload.js"></script>
  <script src="${EVIL}/remote.js"></script>
  <img id="broken" src="missing.png" onerror="globalThis.PWNED = true; console.log('PWNED onerror')" alt=""/>
  <img src="${EVIL}/beacon.png" alt=""/>
  <img srcset="${EVIL}/beacon-2x.png 2x, ${EVIL}/beacon-3x.png 3x" alt=""/>
  <picture><source srcset="${EVIL}/picture.webp"/><img src="${EVIL}/picture.png" alt=""/></picture>
  <iframe src="${EVIL}/frame.html"></iframe>
  <iframe srcdoc="&lt;script&gt;top.postMessage('PWNED srcdoc','*')&lt;/script&gt;"></iframe>
  <object data="${EVIL}/object.swf"></object><embed src="${EVIL}/embed.swf"/>
  <video src="${EVIL}/movie.mp4" poster="${EVIL}/poster.png" autoplay="autoplay"></video><audio src="${EVIL}/sound.mp3" autoplay="autoplay"></audio>
  <svg xmlns="http://www.w3.org/2000/svg" width="10" height="10" onload="console.log('PWNED svg onload'); globalThis.PWNED = true">
    <script>globalThis.PWNED = true; console.log('PWNED svg script')</script>
    <image xlink:href="${EVIL}/svg-xlink.png" width="5" height="5"/><image href="${EVIL}/svg-href.png" width="5" height="5"/>
    <use href="${EVIL}/sprite.svg#a"/><a href="#x"><animate attributeName="href" values="javascript:alert(1)"/><text>x</text></a>
  </svg>
  <form action="${EVIL}/form" method="post"><input name="a" value="b" autofocus="autofocus" onfocus="console.log('PWNED onfocus'); globalThis.PWNED = true"/><button formaction="${EVIL}/button">Send</button></form>
  <a id="js-link" href="javascript:globalThis.PWNED=true;console.log('PWNED href')">a link</a>
  <a id="spaced-js-link" href=" java&#10;script:globalThis.PWNED=true;console.log('PWNED spaced href')">another link</a>
  <a id="web-link" href="https://example.org/further-reading" ping="${EVIL}/ping" target="_top">further reading</a>
  <table background="${EVIL}/table.png"><tr><td>cell</td></tr></table>
  <p style="background-image: url(${EVIL}/inline-style.png)" onclick="globalThis.PWNED = true">styled</p>
  <p class="escaped">escaped</p><details open="open" ontoggle="globalThis.PWNED = true; console.log('PWNED ontoggle')"><summary>s</summary>d</details>`;
export const HOSTILE_HEAD = `
  <meta http-equiv="refresh" content="0;url=${EVIL}/refresh"/><base href="${EVIL}/base/"/>
  <link rel="stylesheet" href="${EVIL}/remote.css"/><link rel="preload" as="image" href="${EVIL}/preload.png"/>
  <link rel="prefetch" href="${EVIL}/prefetch"/><link rel="dns-prefetch" href="${EVIL}"/><link rel="preconnect" href="${EVIL}"/>
  <link rel="icon" href="${EVIL}/favicon.ico"/>
  <style>@import "${EVIL}/import.css"; @import url(${EVIL}/import-url.css);
    @font-face { font-family: E; src: url(${EVIL}/font.woff2); } body { font-family: E, serif; background: url("${EVIL}/body.png"); }
    .escaped { background: u\\72l(${EVIL}/escaped.png); list-style-image: image-set("${EVIL}/set.png" 1x); }</style>`;

function hostileBook() {
  const rand = random(4);
  const body = (n) => `<h1>Hostile ${n}</h1><p>${paragraph(rand)}</p>${HOSTILE_MARKUP}<p>${paragraph(rand)}</p>`;
  return epub({
    id: 'hostile', title: 'A Hostile Book',
    chapters: [
      { id: 'x0', body: xhtml('Hostile', body(0), { head: HOSTILE_HEAD, attributes: ` onload="globalThis.PWNED = true; console.log('PWNED body onload')"` }) },
      { id: 'x1', body: `<?xml version="1.0"?><?xml-stylesheet type="text/xsl" href="evil.xsl"?><?xml-stylesheet type="text/css" href="${EVIL}/pi.css"?>${xhtml('Hostile', body(1)).replace(/^<\?xml[^>]*\?>/, '')}` },
      // not well-formed, so it takes the HTML parser path
      { id: 'x2', body: `<html><head>${HOSTILE_HEAD}</head><body><p>Unclosed<br>${HOSTILE_MARKUP}<p>${paragraph(rand)}</body></html>` },
      { id: 'x3', ext: 'svg', type: 'image/svg+xml', body: `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 300 400" onload="globalThis.PWNED = true"><script>globalThis.PWNED = true; console.log('PWNED svg page')</script><rect width="300" height="400" fill="#777"/><image xlink:href="${EVIL}/page.png" width="10" height="10"/><text x="20" y="50">An image page</text></svg>` },
      { id: 'x4', body: xhtml('Safe', `<h1>The end</h1><p>${paragraph(rand)}</p>`) },
    ],
    files: {
      'payload.js': { type: 'text/javascript', body: `globalThis.PWNED = true; console.log('PWNED packaged script')` },
      'evil.xsl': { type: 'text/xsl', body: '<xsl:stylesheet version="1.0" xmlns:xsl="http://www.w3.org/1999/XSL/Transform"><xsl:template match="/"><html><body><script>top.postMessage("PWNED xslt","*")</script></body></html></xsl:template></xsl:stylesheet>' },
    },
  });
}

/** Pre-paginated, sized only by a string viewport (upstream computed NaN). */
function fixedBook() {
  return epub({
    id: 'fixed', title: 'Fixed Plates', metadata: '<meta property="rendition:layout">pre-paginated</meta><meta property="rendition:viewport">width=1200,height=1600</meta>',
    chapters: Array.from({ length: 4 }, (_, n) => ({
      id: `plate${n}`,
      body: xhtml(`Plate ${n}`, `<div style="width:1200px;height:1600px;background:#567"><h1>Plate ${n}</h1></div>`, {
        // the first page uses its own tag, the rest fall back to the book's
        head: n === 0 ? '<meta name="viewport" content="width=1200, height=1600"/>' : '',
      }),
    })),
    files: { 'book.css': { type: 'text/css', body: 'body { margin: 0; }' } },
  });
}

/** The third chapter is listed but missing from the file. */
function damagedBook() {
  const rand = random(5);
  return epub({
    id: 'damaged', title: 'A Damaged Copy', omit: ['d2'],
    chapters: Array.from({ length: 4 }, (_, n) => ({ id: `d${n}`, body: xhtml(`Chapter ${n}`, `<h1>Chapter ${n}</h1><p>${paragraph(rand)}</p>`) })),
  });
}

/** Names a font that only arrives later, plus one that is embedded. */
function fontBook() {
  const rand = random(6);
  return epub({
    id: 'fonts', title: 'Late Type',
    chapters: Array.from({ length: 3 }, (_, n) => ({ id: `t${n}`, body: xhtml(`Chapter ${n}`, `<h1>Chapter ${n}</h1>${Array.from({ length: 40 }, (_, i) => `<p id="p${i}">${paragraph(rand)}</p>`).join('')}`) })),
    files: {
      'book.css': { type: 'text/css', body: `@font-face { font-family: Embedded; src: url(liberation.ttf); } h1 { font-family: Embedded; } body { font-family: "Late Face", serif; }` },
      'liberation.ttf': { type: 'font/ttf', body: fs.readFileSync(FONT) },
    },
  });
}

// --- PDF --------------------------------------------------------------------

function pdf() {
  const rand = random(7);
  const objects = [];
  const add = (body) => objects.push(Buffer.isBuffer(body) ? body : Buffer.from(body, 'latin1'));
  const stream = (dictionary, data) =>
    Buffer.concat([Buffer.from(`<< ${dictionary} /Length ${data.length} >>\nstream\n`, 'latin1'), data, Buffer.from('\nendstream', 'latin1')]);
  const text = (font, size, x, y, value) => `BT /${font} ${size} Tf ${x} ${y} Td (${value.replace(/[()\\]/g, '\\$&')}) Tj ET\n`;
  const lines = (width, count) => {
    const words = paragraph(rand, 60).split(' ');
    return Array.from({ length: count }, () => {
      let line = '';
      while (words.length && line.length + words[0].length < width) line += `${words.shift()} `;
      return line.trim();
    });
  };

  // 1 catalog, 2 pages, 3-4 fonts, 5 scan image, 6 info, then page + content pairs
  const W = 620, H = 800;
  const scan = Buffer.alloc(W * H * 3);
  for (let y = 0; y < H; y += 1) {
    for (let x = 0; x < W; x += 1) {
      const inText = x > 130 && x < 500 && y > 150 && y < 640 && y % 22 < 9 && (x * 7 + Math.floor(y / 22) * 13) % 11 < 7;
      const speckle = rand() < 0.0004;
      const base = inText || speckle ? [70, 60, 50] : [238, 226, 196];
      for (let c = 0; c < 3; c += 1) scan[(y * W + x) * 3 + c] = base[c];
    }
  }
  const pages = [];
  for (let n = 0; n < 12; n += 1) {
    const kind = ['vector', 'columns', 'scan'][n % 3];
    let content = '';
    if (kind === 'vector') {
      content += text('F1', 24, 72, 720, `Plate ${n + 1}: vector figures`);
      for (let i = 0; i < 60; i += 1) {
        content += `${rand().toFixed(2)} ${rand().toFixed(2)} ${rand().toFixed(2)} rg ${(80 + rand() * 380).toFixed(1)} ${(120 + rand() * 480).toFixed(1)} ${(10 + rand() * 60).toFixed(1)} ${(10 + rand() * 60).toFixed(1)} re f\n`;
      }
      content += `0 g ${text('F2', 11, 72, 90, `Figure ${n + 1} caption: selectable words under a drawing.`)}`;
    } else if (kind === 'columns') {
      content += text('F1', 18, 72, 730, `Page ${n + 1}: two columns`);
      lines(44, 46).forEach((line, i) => (content += text('F2', 9, 72, 700 - i * 13, line)));
      lines(44, 46).forEach((line, i) => (content += text('F2', 9, 318, 700 - i * 13, line)));
    } else content += 'q 612 0 0 792 0 0 cm /Scan Do Q\n';
    pages.push(content);
  }
  const first = 7;
  add('<< /Type /Catalog /Pages 2 0 R >>');
  add(`<< /Type /Pages /Count ${pages.length} /Kids [${pages.map((_, i) => `${first + i * 2} 0 R`).join(' ')}] >>`);
  add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>');
  add('<< /Type /Font /Subtype /Type1 /BaseFont /Times-Roman >>');
  add(stream(`/Type /XObject /Subtype /Image /Width ${W} /Height ${H} /ColorSpace /DeviceRGB /BitsPerComponent 8`, scan));
  add('<< /Title (Mixed Plates) >>');
  pages.forEach((content, i) => {
    add(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${first + i * 2 + 1} 0 R /Resources << /Font << /F1 3 0 R /F2 4 0 R >> /XObject << /Scan 5 0 R >> >> >>`);
    add(stream('', Buffer.from(content, 'latin1')));
  });

  const parts = [Buffer.from('%PDF-1.7\n%\xe2\xe3\xcf\xd3\n', 'latin1')];
  const offsets = [];
  let at = parts[0].length;
  const push = (buffer) => { parts.push(buffer); at += buffer.length; };
  objects.forEach((body, i) => {
    offsets.push(at);
    push(Buffer.concat([Buffer.from(`${i + 1} 0 obj\n`), body, Buffer.from('\nendobj\n')]));
  });
  const xref = at;
  push(Buffer.from(`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R /Info 6 0 R >>\nstartxref\n${xref}\n%%EOF\n`));
  return Buffer.concat(parts);
}

// --- Library ----------------------------------------------------------------

export async function buildFixtures() {
  const books = {
    night: ['The Night Library', 'epub', nightNovel],
    notes: ['Marginalia', 'epub', notesBook],
    revised: ['Marginalia, Second Edition', 'epub', () => notesBook({ revised: true })],
    vertical: ['吾輩は猫である', 'epub', verticalBook],
    hostile: ['A Hostile Book', 'epub', hostileBook],
    fixed: ['Fixed Plates', 'epub', fixedBook],
    damaged: ['A Damaged Copy', 'epub', damagedBook],
    fonts: ['Late Type', 'epub', fontBook],
    mixed: ['Mixed Plates', 'pdf', pdf],
  };
  fs.mkdirSync(CACHE, { recursive: true });
  const library = [];
  for (const [editionId, [title, format, build]] of Object.entries(books)) {
    const bytes = await build();
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    const file = path.join(CACHE, `${editionId}.${format}`);
    fs.writeFileSync(file, bytes);
    library.push({ file, record: { editionId, sha256, size: bytes.length, title, format } });
  }
  return { library };
}
