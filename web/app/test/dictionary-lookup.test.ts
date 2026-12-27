import test from 'node:test';
import assert from 'node:assert/strict';
import { lookup } from '../src/dictionary/lookup.ts';
import { starterLexicon } from '../src/dictionary/starter-lexicon.ts';
test('a pack overrides the starter, with exact entries first and offline fallbacks', () => {
  const entry = { partOfSpeech: 'noun', senses: [{ definition: 'A race.', usage: 'An evening run.' }] };
  const pack = new Map([['run', entry]]);
  assert.deepEqual(lookup('Running!', pack), {
    found: true,
    headword: 'run',
    lemma: 'run',
    ...entry,
    source: 'pack',
  });
  pack.set('running', entry);
  assert.deepEqual(lookup('Running!', pack), {
    found: true,
    headword: 'running',
    lemma: 'running',
    ...entry,
    source: 'pack',
  });
  assert.deepEqual(lookup('Asylum', pack), {
    found: true,
    headword: 'asylum',
    lemma: 'asylum',
    ...starterLexicon.get('asylum'),
    source: 'starter',
  });
  for (const [word, value] of starterLexicon) {
    assert.deepEqual(lookup(word), { found: true, headword: word, lemma: word, ...value, source: 'starter' });
    for (const sense of value.senses) assert.ok(sense.definition && sense.usage);
  }
  assert.equal(starterLexicon.get('asylum')!.senses.length, 2);
  for (const [word, expected] of [
    ['palpitated', 'palpitate'],
    ['harpooneers', 'harpooneer'],
    ['better', 'good'],
    ['children', 'child'],
    ['try-works', 'try-works'],
  ]) {
    const hit = lookup(word);
    assert.ok(hit.found);
    assert.equal(hit.lemma, expected);
  }
});
test('misses preserve the name for Ask', () => {
  for (const [query, name] of [
    ['  «“Queequeg!”»  ', 'Queequeg'],
    ['Linnæus', 'Linnæus'],
    ['Mary-Jane', 'Mary-Jane'],
    ['a.b', 'a.b'],
    ['Q', 'Q'],
  ])
    assert.deepEqual(lookup(query), {
      found: false,
      query,
      normalized: name.toLowerCase(),
      suggestedQuestion: `Who is ${name}?`,
    });
});

test('the suggested question uses the name without a possessive ending', () => {
  for (const query of ["Ahab's", 'Ahab’S', 'Ahab‘S', 'Ahabʼs'])
    assert.equal(lookup(query).suggestedQuestion, 'Who is Ahab?');
  assert.equal(lookup("James'son").suggestedQuestion, "Who is James'son?");
});
