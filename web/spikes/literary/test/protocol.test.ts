import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyMutation, counterOf, kindOfMove, makeEventId, rebase, type Mutation } from '../src/offline/protocol.ts';

const at = (fraction: number) => ({ fraction, canonical: `at ${fraction}` });
const progress = (n: number, fraction: number, kind: 'passive' | 'explicit_resume' = 'passive'): Mutation => ({
  mutationId: `m${n}`, entity: 'progress', key: 'book', editionId: 'book',
  op: { eventId: makeEventId(n, 'a'), epoch: 1, kind, locator: at(fraction) },
});
const highlight = (n: number, op: object): Mutation => ({
  mutationId: `h${n}`, entity: 'annotation', key: 'h', editionId: 'book',
  op: { id: 'h', baseRevision: n - 1, ...op } as Extract<Mutation, { entity: 'annotation' }>['op'],
});

test('event ids sort by counter, whatever their length', () => {
  const ids = [0, 1, 35, 36, 1295, 1296, 1e9, Date.UTC(2100, 0)].map((n) => makeEventId(n, 'device'));
  assert.deepEqual([...ids].sort(), ids);
  assert.equal(ids[1], '00000000001-device');
});

test('the counter can be read back from an id', () => {
  for (const n of [0, 1, 36, 123_456_789]) assert.equal(counterOf(makeEventId(n, 'a-b-c')), n);
  for (const id of ['', 'legacy', '123-a', '000000000001-a', 'x00000000001-a', '0000000000A-a', '00000000001']) assert.equal(counterOf(id), 0, id);
});

test('each change is applied by the rules for its kind', () => {
  const read = applyMutation(null, progress(1, 0.4));
  assert.ok('resumeLocator' in read && read.resumeLocator.fraction === 0.4);
  const made = applyMutation(null, highlight(1, { kind: 'upsert', body: 'note', color: 'amber', anchor: 'x', quote: 'q' }));
  assert.ok('deleted' in made && made.deleted === false);
  const gone = applyMutation(made, highlight(2, { kind: 'delete' }));
  assert.ok('deleted' in gone && gone.deleted === true);
});

test('unsent changes sit on top of what the server said, in order', () => {
  assert.equal(rebase(null, []), null);
  const server = applyMutation(null, progress(1, 0.2));
  assert.equal(rebase(server, []), server);
  const view = rebase(server, [progress(2, 0.5), progress(3, 0.3, 'explicit_resume')]);
  assert.ok(view && 'resumeLocator' in view);
  assert.equal(view.resumeLocator.fraction, 0.3);
  assert.equal(view.furthestLocator.fraction, 0.5);
});

test('reading on is passive; turning back, and what follows, is a choice', () => {
  const read = (...mutations: Mutation[]) => rebase(null, mutations) as Parameters<typeof kindOfMove>[0];
  assert.equal(kindOfMove(null, 0.5), 'passive');
  const there = read(progress(1, 0.5));
  assert.equal(kindOfMove(there, 0.6), 'passive');
  assert.equal(kindOfMove(there, 0.5), 'passive');
  assert.equal(kindOfMove(there, 0.4), 'explicit_resume');
  assert.equal(kindOfMove(read(progress(1, 0.5), progress(2, 0.4, 'explicit_resume')), 0.45), 'explicit_resume');
});

test('the book reopens where the reader was, whichever way they went', () => {
  let state = null as Parameters<typeof kindOfMove>[0];
  [0.1, 0.5, 0.3, 0.35, 0.9, 0.2].forEach((fraction, i) => {
    state = applyMutation(state, progress(i + 1, fraction, kindOfMove(state, fraction))) as NonNullable<typeof state>;
    assert.equal(state.resumeLocator.fraction, fraction);
  });
  assert.equal(state?.furthestLocator.fraction, 0.9);
});
