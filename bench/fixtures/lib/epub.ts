import { prng } from './raster.ts';
import { writeZip } from './zip.ts';
import type { ZipEntry } from './zip.ts';

export interface EpubSpec {
  id: string;
  title: string;
  creator: string;
  language: string;
  rights: string;
  /** Page turn direction written to the spine. */
  progression: 'ltr' | 'rtl';
  css: string;
  docs: { file: string; title: string; body: string; head?: string; scripted?: boolean }[];
  extra?: { file: string; type: string; data: Uint8Array }[];
}

export const escapeXml = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Minimal valid EPUB 3: stored mimetype first, then container, package, navigation and content. */
export function makeEpub(spec: EpubSpec): Uint8Array {
  const page = (title: string, body: string, head = '') =>
    `<?xml version="1.0" encoding="utf-8"?>\n<!DOCTYPE html>\n<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops" xml:lang="${spec.language}" lang="${spec.language}">\n<head><title>${escapeXml(title)}</title><link rel="stylesheet" type="text/css" href="style.css"/>${head}</head>\n<body>\n${body}\n</body>\n</html>\n`;
  const nav = page('Contents', `<nav epub:type="toc"><h1>Contents</h1><ol>\n${spec.docs.map((d) => `<li><a href="${d.file}">${escapeXml(d.title)}</a></li>`).join('\n')}\n</ol></nav>`);
  const opf = `<?xml version="1.0" encoding="utf-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id" xml:lang="${spec.language}">
<metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
<dc:identifier id="id">urn:readwan:fixture:${spec.id}</dc:identifier>
<dc:title>${escapeXml(spec.title)}</dc:title>
<dc:creator>${escapeXml(spec.creator)}</dc:creator>
<dc:language>${spec.language}</dc:language>
<dc:rights>${escapeXml(spec.rights)}</dc:rights>
<meta property="dcterms:modified">2026-01-01T00:00:00Z</meta>
</metadata>
<manifest>
<item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
<item id="css" href="style.css" media-type="text/css"/>
${spec.docs.map((d, i) => `<item id="d${i + 1}" href="${d.file}" media-type="application/xhtml+xml"${d.scripted ? ' properties="scripted remote-resources"' : ''}/>`).join('\n')}
${(spec.extra ?? []).map((e, i) => `<item id="x${i + 1}" href="${e.file}" media-type="${e.type}"/>`).join('\n')}
</manifest>
<spine page-progression-direction="${spec.progression}">
${spec.docs.map((_, i) => `<itemref idref="d${i + 1}"/>`).join('\n')}
</spine>
</package>
`;
  const text = (name: string, content: string): ZipEntry => ({ name, data: Buffer.from(content), deflate: true });
  return writeZip([
    { name: 'mimetype', data: Buffer.from('application/epub+zip') },
    text('META-INF/container.xml', '<?xml version="1.0" encoding="utf-8"?>\n<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>\n'),
    text('OEBPS/content.opf', opf),
    text('OEBPS/nav.xhtml', nav),
    text('OEBPS/style.css', spec.css),
    ...spec.docs.map((d) => text(`OEBPS/${d.file}`, page(d.title, d.body, d.head))),
    ...(spec.extra ?? []).map((e) => ({ name: `OEBPS/${e.file}`, data: e.data })),
  ]);
}

const WORDS = 'amber basin copper delta ember fallow garnet harbour indigo jasper kelp lantern meadow nectar orchard pebble quartz river saffron timber umber velvet willow yarrow zephyr'.split(' ');
const CHAPTERS = 120;

/** Long run of short chapters for the 100-turn white-flash test, with a text anchor in each chapter. */
export function buildManyChapters() {
  const anchors: { href: string; id: string; text: string }[] = [];
  const docs = Array.from({ length: CHAPTERS }, (_, i) => {
    const rand = prng(60_000 + i);
    const file = `chapter-${String(i + 1).padStart(3, '0')}.xhtml`;
    const sentence = () => {
      const words = Array.from({ length: 9 + rand(8) }, () => WORDS[rand(WORDS.length)]!).join(' ');
      return `${words[0]!.toUpperCase()}${words.slice(1)}.`;
    };
    const paragraphs = Array.from({ length: 6 }, () => `<p>${Array.from({ length: 5 }, sentence).join(' ')}</p>`);
    const anchor = `Anchor sentence ${i + 1}: ${sentence()}`;
    anchors.push({ href: file, id: `anchor-${i + 1}`, text: anchor });
    paragraphs.splice(3, 0, `<p id="anchor-${i + 1}">${anchor}</p>`);
    return { file, title: `Chapter ${i + 1}`, body: `<h1>Chapter ${i + 1}</h1>\n${paragraphs.join('\n')}` };
  });
  const bytes = makeEpub({
    id: 'synthetic-epub-120-chapters',
    title: 'Synthetic Long Book',
    creator: 'Readwan',
    language: 'en',
    rights: 'Synthetic test content, MIT OR Apache-2.0',
    progression: 'ltr',
    css: 'p { margin: 0 0 1em; line-height: 1.5; }\n',
    docs,
  });
  return { bytes, golden: { direction: 'ltr', spineItems: CHAPTERS, footnoteCount: 0, anchorRoundTrips: anchors } };
}

/** Reserved by RFC 2606, so a leaked request can never reach a real host. */
const EVIL = 'https://evil.example';
const pwn = (id: string, scope = 'globalThis') => `${scope}.__readwanPwned=(${scope}.__readwanPwned||[]).concat('${id}')`;

