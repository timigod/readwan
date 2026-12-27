import test from 'node:test';
import assert from 'node:assert/strict';
import zlib from 'node:zlib';
import { deflateRaw, deflateZlib } from './lib/deflate.ts';
import { goldenMismatches, inspect } from './lib/inspect.ts';
import { parseAozora } from './lib/real.ts';
import { loadManifest, readCached } from './lib/registry.ts';
import { prng } from './lib/raster.ts';
import { readZip, writeZip } from './lib/zip.ts';

test('deflate output is readable by zlib for empty, repetitive, random and long-distance input', () => {
  const rand = prng(1);
  const noise = Uint8Array.from({ length: 70_000 }, () => rand(256));
  const far = Buffer.concat([noise.subarray(0, 32_768), noise.subarray(0, 32_768)]);
  for (const input of [new Uint8Array(0), Uint8Array.of(7), new Uint8Array(100_000), noise, far, Buffer.from('abcabcabcabcabcd')]) {
    assert.deepEqual(zlib.inflateRawSync(deflateRaw(input)), Buffer.from(input));
    assert.deepEqual(zlib.inflateSync(deflateZlib(input)), Buffer.from(input));
  }
});

test('ZIP round-trips stored and deflated entries and rejects corruption', () => {
  const entries = [{ name: 'a.txt', data: Buffer.from('stored') }, { name: 'dir/日本.txt', data: Buffer.from('deflated '.repeat(50)), deflate: true }];
  const bytes = writeZip(entries);
  assert.deepEqual([...readZip(bytes)].map(([name, data]) => [name, data.toString()]), entries.map((e) => [e.name, e.data.toString()]));
  const broken = Uint8Array.from(bytes);
  broken[bytes.indexOf(0x73, 30)]! ^= 1; // first byte of "stored"
  assert.throws(() => readZip(broken), /bad CRC/);
  assert.throws(() => readZip(Buffer.from('<html>not a zip</html>')), /not a ZIP/);
});

const RULE = '-'.repeat(55);
const aozora = (body: string) => `題\r\n著者\r\n\r\n${RULE}\r\n《》：ルビ\r\n${RULE}\r\n\r\n${body}\r\n\r\n底本：「全集」\r\n入力：誰か\r\n`;

test('Aozora markup becomes ruby, with marked bases, gaiji and aligned lines', () => {
  const parsed = parseAozora(aozora('　一人の下人《げにん》が、所々｜丹塗《にぬり》の\r\n※［＃「てへん＋丑」、第4水準2-12-93］\r\n［＃地から１字上げ］（九月）'));
  assert.deepEqual(parsed, {
    title: '題',
    author: '著者',
    paragraphs: [
      '<p class="indent">一人の<ruby>下人<rt>げにん</rt></ruby>が、所々<ruby>丹塗<rt>にぬり</rt></ruby>の</p>',
      '<p>扭</p>',
      '<p class="end">（九月）</p>',
    ],
    colophon: ['底本：「全集」', '入力：誰か'],
  });
});

test('unknown Aozora markup fails loudly instead of leaking into the book', () => {
  assert.throws(() => parseAozora(aozora('字［＃「字」に傍点］')), /unhandled Aozora markup/);
  assert.throws(() => parseAozora(aozora('※［＃「未知」、第3水準1-1-1］')), /unknown gaiji/);
  assert.throws(() => parseAozora('<html>moved</html>'), /not an Aozora/);
});

for (const fixture of loadManifest().fixtures.filter((f) => f.sourceUrl !== 'synthetic')) {
  const bytes = readCached(fixture);
  test(`${fixture.id}: golden facts hold in the downloaded file`, { skip: bytes ? false : 'not in cache; run fetch-and-verify.mjs --all' }, () => {
    assert.deepEqual(goldenMismatches(fixture.golden, inspect(fixture.format, bytes!)), []);
  });
}
