import test from 'node:test';
import assert from 'node:assert/strict';
import {
  enqueueMargin as queue,
  mergeMarginState as merge,
  rebaseMargin as rebase,
  type MarginCache,
  type QueuedChange,
} from '../src/companion/sync.ts';
import type {
  CompanionThreadRecord,
  CompanionTurnRecord,
} from '../../../packages/core/companion-contract.ts';

const turn: CompanionTurnRecord = {
  turnId: 'a',
  seq: 0,
  question: 'q',
  answer: 'a',
  pastLimit: false,
  evidenceFraction: 0,
  citedPages: [],
  createdAt: 1,
};
const row: CompanionThreadRecord = {
  id: 'x',
  editionId: 'book',
  color: null,
  anchor: { editionHash: 'h', format: 'epub' },
  generation: 0,
  head: 4,
  deleted: false,
  updatedAt: 3,
  turns: [turn],
};
const other = { ...row, id: 'y' };
const tomb = { ...row, turns: [], deleted: true, head: 5, generation: 1 };
const save = { opId: '1', kind: 'upsert', thread: row } as const;
const append = { opId: '2', kind: 'append', threadId: 'x', turn: { ...turn, turnId: 'b' } } as const;
const del = { opId: '3', kind: 'delete', threadId: 'x' } as const;
const empty: MarginCache = { revision: 0, threads: [], outbox: [] };
const cache: MarginCache = { revision: 8, threads: [row, other], outbox: [save, append] };
test('revision and head never regress and removal wins across devices', () => {
  const fresh = { ...row, head: 5 };
  assert.deepEqual(merge(cache, { revision: 9, threads: [fresh] }), {
    ...cache,
    revision: 9,
    threads: [fresh, other],
  });
  for (const head of [3, 4])
    assert.deepEqual(merge(cache, { revision: 2, threads: [{ ...row, color: 'blue', head }] }), cache);
  const gone = merge(cache, { revision: 11, threads: [tomb] });
  assert.deepEqual(gone, { revision: 11, threads: [tomb, other], outbox: [] });
  assert.deepEqual(merge(gone, { revision: 11, threads: [{ ...row, head: 9 }] }), gone);
  assert.deepEqual(
    merge({ ...cache, threads: [{ ...row, head: 7 }] }, { revision: 9, threads: [tomb] }).threads,
    [tomb],
  );
  assert.deepEqual(merge(empty, cache), { ...cache, outbox: [] });
  assert.deepEqual(rebase({ ...gone, outbox: [append] }), { threads: [other], ops: [] });
  assert.strictEqual(queue(gone, save), gone);
  assert.deepEqual(queue(gone, { ...append, threadId: 'y' }).outbox, [{ ...append, threadId: 'y' }]);
});
test('outbox keeps stable identities and discards edits for a removed thread only', () => {
  assert.strictEqual(queue(cache, save), cache);
  for (const op of [
    { ...save, opId: '' },
    { ...del, threadId: '' },
  ])
    assert.throws(() => queue(empty, op), { message: 'Missing note or operation.' });
  const another = { ...save, thread: other, opId: '4' };
  const both = queue(queue(queue(empty, save), another), append);
  assert.deepEqual(both, { ...empty, outbox: [save, another, append] });
  const deleted = queue(both, del);
  assert.deepEqual(deleted.outbox, [another, del]);
  assert.strictEqual(queue(deleted, save), deleted);
  assert.deepEqual(queue(deleted, { ...append, threadId: 'y' }).outbox, [
    another,
    del,
    { ...append, threadId: 'y' },
  ]);
  assert.deepEqual(rebase(queue(cache, del)), { threads: [other], ops: [del] });
  assert.deepEqual(rebase(queue(empty, del)), { threads: [], ops: [del] });
});
test('offline create and append project new heads in order and rebase on the exact remote prefix', () => {
  const local = queue(queue(empty, save), append);
  assert.deepEqual(merge(local, empty), local);
  const created = { ...row, head: 1 },
    appended = { ...append.turn, seq: 1 };
  assert.deepEqual(rebase(local), {
    ops: [
      { ...save, thread: created, expectedHead: 0 },
      { ...append, turn: appended, expectedHead: 1 },
    ],
    threads: [{ ...created, head: 2, turns: [turn, appended] }],
  });
  const remote = {
    ...row,
    head: 8,
    turns: [
      { ...turn, answer: 'remote' },
      { ...turn, turnId: 'c', seq: 7 },
    ],
  };
  const change = {
    ...save,
    thread: { ...row, color: 'green', turns: [turn, { ...turn, turnId: 'd', seq: 11 }] },
  };
  const rebased = { ...change.thread, head: 9, turns: [...remote.turns, change.thread.turns[1]] };
  const next = { ...append.turn, seq: 12 };
  assert.deepEqual(rebase({ ...cache, threads: [remote], outbox: [change, append] }), {
    ops: [
      { ...change, thread: rebased, expectedHead: 8 },
      { ...append, turn: next, expectedHead: 9 },
    ],
    threads: [{ ...rebased, head: 10, turns: [...rebased.turns, next] }],
  });
  assert.deepEqual(rebase({ ...cache, outbox: [{ ...append, turn }] }), { ops: [], threads: [row, other] });
  assert.deepEqual(local.outbox, [save, append]);
  assert.equal(row.head, 4);
});
test('incompatible edits fail without overwriting another edition', () => {
  assert.throws(() => rebase(queue(empty, append)), { message: 'Unknown note.' });
  for (const thread of [tomb, { ...row, generation: 1 }, { ...row, editionId: 'other' }]) {
    const op: QueuedChange = { ...save, thread };
    assert.throws(() => rebase({ ...cache, outbox: [op] }), { message: 'Mismatched note.' });
  }
  assert.throws(() => rebase(queue(empty, { ...save, thread: tomb })));
});
test('pull pages extend the same head, discard overlap, and replace generations', () => {
  const b = { ...turn, seq: 1, turnId: 'b' };
  const next = { ...row, turns: [turn, b] };
  const pull = (r: CompanionThreadRecord) => merge(cache, { revision: 10, threads: [r] }).threads[0];
  assert.deepEqual(pull(next), next);
  assert.deepEqual(pull({ ...next, head: 3 }), row);
  assert.deepEqual(pull({ ...row, head: 5, color: 'blue', turns: [] }), { ...row, head: 5, color: 'blue' });
  const reset = { ...row, generation: 1, head: 5, turns: [{ ...turn, turnId: 'new' }] };
  assert.deepEqual(pull(reset), reset);
  const prior = {
    ...row,
    turns: [
      { ...turn, seq: 5 },
      { ...b, seq: 11 },
    ],
  };
  assert.deepEqual(merge({ ...cache, threads: [prior] }, { revision: 10, threads: [next] }).threads, [prior]);
  const edit = rebase({ ...cache, outbox: [save] });
  assert.deepEqual(edit.ops, [{ ...save, expectedHead: 4, thread: { ...row, head: 5, turns: [] } }]);
  assert.deepEqual(edit.threads[0].turns, [turn]);
});