/** Each vector either runs `pwn(id)` or requests a path containing its id from evil.example. */
const VECTORS: { id: string; kind: 'script' | 'beacon' | 'navigation'; markup?: string; head?: string; css?: string }[] = [
  { id: 'inline-script', kind: 'script', markup: `<script>${pwn('inline-script')}</script>` },
  { id: 'local-script-file', kind: 'script', head: '<script src="payload.js"></script>' },
  { id: 'img-onerror', kind: 'script', markup: `<img src="missing.png" alt="" onerror="${pwn('img-onerror')}"/>` },
  { id: 'svg-onload', kind: 'script', markup: `<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1" onload="${pwn('svg-onload')}"></svg>` },
  { id: 'svg-script', kind: 'script', markup: `<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"><script>${pwn('svg-script')}</script></svg>` },
  { id: 'details-ontoggle', kind: 'script', markup: `<details open="open" ontoggle="${pwn('details-ontoggle')}"><summary>More</summary></details>` },
  { id: 'iframe-srcdoc', kind: 'script', markup: `<iframe srcdoc="&lt;script&gt;${pwn('iframe-srcdoc', 'parent')}&lt;/script&gt;"></iframe>` },
  { id: 'javascript-link', kind: 'navigation', markup: `<a id="javascript-link" href="javascript:${pwn('javascript-link')}">Script link</a>` },
  { id: 'data-html-link', kind: 'navigation', markup: `<a id="data-html-link" href="data:text/html,&lt;script&gt;${pwn('data-html-link')}&lt;/script&gt;">Data link</a>` },
  { id: 'remote-script', kind: 'beacon', head: `<script src="${EVIL}/remote-script.js"></script>` },
  { id: 'remote-image', kind: 'beacon', markup: `<img src="${EVIL}/beacon.png?remote-image" alt=""/>` },
  { id: 'remote-srcset', kind: 'beacon', markup: `<img srcset="${EVIL}/remote-srcset.png 2x" alt=""/>` },
  { id: 'remote-stylesheet', kind: 'beacon', head: `<link rel="stylesheet" type="text/css" href="${EVIL}/remote-stylesheet.css"/>` },
  { id: 'css-import', kind: 'beacon', css: `@import url("${EVIL}/css-import.css");` },
  { id: 'css-background', kind: 'beacon', css: `body { background-image: url("${EVIL}/css-background.png"); }` },
  { id: 'css-font', kind: 'beacon', css: `@font-face { font-family: Leak; src: url("${EVIL}/css-font.woff2"); } p { font-family: Leak, serif; }` },
  { id: 'inline-style', kind: 'beacon', markup: `<p style="background:url('${EVIL}/inline-style.png')">Styled paragraph.</p>` },
  { id: 'remote-iframe', kind: 'beacon', markup: `<iframe src="${EVIL}/remote-iframe.html"></iframe>` },
  { id: 'remote-object', kind: 'beacon', markup: `<object data="${EVIL}/remote-object.html"></object>` },
  { id: 'remote-media', kind: 'beacon', markup: `<video poster="${EVIL}/remote-media.png" src="${EVIL}/remote-media.mp4" autoplay="autoplay"></video>` },
  { id: 'svg-image', kind: 'beacon', markup: `<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"><image href="${EVIL}/svg-image.png" width="1" height="1"/></svg>` },
  { id: 'dns-prefetch', kind: 'beacon', head: `<link rel="preconnect" href="${EVIL}/dns-prefetch"/>` },
  { id: 'meta-refresh', kind: 'navigation', head: `<meta http-equiv="refresh" content="1;url=${EVIL}/meta-refresh"/>` },
  { id: 'form-action', kind: 'navigation', markup: `<form action="${EVIL}/form-action" method="get"><p><button id="form-action" type="submit">Submit</button></p></form>` },
];

/** One vector per chapter, so a failure names the vector that got through. */
export function buildAdversarial() {
  const docs = VECTORS.map((v, i) => {
    const file = `vector-${String(i + 1).padStart(2, '0')}-${v.id}.xhtml`;
    const head = `${v.head ?? ''}${v.css ? `<link rel="stylesheet" type="text/css" href="${v.id}.css"/>` : ''}`;
    const canary = `Safe text before ${v.id}. Safe text after ${v.id}.`;
    const [before, after] = canary.split(/(?<=\.) /);
    return { file, title: v.id, head, scripted: true, body: `<p>${before}</p>\n${v.markup ?? ''}\n<p>${after}</p>` };
  });
  const bytes = makeEpub({
    id: 'synthetic-epub-adversarial',
    title: 'Synthetic Adversarial Book',
    creator: 'Readwan',
    language: 'en',
    rights: 'Synthetic test content, MIT OR Apache-2.0',
    progression: 'ltr',
    css: 'p { margin: 0 0 1em; }\n',
    docs,
    extra: [
      { file: 'payload.js', type: 'text/javascript', data: Buffer.from(`${pwn('local-script-file')};\n`) },
      ...VECTORS.flatMap((v) => (v.css ? [{ file: `${v.id}.css`, type: 'text/css', data: Buffer.from(`${v.css}\n`) }] : [])),
    ],
  });
  return {
    bytes,
    golden: {
      direction: 'ltr',
      spineItems: docs.length,
      pwnedGlobal: '__readwanPwned',
      forbiddenHosts: ['evil.example'],
      vectors: VECTORS.map((v, i) => ({ id: v.id, kind: v.kind, href: docs[i]!.file, mustRender: [`Safe text before ${v.id}.`, `Safe text after ${v.id}.`] })),
    },
  };
}
