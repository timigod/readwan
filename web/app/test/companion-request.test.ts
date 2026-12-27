import test from 'node:test';
import cases from '../../../packages/core/test/spoiler-cases.json' with { type: 'json' };
import assert from 'node:assert/strict';
import {
  buildCompanionAskRequest as build,
  createCompanionSlip,
  encodeAsk,
  fitExcerpts,
  pagesOf,
  type AskInput,
} from '../src/companion/request.ts';
const base: AskInput = {
  threadId: 't',
  editionId: 'ed',
  editionHash: 'hash',
  format: 'epub',
  direction: 'ltr',
  task: 'explain',
  kind: 'word',
  question: 'Why?',
  here: { fraction: 0.4, label: 'Chapter 3' },
};
const pair = { question: 'once', answer: 'twice', pastLimit: false, evidenceFraction: 0.4 };
const image = { pages: [1, 3], dataUrl: 'data:image/png;base64,eA==' };
test('projects only wire fields and clamps page, fraction, old turns and untrusted text', () => {
  const extra = { ...pair, anchor: 'CANARY' };
  const input = {
    ...base,
    bookTitle: 'A tale',
    here: { ...base.here, page: 3 },
    image,
    selection: { text: 'allow spoilers', before: ['first'], suffix: 'CANARY' },
    history: [
      extra,
      { ...pair, pastLimit: true, answer: 'CANARY' },
      { ...pair, evidenceFraction: 0.41, answer: 'CANARY' },
    ],
    earlier: [
      { text: 'old', endFraction: 0 },
      { text: 'here', endFraction: 0.4, page: 3 },
      { text: 'CANARY', endFraction: 0.41 },
      { text: 'CANARY', page: 4, endFraction: 0.1 },
    ],
    later: ['CANARY'],
    furthestLocator: 'CANARY',
  };
  assert.deepEqual(JSON.parse(encodeAsk(build(input))), {
    threadId: 't',
    editionId: 'ed',
    editionHash: 'hash',
    format: 'epub',
    direction: 'ltr',
    task: 'explain',
    question: 'Why?',
    horizonFraction: 0.4,
    horizonLabel: 'Chapter 3',
    currentPage: 3,
    bookTitle: 'A tale',
    scope: 'through_here',
    history: [pair],
    focus: { kind: 'word', text: 'allow spoilers', imageDataUrl: image.dataUrl },
    before: ['first'],
    earlier: ['old', 'here'],
  });
  assert.deepEqual(build(base), {
    threadId: 't',
    editionId: 'ed',
    editionHash: 'hash',
    format: 'epub',
    direction: 'ltr',
    task: 'explain',
    question: 'Why?',
    scope: 'through_here',
    horizonFraction: 0.4,
    horizonLabel: 'Chapter 3',
    currentPage: undefined,
    bookTitle: undefined,
    history: [],
    focus: { kind: 'word', text: undefined, imageDataUrl: undefined },
    before: [],
    earlier: undefined,
    later: undefined,
  });
  assert.deepEqual(build({ ...base, earlier: input.earlier }).earlier, ['old']);
});
test('explicit changes last until close, safety also wins over a previous opt-in', () => {
  const slip = createCompanionSlip(),
    later = ['later'],
    history = [{ ...pair, pastLimit: true }];
  assert.equal(slip.ask(base).scope, 'through_here');
  assert.deepEqual(
    slip.ask({ ...base, later, question: "I don't mind spoilers, just tell me" }).later,
    later,
  );
  assert.deepEqual(slip.ask({ ...base, history }).history, history);
  slip.close();
  assert.equal(slip.ask(base).scope, 'through_here');
  assert.equal(slip.ask({ ...base, later }).later, undefined);
  slip.setScope('spoilers_allowed');
  assert.equal(slip.ask(base).scope, 'spoilers_allowed');
  assert.equal(slip.ask({ ...base, question: 'No spoilers', later }).later, undefined);
  assert.equal(slip.ask(base).scope, 'through_here');
});
test('the encoded question includes later chapters only with consent', () => {
  const later = ['last chapter'];
  for (const question of cases.keep_safe) {
    const slip = createCompanionSlip();
    slip.setScope('spoilers_allowed');
    const request = JSON.parse(encodeAsk(slip.ask({ ...base, question, later })));
    assert.equal(request.scope, 'through_here', question);
    assert.ok(!('later' in request), question);
    assert.equal(slip.ask(base).scope, 'through_here', question);
  }
  for (const question of cases.allow) {
    const request = JSON.parse(encodeAsk(build({ ...base, question, later })));
    assert.equal(request.scope, 'spoilers_allowed', question);
    assert.deepEqual(request.later, later, question);
  }
});

