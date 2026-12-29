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
