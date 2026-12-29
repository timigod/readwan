import test from 'node:test';
import assert from 'node:assert/strict';
import {
  buildCompanionAskRequest as build,
  createCompanionSlip,
  encodeAsk,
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
      { text: 'visible', page: 4, endFraction: 0.1 },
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
    earlier: ['old', 'here', 'visible'],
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
    taskId: undefined,
    locator: undefined,
    selectionLocator: undefined,
    after: undefined,
    currentPage: undefined,
    bookTitle: undefined,
    history: [],
    focus: { kind: 'word', text: undefined, imageDataUrl: undefined },
    before: [],
    earlier: undefined,
    later: undefined,
  });
  assert.deepEqual(build({ ...base, earlier: input.earlier }).earlier, ['old', 'here', 'visible']);
});
test('the slip sends the current toggle and never interprets dialogue', () => {
  const slip = createCompanionSlip();
  const later = ['later'];
  assert.equal(slip.ask({ ...base, question: 'Spoil it' }).scope, 'through_here');
  slip.setScope('spoilers_allowed');
  const request = slip.ask({ ...base, question: 'No spoilers', later });
  assert.equal(request.scope, 'spoilers_allowed');
  assert.deepEqual(request.later, later);
  slip.close();
  assert.equal(slip.ask(base).scope, 'through_here');
});
test('stable section offsets and sentence context survive reflow', () => {
  const locator = { sectionIndex: 2, offset: 72 };
  const selectionLocator = { ...locator, offset: 52 };
  const selection = { page: 8, text: 'word', before: [], after: ['right'] };
  const req = build({
    ...base,
    taskId: 'define_here',
    here: { ...base.here, locator, page: 5 },
    selectionLocator,
    selection,
  });
  assert.deepEqual(req.locator, locator);
  assert.deepEqual(req.selectionLocator, selectionLocator);
  assert.equal(req.taskId, 'define_here');
  assert.deepEqual(req.after, ['right']);
  assert.throws(() => encodeAsk({ ...req, after: ['x'.repeat(2049)] }), /Excerpt too long/);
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
  for (const patch of [{ later: ['secret'] }, { history: [{ ...pair, pastLimit: true }] }])
    assert.throws(() => encodeAsk({ ...request, ...patch }), { message: 'Evidence past reading limit.' });
  assert.doesNotThrow(() => encodeAsk({ ...request, later: [] }));
  const before = ['x'.repeat(2044), '界'];
  assert.doesNotThrow(() => encodeAsk({ ...request, before }));
  assert.throws(() => encodeAsk({ ...request, before: [...before, ''] }), { message: 'Excerpt too long.' });
  const selection = { text: 'x', before: [], page: 3 };
  assert.doesNotThrow(() => build({ ...base, here, selection }));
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
