import test from 'node:test';
import assert from 'node:assert/strict';
import {
  comparePages,
  furtherAhead,
  isStrip,
  memberRole,
  pageIndex,
  pagesLeft,
  response,
  visualPage,
  type Reply,
} from '../src/rules.ts';
import { confidentPanels, WHOLE_PAGE } from '../../spikes/visual/src/rules/views.ts';
import { applyProgressOp, applyAnnotationOp } from '../../../packages/core/sync-contract.ts';
import { label } from '../src/ui.ts';

test('page indices take precedence, foreign places use fraction, both clamp', () => {
  assert.equal(pageIndex(undefined, 0), 0);
  for (const canonical of ['xp:3', 'p:3a', 'p:'])
    assert.equal(pageIndex({ canonical, fraction: 0.4 }, 10), 4);
  assert.equal(pageIndex({ canonical: 'p:2', fraction: 0.8 }, 10), 2);
  assert.equal(pageIndex({ canonical: 'p:15', fraction: 0 }, 10), 9);
  assert.equal(pageIndex({ canonical: 'koreader:opaque', fraction: 0.6 }, 10), 6);
  assert.equal(pageIndex({ canonical: 'p:-2', fraction: 1 }, 10), 9);
});
test('one page left is singular', () => {
  assert.deepEqual([0, 1, 2].map(pagesLeft), ['0 pages left', '1 page left', '2 pages left']);
});
test('panel order, confidence and spread halves survive the server adapter', () => {
  const a = { x: 0, y: 0, w: 0.5, h: 1 },
    b = { ...a, x: 0.5 };
  const page = { index: 0, width: 10, height: 20, isGreyscale: true, isSpread: false };
  const ordered = {
    ...page,
    panels: [
      { id: 'a', rect: a, confidence: 1 },
      { id: 'b', rect: b, confidence: 0.95 },
    ],
    readingOrder: ['b', 'a'],
    orderConfidence: 0.81,
    pairedWithNext: true,
    cropRect: a,
  };
  const plain = visualPage(page, 'page');
  assert.equal(plain.split, null);
  assert.equal(plain.crop, WHOLE_PAGE);
  assert.equal(plain.panels, null);
  assert.equal(visualPage({ ...ordered, readingOrder: undefined }, 'x').panels, null);
  const first = visualPage(ordered, 'url');
  assert.equal(first.panels?.confidence, 0.95);
  assert.equal(first.split, 'first');
  assert.deepEqual(confidentPanels(first.panels), [b, a]);
  assert.equal(visualPage(page, 'next', true).split, 'second');
  assert.equal(confidentPanels(visualPage({ ...ordered, orderConfidence: 0.79 }, 'x').panels), null);
  assert.equal(confidentPanels(visualPage({ ...ordered, orderConfidence: undefined }, 'x').panels), null);
  for (const readingOrder of [['a'], ['b', 'x'], ['b', 'b'], ['b', 'a', 'b'], []])
    assert.equal(visualPage({ ...ordered, readingOrder }, 'x').panels, null);
});
test('partial writes cannot skip other devices, tombstones survive pulls', () => {
  const locator = { fraction: 0.8, canonical: 'p:8' };
  const progress = {
    ...applyProgressOp(null, { eventId: 'one', kind: 'passive', locator, epoch: 2 }),
    editionId: 'a',
    syncRevision: 5,
  };
  const annotation = {
    ...applyAnnotationOp(null, { id: 'note', kind: 'delete', baseRevision: 2 }),
    editionId: 'b',
    syncRevision: 6,
  };
  const reply: Reply = { revision: 6, progress: [progress], annotations: [annotation] };
  const pull = response(reply, 3);
  assert.equal(pull.cursor, 6);
  assert.deepEqual(pull.acked, []);
  assert.deepEqual(pull.changes, [
    { entity: 'progress', key: 'a', editionId: 'a', state: progress, seq: 5 },
    { entity: 'annotation', key: 'note', editionId: 'b', state: annotation, seq: 6 },
  ]);
  assert.deepEqual(
    response({ ...reply, results: [{ opId: 'u', status: 'other' as 'applied' }] }, 3).acked,
    [],
  );
  const push = response(
    {
      ...reply,
      results: [
        { opId: 'a', status: 'duplicate' },
        { opId: 'b', status: 'applied' },
        { opId: 'c', status: 'rejected' },
      ],
    },
    3,
  );
  assert.equal(push.cursor, 3);
  assert.deepEqual(push.acked, ['a', 'b', 'c']);
});
test('every unsettled text of a note arrives, also from a server that keeps only one', () => {
  const { conflictBodies, ...note } = {
    ...applyAnnotationOp(null, {
      id: 'n',
      kind: 'upsert',
      baseRevision: 0,
      anchor: 'a',
      quote: 'q',
      body: 'x',
    }),
    conflictBody: 'z' as string | null,
    editionId: 'b',
    syncRevision: 1,
  };
  const pull = (state: object) =>
    response({ revision: 1, progress: [], annotations: [state] } as unknown as Reply, 0).changes[0].state;
  assert.deepEqual(pull({ ...note, conflictBodies: ['y', 'z'] }), { ...note, conflictBodies: ['y', 'z'] });
  assert.deepEqual(pull(note), { ...note, conflictBodies: ['z'] });
  assert.deepEqual(pull({ ...note, conflictBody: null }), { ...note, conflictBody: null, conflictBodies });
});
test('titles and names keep their own words and cannot inject markup', () => {
  assert.equal(label('Book <1>'), 'Book &#60;1&#62;');
  for (const title of [
    'Manifest Destiny',
    'OPDS for Librarians',
    'CFI',
    'WebPub',
    'API key',
    'Title\u2014Book',
  ])
    assert.equal(label(title), title);
  assert.equal(label(undefined), '');
});
test('archive order follows the server across numeric runs and hidden prefixes', () => {
  const files = ['B1', 'b10', 'b0', 'b000', 'b2', 'b2c', 'b1', 'b011', 'b12', 'b21', 'a1'];
  assert.deepEqual(files.sort(comparePages), [
    'a1',
    'b0',
    'b000',
    'B1',
    'b1',
    'b2',
    'b2c',
    'b10',
    'b011',
    'b12',
    'b21',
  ]);
  assert.equal(comparePages('', ''), 0);
  assert.equal(comparePages('abc', 'abc'), 0);
  assert(comparePages('abc', 'abcd') < 0);
  assert(comparePages('a0', 'a0b') < 0);
  assert(comparePages('0b', '00Z') < 0);
  assert(comparePages('xy', 'x9') > 0);
  assert(comparePages('x9', 'xy') < 0);
  assert(comparePages('9', '-') > 0);
  assert(comparePages('a10', 'a2') > 0);
  assert(comparePages('A', 'B') < 0);
  assert(comparePages('p2', 'P10') < 0);
  assert(comparePages('A10', 'a2') > 0);
  assert(comparePages('p02', 'p2') < 0);
  assert(comparePages('p00', 'p0') > 0);
  assert(comparePages('a0', 'a10') < 0);
  assert(comparePages('b10', 'b2') > 0);
  assert(comparePages('p3', 'p20') < 0);
  assert(comparePages('p9', 'p8') > 0);
  assert(comparePages('a', 'aa') < 0);
  assert.equal(comparePages('p11', 'p12'), -1);
  assert.equal(comparePages('p12', 'p11'), 1);
  assert(comparePages('p9', 'p10') < 0);
  assert(comparePages('b', 'a') > 0);
  assert(comparePages('A', 'a') < 0);
  assert(comparePages('a', 'A') > 0);
  assert(comparePages('00', '01') < 0);
});
test('only a majority of tall images among the first eight selects a strip', () => {
  const tall = { width: 100, height: 251 },
    short = { width: 100, height: 250 };
  assert.equal(isStrip([tall, tall, short]), true);
  assert.equal(isStrip([tall, short]), false);
  assert.equal(isStrip([...Array(4).fill(short), ...Array(5).fill(tall)]), false);
});
test('a place further than where the book opens is offered once', () => {
  const at = (fraction: number) => ({ fraction, canonical: 'p:' + fraction });
  const offer = (resume: number, far: number, seen?: number) =>
    furtherAhead({ resumeLocator: at(resume), furthestLocator: at(far) }, seen);
  assert.deepEqual(offer(0.125, 0.4167), at(0.4167));
  assert.deepEqual(offer(0.125, 0.4167, 0.4), at(0.4167));
  assert.equal(offer(0.125, 0.4167, 0.4167), undefined, 'already turned down');
  assert.equal(offer(0.125, 0.4167, 0.5), undefined);
  assert.equal(offer(0.5, 0.5), undefined);
  assert.equal(offer(0, 0.01), undefined, 'a hundredth is the same place');
  assert.deepEqual(offer(0, 0.011), at(0.011));
  assert.equal(offer(0.5, 0.2), undefined);
  assert.equal(furtherAhead({ resumeLocator: at(0.2) }), undefined);
});
test('each role has the powers the shared contract gives it', () => {
  assert.deepEqual((['owner', 'admin', 'friend'] as const).map(memberRole), [
    'owner',
    'delegated-admin',
    'member',
  ]);
});
