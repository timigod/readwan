import test from 'node:test';
import assert from 'node:assert/strict';
import { sampleAnswer, sampled } from '../src/sample.ts';
import { HAPPENS, SAYS, SO_FAR } from '../src/rules.ts';
import type { Book } from '../src/storage.ts';
import type { CompanionAnchor } from '../../../packages/core/companion-contract.ts';

const PUBLIC = [
  'try-little-nemo',
  'try-frankenstein',
  'try-calculus-made-easy',
  'try-one-hundred-demons',
  'try-potion-of-flight',
];
const OWN = ['demo-moby-dick', 'demo-walden', 'demo-harbour-cat', 'demo-moonlit-laundry', 'demo-low-orbit'];
const demo = (editionId: string) => ({ editionId, file: 'demo.epub' }) as unknown as Book;
const at = (pageIndex: number) => ({ kind: 'region', pageIndex }) as unknown as CompanionAnchor;

test('every demo book has an answer to everything it offers to be asked', () => {
  for (const id of [...PUBLIC, ...OWN]) {
    assert(sampled(demo(id)), id);
    for (const page of [0, 1, 3, 40])
      for (const question of [SO_FAR, SAYS, HAPPENS, 'Who is who so far?', 'Why?'])
        for (const panel of [undefined, 0, 1, 90]) {
          const answer = sampleAnswer(demo(id), at(page), question, panel);
          assert(answer && answer.length > 20, `${id} ${page} ${question}`);
          assert.doesNotMatch(answer, /[\u2013\u2014]/);
        }
  }
});
test('only a book that came with the demo has one', () => {
  assert(!sampled(demo('someone-elses')));
  assert(!sampled({ editionId: 'try-frankenstein' } as unknown as Book));
});
test('two panels of a page are not told the same', () => {
  const nemo = (question: string, panel: number) =>
    sampleAnswer(demo('try-little-nemo'), at(0), question, panel);
  for (const question of [SAYS, HAPPENS]) assert.notEqual(nemo(question, 1), nemo(question, 2));
  assert.notEqual(nemo(SAYS, 1), nemo(HAPPENS, 1));
});
