import { escapeXml, makeEpub } from './epub.ts';
import { comicInfo } from './manga.ts';
import type { Download, Fixture } from './manifest.ts';
import { sha256 } from './registry.ts';
import { readZip, writeZip } from './zip.ts';

async function get(url: string): Promise<Buffer> {
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(60_000), headers: { 'user-agent': 'readwan-fixture-builder' } });
      if (response.ok) return Buffer.from(await response.arrayBuffer());
      throw new Error(`HTTP ${response.status}`);
    } catch (error) {
      if (attempt === 2) throw new Error(`GET ${url} failed`, { cause: error });
    }
  }
}

async function download(d: Download): Promise<Buffer> {
  const bytes = await get(d.url);
  if (d.sha256 && sha256(bytes) !== d.sha256) {
    throw new Error(`Upstream file changed: ${d.url}\n  pinned ${d.sha256}\n  actual ${sha256(bytes)}\nRe-check its license and golden truth before re-pinning.`);
  }
  return bytes;
}

/** Confirms the source still states the license we rely on. */
export async function checkLicense(fixture: Fixture): Promise<void> {
  const { url, text } = fixture.licenseEvidence!;
  if (!(await get(url)).toString('utf8').includes(text)) throw new Error(`${fixture.id}: "${text}" is no longer stated at ${url}`);
}

/** Pages are packed byte for byte; the credit travels inside the archive as CC BY requires. */
function buildCbz(fixture: Fixture, files: Buffer[]): Uint8Array {
  const info = comicInfo(
    { Title: escapeXml(fixture.title), Series: escapeXml(fixture.title), Number: 1, Notes: escapeXml(fixture.attribution!), Web: fixture.sourceUrl, LanguageISO: 'en', Manga: 'No' },
    files.length,
  );
  return writeZip([
    { name: 'ComicInfo.xml', data: Buffer.from(info) },
    ...files.map((data, i) => ({ name: `${String(i + 1).padStart(3, '0')}.jpg`, data })),
  ]);
}

/** A Standard Ebooks repository keeps the unpacked EPUB in src/; pack that tree unchanged. */
function buildStandardEbook([archive]: Buffer[]): Uint8Array {
  const tree = [...readZip(archive!)].flatMap(([name, data]) => {
    const at = name.indexOf('/src/');
    return at < 0 ? [] : [{ name: name.slice(at + 5), data }];
  });
  const mimetype = tree.find((e) => e.name === 'mimetype');
  if (!mimetype) throw new Error('no src/mimetype in Standard Ebooks archive');
  const rest = tree.filter((e) => e !== mimetype).sort((a, b) => (a.name < b.name ? -1 : 1));
  return writeZip([mimetype, ...rest.map((e) => ({ ...e, deflate: /\.(xhtml|opf|ncx|xml|css|svg)$/.test(e.name) }))]);
}

/** Characters Shift_JIS lacks, written in Aozora text as a described placeholder. */
const GAIJI: Record<string, string> = { '第4水準2-12-93': '扭', '第3水準1-88-81': '眶' };

export interface AozoraText {
  title: string;
  author: string;
  /** One XHTML paragraph per source line. */
  paragraphs: string[];
  /** Source edition, volunteers and dates, which Aozora asks redistributors to keep. */
  colophon: string[];
}

/** Aozora Bunko plain text to XHTML: 《ruby》, ｜ base markers, gaiji and end-aligned lines. Unknown notes throw. */
export function parseAozora(text: string): AozoraText {
  const lines = text.split(/\r?\n/);
  const rules = lines.flatMap((line, i) => (/^-{20,}$/.test(line) ? [i] : []));
  const end = lines.findIndex((line) => line.startsWith('底本：'));
  if (rules.length !== 2 || end < 0) throw new Error('not an Aozora Bunko text file');
  const paragraphs = lines.slice(rules[1]! + 1, end).filter((line) => line.trim()).map((line) => {
    let html = escapeXml(line.replace(/^　/, '')).replace(/※［＃[^］]*?、(第\d水準[\d-]+)］/g, (note, code: string) => {
      const char = GAIJI[code];
      if (!char) throw new Error(`unknown gaiji: ${note}`);
      return char;
    });
    const aligned = html.replace(/^［＃地から[０-９]+字上げ］/, '');
    const className = aligned !== html ? ' class="end"' : line.startsWith('　') ? ' class="indent"' : '';
    html = aligned.replace(/(?:｜([^《｜]+)|([\p{Script=Han}々〆ヶ]+))《([^》]+)》/gu, (_, marked: string | undefined, run: string, reading: string) =>
      `<ruby>${marked ?? run}<rt>${reading}</rt></ruby>`);
    if (/[《》｜※［］]/.test(html)) throw new Error(`unhandled Aozora markup: ${line}`);
    return `<p${className}>${html}</p>`;
  });
  return { title: lines[0]!, author: lines[1]!, paragraphs, colophon: lines.slice(end).filter((line) => line.trim()) };
}

function buildAozoraEpub(fixture: Fixture, [archive]: Buffer[]): Uint8Array {
  const txt = [...readZip(archive!)].find(([name]) => name.endsWith('.txt'));
  if (!txt) throw new Error('no .txt in Aozora archive');
  const { title, author, paragraphs, colophon } = parseAozora(new TextDecoder('shift_jis', { fatal: true }).decode(txt[1]));
  return makeEpub({
    id: fixture.id,
    title,
    creator: author,
    language: 'ja',
    rights: 'Public domain. Text from Aozora Bunko (https://www.aozora.gr.jp/).',
    progression: 'rtl',
    css: 'html { writing-mode: vertical-rl; -webkit-writing-mode: vertical-rl; -epub-writing-mode: vertical-rl; }\nbody { line-height: 1.9; }\np { margin: 0; }\np.indent { text-indent: 1em; }\np.end { text-align: end; }\n',
    docs: [
      { file: 'text.xhtml', title, body: `<h1>${escapeXml(title)}</h1>\n<p class="end">${escapeXml(author)}</p>\n${paragraphs.join('\n')}` },
      { file: 'colophon.xhtml', title: '底本', body: colophon.map((line) => `<p>${escapeXml(line.trim())}</p>`).join('\n') },
    ],
  });
}

export async function buildReal(fixture: Fixture): Promise<Uint8Array> {
  const { kind, downloads } = fixture.build!;
  const files: Buffer[] = [];
  for (const d of downloads) files.push(await download(d)); // one at a time: these are volunteer-run hosts
  if (kind === 'cbz') return buildCbz(fixture, files);
  if (kind === 'standard-ebooks-source') return buildStandardEbook(files);
  if (kind === 'aozora-epub') return buildAozoraEpub(fixture, files);
  return files[0]!;
}
