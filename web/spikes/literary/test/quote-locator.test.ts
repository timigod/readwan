import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CONTEXT_LENGTH, describeQuote, locateQuote, MIN_CONTEXT_MATCH, MIN_STANDALONE_QUOTE } from '../../../../packages/foliate-fork/quote-locator.ts';

const TEXT = 'The harbour was quiet. A lantern moved along the wall. The harbour was quiet again by dawn, and nobody spoke.';

test('a description holds the words and what surrounds them', () => {
  const start = TEXT.indexOf('lantern');
  assert.deepEqual(describeQuote(TEXT, start, start + 7), {
    exactQuote: 'lantern', prefix: 'The harbour was quiet. A ', suffix: ' moved along the wall. The harbo', normalizedTextOffset: start,
  });
  const long = 'x'.repeat(200);
  const { prefix, suffix } = describeQuote(long, 100, 110);
  assert.equal(prefix.length, CONTEXT_LENGTH);
  assert.equal(suffix.length, CONTEXT_LENGTH);
});

test('every quotation is found again where it was', () => {
  for (let start = 0; start < TEXT.length - 1; start += 3) {
    for (const length of [1, 5, 20]) {
      const end = Math.min(TEXT.length, start + length);
      assert.deepEqual(locateQuote(TEXT, describeQuote(TEXT, start, end)), { start, end });
    }
  }
});

test('surrounding words decide between two equal quotations, even far from the old place', () => {
  const second = TEXT.lastIndexOf('harbour');
  const anchor = describeQuote(TEXT, second, second + 7);
  const moved = `${'New opening paragraph. '.repeat(10)}${TEXT}`;
  assert.equal(locateQuote(moved, anchor)?.start, moved.lastIndexOf('harbour'));
  assert.equal(locateQuote(TEXT, { ...anchor, normalizedTextOffset: 0 })?.start, second);
});

test('distance decides when the surroundings are equally good', () => {
  const text = 'abcdefgh NAME ijklmnop abcdefgh NAME ijklmnop';
  const [first, last] = [text.indexOf('NAME'), text.lastIndexOf('NAME')];
  const anchor = { exactQuote: 'NAME', prefix: 'abcdefgh ', suffix: ' ijklmnop' };
  assert.equal(locateQuote(text, { ...anchor, normalizedTextOffset: first + 2 })?.start, first);
  assert.equal(locateQuote(text, { ...anchor, normalizedTextOffset: last - 2 })?.start, last);
  assert.equal(locateQuote(text, { ...anchor, normalizedTextOffset: (first + last) / 2 })?.start, first);
});

test('a nearer quotation with the wrong surroundings does not win', () => {
  const text = 'abcdefgh NAME ijklmnop and then ........ NAME ........';
  const anchor = { exactQuote: 'NAME', prefix: 'abcdefgh ', suffix: ' ijklmnop', normalizedTextOffset: text.lastIndexOf('NAME') };
  assert.equal(locateQuote(text, anchor)?.start, text.indexOf('NAME'));
});

test('context is counted outwards from the quotation on both sides', () => {
  // four characters agree on each side, which is just enough together
  const anchor = { exactQuote: 'NAME', prefix: 'xxxx1234', suffix: '5678yyyy', normalizedTextOffset: 0 };
  assert.equal(MIN_CONTEXT_MATCH, 8);
  assert.equal(locateQuote('....1234NAME5678....', anchor)?.start, 8);
  assert.equal(locateQuote('....1234NAME567.....', anchor), null);
  assert.equal(locateQuote('.....234NAME5678....', anchor), null);
});

test('a long quotation that occurs once stands on its own; a short or repeated one does not', () => {
  const quote = 'q'.repeat(MIN_STANDALONE_QUOTE - 1);
  const anchor = { prefix: 'something else ', suffix: ' entirely different', normalizedTextOffset: 0 };
  assert.deepEqual(locateQuote(`-- ${quote}Q --`, { ...anchor, exactQuote: `${quote}Q` }), { start: 3, end: 3 + MIN_STANDALONE_QUOTE });
  assert.equal(locateQuote(`-- ${quote} --`, { ...anchor, exactQuote: quote }), null);
  assert.equal(locateQuote(`-- ${quote}Q -- ${quote}Q --`, { ...anchor, exactQuote: `${quote}Q` }), null);
});

test('a quotation that is a whole chapter needs no surroundings', () => {
  assert.deepEqual(locateQuote('Fin', { exactQuote: 'Fin', prefix: '', suffix: '', normalizedTextOffset: 0 }), { start: 0, end: 3 });
  assert.deepEqual(locateQuote('Fin.', { exactQuote: 'Fin', prefix: '', suffix: '.', normalizedTextOffset: 0 }), { start: 0, end: 3 });
  assert.equal(locateQuote('Fin!', { exactQuote: 'Fin', prefix: '', suffix: '.', normalizedTextOffset: 0 }), null);
});

test('words that are gone, or no words, are not found', () => {
  assert.equal(locateQuote(TEXT, { exactQuote: 'lighthouse', prefix: '', suffix: '', normalizedTextOffset: 0 }), null);
  assert.equal(locateQuote(TEXT, { exactQuote: '', prefix: '', suffix: '', normalizedTextOffset: 0 }), null);
});
