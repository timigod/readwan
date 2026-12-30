import assert from 'node:assert/strict';
import test from 'node:test';
import { readingLimit } from '../src/companion/reading-limit.ts';

const imprint = { canonical: 'imprint', fraction: 0.01 };
const letter = { canonical: 'letter', fraction: 0.06 };
const chapter = { canonical: 'chapter', fraction: 0.17 };

test('a forward jump immediately uses the new screen even before progress is saved', () => {
  assert.equal(readingLimit(letter, imprint, imprint), letter);
  assert.equal(readingLimit(chapter, imprint, letter), chapter);
});

test('a backward jump preserves the later reading limit with or without a return chip', () => {
  assert.equal(readingLimit(imprint, letter), letter);
  assert.equal(readingLimit(imprint, undefined, letter), letter);
  assert.equal(readingLimit(imprint, letter, chapter), chapter);
});

test('same-page selection uses the current locator even when fractions tie', () => {
  const current = { ...letter, canonical: 'visible range' };
  assert.equal(readingLimit(current, letter, letter), current);
  assert.equal(readingLimit(current), current);
});
