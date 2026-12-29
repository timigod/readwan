import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { lookup } from '../src/dictionary/lookup.ts';
import { WordNet } from '../src/dictionary/wordnet.ts';
import manifest from '../src/dictionary/en-wordnet-3.0.manifest.json' with { type: 'json' };

const app = resolve(import.meta.dirname, '..');
const source = resolve(app, 'public/assets/dictionaries');
const built = resolve(app, 'dist');
const gzip = readFileSync(resolve(source, manifest.file));
const notice = readFileSync(resolve(source, 'WordNet-3.0-LICENSE.txt'));
const bytes = gunzipSync(gzip);
const words = new WordNet(Uint8Array.from(bytes).buffer);
const sha256 = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');

test('the compact pack, header, notice and every independently readable range are intact', () => {
  assert.equal(sha256(notice), '7731175a77952e259390b496fab905e57118b8d19ad3a8383c67eee724ff443f');
  assert.deepEqual(bytes.subarray(0, manifest.noticeBytes), notice);
  assert.equal(gzip.length, manifest.bytes);
  assert(gzip.length <= 3_500_000);
  assert.equal(sha256(gzip), manifest.sha256);
  assert.equal(bytes.length, manifest.unpackedBytes);
  assert.equal(sha256(bytes), manifest.unpackedSha256);
  assert.equal(sha256(bytes.subarray(0, manifest.headerBytes)), manifest.headerSha256);
  let previous = '',
    count = 0,
    single = 0,
    senses = 0;
  for (const page of words.pages) {
    const data = page.data!;
    assert.equal(sha256(data), page.hash);
    const text = new TextDecoder().decode(data);
    assert(text.startsWith(page.first + '\t'));
    assert(text.endsWith('\n'));
    assert.doesNotMatch(text, /[\u2013\u2014]/);
    for (const row of text.slice(0, -1).split('\n')) {
      const [word, ...fields] = row.split('\t');
      const parts = fields.filter((_,i)=>i%2 === 0);
      const definitions = fields.filter((_,i)=>i%2 === 1);
      assert(word > previous);
      previous = word;
      count++;
      if (!word.includes(' ')) single++;
      senses += definitions.length;
      for (const part of parts) assert(['adverb', 'adjective', 'noun', 'verb'].includes(part));
      assert(definitions.length > 0 && definitions.length <= 3 * new Set(parts).size && definitions.every(Boolean));
      const entry = words.get(word)!;
      assert.equal(entry.partOfSpeech, [...new Set(parts)].join(', '), word);
      assert.deepEqual(
        entry.senses.map((sense) => sense.definition),
        definitions,
        word,
      );
    }
  }
  assert.equal(words.size, count);
  assert.equal(count, manifest.headwords);
  assert(count >= 100000);
  assert.equal(single, 83118);
  assert.equal(single, manifest.singleWords);
  assert.equal(senses, manifest.senses);
  assert.equal(words.get(''), undefined);
  assert.equal(words.get('zzzzzzzzzz'), undefined);
});

test('a reader gets real senses for inflections and exact words, and can still ask about names', () => {
  for (const [query, lemma, definition] of [
    ['still', 'still', 'without change'],
    ['spleen', 'spleen', 'resentful anger'],
    ['languor', 'languor', 'lack of interest or energy'],
    ['circulation', 'circulation', 'blood'],
    ['palpitated', 'palpitate', 'Beat rapidly'],
    ['asylum', 'asylum', 'shelter'],
    ['octavo', 'octavo', 'eight leaves'],
    ['harpooneers', 'harpooneer', 'harpoons'],
    ['running', 'running', 'traveling on foot'],
    ['children', 'child', 'young person'],
    ['better', 'better', 'superior'],
    ['ephemeral', 'ephemeral', 'short time'],
    ['ubiquitous', 'ubiquitous', 'everywhere'],
    ['“Ice cream!”', 'ice cream', 'frozen'],
  ]) {
    const hit = lookup(query, words);
    assert(hit.found, query);
    assert.equal(hit.source, 'pack');
    assert.equal(hit.lemma, lemma);
    assert(
      hit.senses.some((sense) => sense.definition.toLowerCase().includes(definition.toLowerCase())),
      query,
    );
  }
  for (const query of ['Queequeg', 'Ingolstadt'])
    assert.deepEqual(lookup(query, words), {
      found: false,
      query,
      normalized: query.toLowerCase(),
      suggestedQuestion: `Who is ${query}?`,
    });
});

test(
  'the build ships the original bytes and full notice outside the precache list',
  { skip: !existsSync(resolve(built, 'sw.js')) && 'web/app is not built' },
  () => {
    const assets = resolve(built, 'assets');
    assert.deepEqual(readFileSync(resolve(assets, 'dictionaries', manifest.file)), gzip);
    assert.deepEqual(
      JSON.parse(readFileSync(resolve(assets, 'dictionaries/en-wordnet-3.0.manifest.json'), 'utf8')),
      manifest,
    );
    assert(readFileSync(resolve(assets, 'THIRD-PARTY-NOTICES.txt')).includes(notice));
    assert(!readFileSync(resolve(built, 'sw.js'), 'utf8').includes('/assets/dictionaries/'));
  },
);

test('all word classes and irregular verb roots are available in the shipped data', () => {
  const light = words.get('light')!;
  assert.deepEqual(new Set(light.senses.map(s => s.partOfSpeech)), new Set(['noun','verb','adjective','adverb']));
  for (const form of ['wept','bought','slept','told','began','fought','taught'])
    assert(lookup(form,words).found, form);
});