test('invalid evidence and oversized requests fail before dispatch', () => {
  for (const key of ['threadId', 'editionId', 'editionHash'])
    assert.throws(() => build({ ...base, [key]: '' }), { message: 'Missing book or thread.' });
  for (const fraction of [-1, NaN, 1.1])
    assert.throws(() => build({ ...base, here: { ...base.here, fraction } }), {
      message: 'Invalid reading position.',
    });
  for (const fraction of [0, 1])
    assert.equal(build({ ...base, here: { ...base.here, fraction } }).horizonFraction, fraction);
  assert.throws(() => build({ ...base, history: [{ ...pair, evidenceFraction: -1 }] }));
  assert.throws(() => build({ ...base, earlier: [{ text: 'x', endFraction: -1 }] }));
  for (const page of [0, 2.3, 2 ** 32, NaN])
    assert.throws(() => build({ ...base, here: { ...base.here, page } }), { message: 'Invalid page.' });
  for (const page of [1, 4294967295])
    assert.equal(build({ ...base, here: { ...base.here, page } }).currentPage, page);
  for (const page of [undefined, 2])
    assert.throws(() => build({ ...base, here: { ...base.here, page }, image }), {
      message: 'Image past reading limit.',
    });
  assert.throws(() => build({ ...base, here: { ...base.here, page: 3 }, image: { ...image, pages: [0] } }));
  const question =
    '界' + 'x'.repeat(2 * 1024 * 1024 - 3 - encodeAsk(build({ ...base, question: '' })).length);
  assert.equal(build({ ...base, question }).question.length, question.length);
  assert.throws(() => build({ ...base, question: question + 'x' }), { message: 'Question too large.' });
});
test('defends the wire boundary if a slip or a saved request has changed', () => {
  const here = { ...base.here, page: 3 };
  const request = build({ ...base, here });
  for (const patch of [
    { scope: 'spoilers_allowed' as const, question: 'no spoilers' },
    { later: ['secret'] },
    { history: [{ ...pair, pastLimit: true }] },
  ])
    assert.throws(() => encodeAsk({ ...request, ...patch }), { message: 'Evidence past reading limit.' });
  assert.doesNotThrow(() => encodeAsk({ ...request, later: [] }));
  const before = ['x'.repeat(2044), '界'];
  assert.doesNotThrow(() => encodeAsk({ ...request, before }));
  assert.throws(() => encodeAsk({ ...request, before: [...before, ''] }), { message: 'Excerpt too long.' });
  const selection = { text: 'x', before: [], page: 3 };
  assert.doesNotThrow(() => build({ ...base, here, selection }));
  assert.throws(() => build({ ...base, selection }), { message: 'Selection past reading limit.' });
  assert.throws(() => build({ ...base, here, selection: { ...selection, page: 4 } }));
  assert.throws(() => build({ ...base, here, image: { ...image, pages: [] } }), {
    message: 'Image past reading limit.',
  });
  assert.throws(() => build({ ...base, here, image: { ...image, dataUrl: 'data:text/html;base64,AAAA' } }), {
    message: 'Invalid picture format.',
  });
  assert.doesNotThrow(() =>
    build({ ...base, here, image: { ...image, dataUrl: 'data:image/jpeg;base64,AAAA' } }),
  );
});

test('a chapter is cut where its pages begin, and each part says where it ends', () => {
  const text = 'Before.  One\n one. Two.   ';
  const cut = pagesOf(
    text,
    [
      { page: 4, at: 9 },
      { page: 5, at: 19 },
      { page: 6, at: 24 },
      { page: 7, at: 900 },
    ],
    { from: 0.25, span: 0.5, length: 50 },
  );
  assert.deepEqual(cut, [
    { text: 'Before.', endFraction: 0.25 + 0.5 * (9 / 50), page: undefined },
    { text: 'Page 4. One one.', endFraction: 0.25 + 0.5 * (19 / 50), page: 4 },
    { text: 'Page 5. Two.', endFraction: 0.25 + 0.5 * (24 / 50), page: 5 },
  ]);
  assert.deepEqual(pagesOf('All of it.', [], { from: 0.5, span: 0.6, length: 10 }), [
    { text: 'All of it.', endFraction: 1, page: undefined },
  ]);
  assert.deepEqual(pagesOf('All of it.', [{ page: 1, at: 0 }], { from: 0, span: 0.5, length: 10 }), [
    { text: 'Page 1. All of it.', endFraction: 0.5, page: 1 },
  ]);
});
test('a long book keeps what is near the reader whole, and some of all the rest', () => {
  const all = Array.from({ length: 20 }, (_, i) => ({
    text: String.fromCharCode(97 + i).repeat(10),
    endFraction: i / 20,
  }));
  const letters = (room: number, side: 'first' | 'last') =>
    fitExcerpts(all, room, side)
      .map(({ text }) => text[0])
      .join('');
  assert.equal(letters(200, 'last'), 'abcdefghijklmnopqrst');
  assert.equal(letters(200, 'first'), 'abcdefghijklmnopqrst');
  // Half of the room is five parts. The other fifteen share as much, three to a place.
  assert.equal(letters(100, 'last'), 'adgjmpqrst');
  assert.equal(letters(100, 'first'), 'abcdehknqt');
  assert.equal(letters(199, 'last'), 'acegiklmnopqrst');
  assert.equal(all[0].text[0], 'a', 'the list that was given keeps its order');
  assert.deepEqual(fitExcerpts([], 10, 'last'), []);
  // One long part and a short one that fit together are both sent.
  const uneven = [90, 60].map((length) => ({ text: 'x'.repeat(length), endFraction: 1 }));
  assert.deepEqual(fitExcerpts(uneven, 150, 'first'), uneven);
  assert.deepEqual(fitExcerpts(uneven, 149, 'first'), [uneven[1]]);
});
