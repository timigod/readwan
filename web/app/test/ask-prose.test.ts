import assert from 'node:assert/strict';
import test from 'node:test';
import { askProse } from '../src/ask-prose.ts';

test('only numbered source markers leave the prose', () => {
  assert.equal(
    askProse(' [Source 4] A ship [Source 1] [Source 23].\n\nA sail.\t[source  3] '),
    'A ship.\n\nA sail.',
  );
  assert.equal(
    askProse('A [Source] [Source A] Source 2. [Source2] [Source 1a]'),
    'A [Source] [Source A] Source 2. [Source2] [Source 1a]',
  );
  assert.equal(askProse('A   [Source 20] and B[Source 9]!'), 'A and B!');
  assert.equal(askProse(' [Source 0] '), '');
});

test('saved and streaming answers use plain hyphens, including ranges', () => {
  assert.equal(askProse('1\u20133\u2014then 4\u20135 [Source 1].'), '1-3-then 4-5.');
});
