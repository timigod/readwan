// Node 22, tar. Run from anywhere, optionally passing a previously downloaded archive.
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { gzipSync } from 'node:zlib';

const source = 'https://wordnetcode.princeton.edu/3.0/WordNet-3.0.tar.gz';
const archiveSha256 = '640db279c949a88f61f851dd54ebbb22d003f8b90b85267042ef85a3781d3a52';
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
const download = async () => {
  const response = await fetch(source);
  if (!response.ok) throw Error(`WordNet download failed (${response.status})`);
  return Buffer.from(await response.arrayBuffer());
};
const archive = process.argv[2] ? readFileSync(process.argv[2]) : await download();
if (sha256(archive) !== archiveSha256) throw Error('Unexpected Princeton WordNet archive.');
const read = (name) =>
  execFileSync('tar', ['-xzOf', '-', 'WordNet-3.0/' + name], { input: archive, maxBuffer: 20_000_000 });
const license = read('LICENSE');
if (sha256(license) !== '7731175a77952e259390b496fab905e57118b8d19ad3a8383c67eee724ff443f')
  throw Error('Unexpected WordNet license.');

// index.sense names the data file, byte offset, sense rank and observed frequency.
// Adjective satellites (5) share the adjective file. Princeton's data is ASCII.
const parts = ['', 'noun', 'verb', 'adjective', 'adverb', 'adjective'];
const files = ['noun', 'verb', 'adj', 'adv'].map((part) => read('dict/data.' + part).toString('ascii'));
const entries = new Map();
for (const line of read('dict/index.sense').toString('ascii').trim().split('\n')) {
  const [key, offset, rank, frequency] = line.split(' ');
  const [lemma, type] = key.split('%');
  const word = lemma.replaceAll('_', ' ');
  const pos = Number(type[0]);
  const data = files[pos === 5 ? 2 : pos - 1];
  const row = data.slice(+offset, data.indexOf('\n', +offset));
  if (!row.startsWith(offset + ' ') || !row.includes('|')) throw Error('Bad sense: ' + key);
  // Remove quoted examples. A semicolon can also continue the definition itself.
  let gloss = row
    .slice(row.indexOf('|') + 1)
    .trim()
    .split(/[;:,]\s*"/)[0]
    .replaceAll('`', "'")
    .replace(/\s+/g, ' ')
    .trim();
  if (gloss.endsWith('"') && gloss.indexOf('"') === gloss.length - 1)
    gloss = gloss.split(';')[0].replace(/"$/, '');
  // Prefer a complete first clause over a long list of details in a small card.
  const clause = gloss.split(';')[0];
  if (gloss.length > 170 && clause.length >= 60 && !clause.includes('(')) gloss = clause;
  gloss = gloss.replace(/[;:, ]+$/, '');
  if (!gloss) throw Error('Empty definition: ' + key);
  const definition = gloss[0].toUpperCase() + gloss.slice(1) + (/[.!?]$/.test(gloss) ? '' : '.');
  if (!entries.has(word)) entries.set(word, []);
  entries.get(word).push({ part: parts[pos], rank: +rank, frequency: +frequency, definition });
}

// Sorted tab-separated records allow a binary search without parsing the whole dictionary.
// Keep every single word, plus short compounds, phrasal verbs and attested longer phrases.
const rows = [];
let singleWords = 0;
let senses = 0;
for (const word of [...entries.keys()].sort()) {
  const candidates = entries.get(word);
  candidates.sort((a, b) => b.frequency - a.frequency || a.rank - b.rank);
  const { part, frequency } = candidates[0];
  if (!word.includes(' ')) singleWords++;
  else if (word.length > 12 && !frequency && part !== 'verb') continue;
  // The card has one part-of-speech label. Keep its most frequent senses in WordNet order.
  const definitions = new Set();
  let length = 0;
  for (const sense of candidates) {
    if (sense.part !== part || definitions.has(sense.definition)) continue;
    if (length && length + sense.definition.length > 300) continue;
    definitions.add(sense.definition);
    length += sense.definition.length;
    if (definitions.size === 3) break;
  }
  senses += definitions.size;
  rows.push([word, part, ...definitions].join('\t'));
}
// A small authenticated page table lets a restart read just the block containing a word.
// Offsets are relative to the records, after the notice and the table itself.
const records = Buffer.from(rows.join('\n') + '\n');
const pages = [];
for (let start = 0; start < records.length;) {
  const newline = records.indexOf(10, start + 128 * 1024);
  const end = newline < 0 ? records.length : newline + 1;
  const first = records.toString('ascii', start, records.indexOf(9, start));
  pages.push({ first, start, end, hash: sha256(records.subarray(start, end)) });
  start = end;
}
const header = Buffer.concat([license, Buffer.from(JSON.stringify(pages) + '\n')]);
const bytes = Buffer.concat([header, records]);
const compressed = gzipSync(bytes, { level: 9 });
const file = 'en-wordnet-3.0.tsv.gz';
const manifest = {
  source,
  archiveSha256,
  file,
  headwords: rows.length,
  singleWords,
  senses,
  bytes: compressed.length,
  sha256: sha256(compressed),
  unpackedBytes: bytes.length,
  unpackedSha256: sha256(bytes),
  noticeBytes: license.length,
  headerBytes: header.length,
  headerSha256: sha256(header),
};
console.log(manifest);
if (singleWords !== 83118 || rows.length < 100000 || compressed.length > 3_500_000)
  throw Error('Unexpected dictionary coverage or size.');
const app = resolve(import.meta.dirname, '../../web/app');
const out = resolve(app, 'public/assets/dictionaries');
mkdirSync(out, { recursive: true });
writeFileSync(resolve(out, file), compressed);
writeFileSync(resolve(out, 'WordNet-3.0-LICENSE.txt'), license);
writeFileSync(
  resolve(app, 'src/dictionary/en-wordnet-3.0.manifest.json'),
  JSON.stringify(manifest, null, 2) + '\n',
);
