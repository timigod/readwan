import test from 'node:test';
import assert from 'node:assert/strict';
import {
  applyProgressOp,
  applyAnnotationOp,
  conflictsOf,
  type AnnotationState,
} from '../sync-contract.ts';

test('applyProgressOp initializes state, clamps fractions, and separates resume from furthest', () => {
  const s1 = applyProgressOp(null, {
    eventId: 'e01',
    epoch: 1,
    kind: 'passive',
    locator: { fraction: 0.5, canonical: 'p:50' },
  });
  assert.equal(s1.resumeLocator.fraction, 0.5);
  assert.equal(s1.furthestLocator.fraction, 0.5);
  assert.equal(s1.completed, false);
  assert.equal(s1.resumeExplicit, false);

  // Exact bounds and out-of-bounds clamp cleanly to [0, 1].
  const clampedLow = applyProgressOp(null, {
    eventId: 'e00',
    epoch: 1,
    kind: 'explicit_resume',
    locator: { fraction: -0.2, canonical: 'p:0' },
  });
  assert.equal(clampedLow.resumeLocator.fraction, 0);
  assert.equal(clampedLow.resumeExplicit, true);

  // Non-completing advance keeps completed=false.
  const midAdvance = applyProgressOp(s1, {
    eventId: 'e01b',
    epoch: 1,
    kind: 'passive',
    locator: { fraction: 0.7, canonical: 'p:70' },
  });
  assert.equal(midAdvance.completed, false);
  assert.equal(midAdvance.furthestLocator.canonical, 'p:70');

  // Same fraction with smaller/equal canonical does NOT replace furthestLocator.
  const sameFracLower = applyProgressOp(midAdvance, {
    eventId: 'e01c',
    epoch: 1,
    kind: 'passive',
    locator: { fraction: 0.7, canonical: 'p:69' },
  });
  assert.equal(sameFracLower.furthestLocator.canonical, 'p:70');
  const sameFracEqual = applyProgressOp(midAdvance, {
    eventId: 'e01d',
    epoch: 1,
    kind: 'passive',
    locator: { fraction: 0.7, canonical: 'p:70' },
  });
  assert.strictEqual(sameFracEqual.furthestLocator, midAdvance.furthestLocator);

  // Same fraction with greater canonical advances furthestLocator.
  const sameFracHigher = applyProgressOp(midAdvance, {
    eventId: 'e01e',
    epoch: 1,
    kind: 'passive',
    locator: { fraction: 0.7, canonical: 'p:71' },
  });
  assert.equal(sameFracHigher.furthestLocator.canonical, 'p:71');

  const clampedHigh = applyProgressOp(sameFracHigher, {
    eventId: 'e02',
    epoch: 1,
    kind: 'passive',
    locator: { fraction: 1.5, canonical: 'p:100' },
    completed: true,
  });
  assert.equal(clampedHigh.furthestLocator.fraction, 1);
  assert.equal(clampedHigh.completed, true);

  // Explicit backward jump changes resumeLocator while keeping furthestLocator and completed.
  const jumpedBack = applyProgressOp(clampedHigh, {
    eventId: 'e03',
    epoch: 1,
    kind: 'explicit_resume',
    locator: { fraction: 0.2, canonical: 'p:20' },
  });
  assert.equal(jumpedBack.resumeLocator.canonical, 'p:20');
  assert.equal(jumpedBack.furthestLocator.canonical, 'p:100');
  assert.equal(jumpedBack.completed, true);
  assert.equal(jumpedBack.resumeExplicit, true);

  // Passive update after explicit resume updates furthest if further, never overrides explicit resume.
  const passiveAfterExplicit = applyProgressOp(jumpedBack, {
    eventId: 'e04',
    epoch: 1,
    kind: 'passive',
    locator: { fraction: 1, canonical: 'p:101' },
  });
  assert.equal(passiveAfterExplicit.resumeLocator.canonical, 'p:20');
  assert.equal(passiveAfterExplicit.furthestLocator.canonical, 'p:101');
});

test('applyProgressOp enforces epoch boundaries, duplicate idempotency, and deterministic tie-breaks', () => {
  const s1 = applyProgressOp(null, {
    eventId: 'e10',
    epoch: 1,
    kind: 'passive',
    locator: { fraction: 0.9, canonical: 'p:90' },
    completed: true,
  });

  // Duplicate eventId at same fraction does not replace resumeLocator.
  const dupPassive = applyProgressOp(s1, {
    eventId: 'e10',
    epoch: 1,
    kind: 'passive',
    locator: { fraction: 0.9, canonical: 'p:90-alt' },
  });
  assert.equal(dupPassive.resumeLocator.canonical, 'p:90');

  // Restart with same epoch cannot wipe progress.
  assert.strictEqual(
    applyProgressOp(s1, {
      eventId: 'e11',
      epoch: 1,
      kind: 'restart',
      locator: { fraction: 0, canonical: 'p:0' },
    }),
    s1,
  );

  // Restart with incremented epoch starts fresh reading session.
  const s2 = applyProgressOp(s1, {
    eventId: 'e12',
    epoch: 2,
    kind: 'restart',
    locator: { fraction: 0.01, canonical: 'p:1' },
  });
  assert.equal(s2.epoch, 2);
  assert.equal(s2.completed, false);
  assert.equal(s2.resumeExplicit, false);
  assert.equal(s2.furthestLocator.canonical, 'p:1');

  // Explicit resume on a brand-new epoch preserves resumeExplicit=true.
  const s3 = applyProgressOp(s2, {
    eventId: 'e12b',
    epoch: 3,
    kind: 'explicit_resume',
    locator: { fraction: 0.05, canonical: 'p:5' },
  });
  assert.equal(s3.epoch, 3);
  assert.equal(s3.resumeExplicit, true);

  // Stale offline event from older epoch cannot overwrite or re-complete newer epoch.
  assert.strictEqual(
    applyProgressOp(s2, {
      eventId: 'e13',
      epoch: 1,
      kind: 'passive',
      locator: { fraction: 1, canonical: 'p:100' },
      completed: true,
    }),
    s2,
  );

  // Concurrent passive updates: behind loses, equal fraction breaks tie strictly by eventId.
  const passiveAhead = applyProgressOp(s2, {
    eventId: 'e15',
    epoch: 2,
    kind: 'passive',
    locator: { fraction: 0.3, canonical: 'p:30' },
  });
  const passiveBehind = applyProgressOp(passiveAhead, {
    eventId: 'e99',
    epoch: 2,
    kind: 'passive',
    locator: { fraction: 0.2, canonical: 'p:20' },
  });
  assert.equal(passiveBehind.resumeLocator.canonical, 'p:30');
  assert.equal(passiveBehind.resumeEventId, 'e15');

  const passiveTieLoses = applyProgressOp(passiveAhead, {
    eventId: 'e14',
    epoch: 2,
    kind: 'passive',
    locator: { fraction: 0.3, canonical: 'p:30b' },
  });
  assert.equal(passiveTieLoses.resumeEventId, 'e15');

  const passiveTieWins = applyProgressOp(passiveAhead, {
    eventId: 'e16',
    epoch: 2,
    kind: 'passive',
    locator: { fraction: 0.3, canonical: 'p:30c' },
  });
  assert.equal(passiveTieWins.resumeEventId, 'e16');
  assert.equal(passiveTieWins.resumeLocator.canonical, 'p:30c');

  // Concurrent explicit_resume uses strict deterministic eventId tie-break (duplicate does not replace).
  const expA = applyProgressOp(passiveTieWins, {
    eventId: 'e20',
    epoch: 2,
    kind: 'explicit_resume',
    locator: { fraction: 0.1, canonical: 'p:10' },
  });
  const expDup = applyProgressOp(expA, {
    eventId: 'e20',
    epoch: 2,
    kind: 'explicit_resume',
    locator: { fraction: 0.05, canonical: 'p:5-dup' },
  });
  assert.equal(expDup.resumeLocator.canonical, 'p:10');

  const expOlder = applyProgressOp(expA, {
    eventId: 'e19',
    epoch: 2,
    kind: 'explicit_resume',
    locator: { fraction: 0.05, canonical: 'p:5' },
  });
  assert.equal(expOlder.resumeLocator.canonical, 'p:10');

  const expNewer = applyProgressOp(expA, {
    eventId: 'e21',
    epoch: 2,
    kind: 'explicit_resume',
    locator: { fraction: 0.05, canonical: 'p:5' },
  });
  assert.equal(expNewer.resumeLocator.canonical, 'p:5');
  assert.equal(expNewer.resumeEventId, 'e21');
});

test('applyAnnotationOp merges disjoint edits, preserves concurrent body conflicts, and lets delete win permanently', () => {
  const created = applyAnnotationOp(null, {
    kind: 'upsert',
    id: 'ann-1',
    baseRevision: 0,
    anchor: 'cfi(/6/4!/4/2)',
    quote: 'Call me Ishmael.',
  });
  assert.equal(created.color, 'amber');
  assert.equal(created.body, '');
  assert.equal(created.revision, 1);
  assert.deepEqual(created.conflictBodies, []);
  assert.equal(created.conflictBody, null);

  // Concurrent edit into empty body writes directly without spawning a bogus conflict.
  const filledFromEmpty = applyAnnotationOp(created, {
    kind: 'upsert',
    id: 'ann-1',
    baseRevision: 0,
    anchor: 'cfi(/6/4!/4/2)',
    quote: 'Call me Ishmael.',
    body: 'Opening line',
  });
  assert.equal(filledFromEmpty.body, 'Opening line');
  assert.equal(filledFromEmpty.conflictBody, null);
  assert.equal(filledFromEmpty.revision, 2);

  // Sequential edit at current revision overwrites cleanly (not concurrent).
  const editedSequentially = applyAnnotationOp(filledFromEmpty, {
    kind: 'upsert',
    id: 'ann-1',
    baseRevision: 2,
    anchor: 'cfi(/6/4!/4/2)',
    quote: 'Call me Ishmael.',
    body: 'Revised opening line',
  });
  assert.equal(editedSequentially.body, 'Revised opening line');
  assert.equal(editedSequentially.conflictBody, null);
  assert.equal(editedSequentially.color, 'amber');
  assert.equal(editedSequentially.revision, 3);

  // Color-only edit omitting body preserves body and color cleanly.
  const recoloredOnly = applyAnnotationOp(editedSequentially, {
    kind: 'upsert',
    id: 'ann-1',
    baseRevision: 1,
    anchor: 'cfi(/6/4!/4/2)',
    quote: 'Call me Ishmael.',
    color: 'sage',
  });
  assert.equal(recoloredOnly.color, 'sage');
  assert.equal(recoloredOnly.body, 'Revised opening line');
  assert.equal(recoloredOnly.conflictBody, null);
  assert.equal(recoloredOnly.revision, 4);

  // Concurrent upsert carrying the exact same body text must NOT record a false conflict.
  const sameBodyConcurrent = applyAnnotationOp(recoloredOnly, {
    kind: 'upsert',
    id: 'ann-1',
    baseRevision: 1,
    anchor: 'cfi(/6/4!/4/2)',
    quote: 'Call me Ishmael.',
    body: 'Revised opening line',
  });
  assert.equal(sameBodyConcurrent.conflictBody, null);
  assert.equal(sameBodyConcurrent.revision, 5);

  // Concurrent conflicting body edit when body is non-empty preserves conflictBody.
  const conflicted = applyAnnotationOp(sameBodyConcurrent, {
    kind: 'upsert',
    id: 'ann-1',
    baseRevision: 1,
    anchor: 'cfi(/6/4!/4/2)',
    quote: 'Call me Ishmael.',
    body: 'Offline plane note',
  });
  assert.equal(conflicted.body, 'Revised opening line');
  assert.equal(conflicted.conflictBody, 'Offline plane note');
  assert.deepEqual(conflicted.conflictBodies, ['Offline plane note']);
  assert.equal(conflicted.revision, 6);

  // Delete wins and creates a tombstone; stale upserts and duplicate deletes cannot resurrect.
  const deleted = applyAnnotationOp(conflicted, {
    kind: 'delete',
    id: 'ann-1',
    baseRevision: 2,
  });
  assert.equal(deleted.deleted, true);
  assert.equal(deleted.revision, 7);
  assert.deepEqual(deleted.conflictBodies, ['Offline plane note']);
  assert.strictEqual(applyAnnotationOp(deleted, { kind: 'delete', id: 'ann-1', baseRevision: 7 }), deleted);
  assert.strictEqual(
    applyAnnotationOp(deleted, {
      kind: 'upsert',
      id: 'ann-1',
      baseRevision: 10,
      anchor: 'cfi(/6/4!/4/2)',
      quote: 'Call me Ishmael.',
      body: 'Attempted resurrection',
    }),
    deleted,
  );

  // Out-of-order delete arriving before create still records clean empty tombstone.
  const deleteFirst = applyAnnotationOp(null, { kind: 'delete', id: 'ann-2', baseRevision: 0 });
  assert.equal(deleteFirst.deleted, true);
  assert.equal(deleteFirst.revision, 1);
  assert.equal(deleteFirst.anchor, '');
  assert.equal(deleteFirst.quote, '');
  assert.equal(deleteFirst.color, '');
  assert.equal(deleteFirst.body, '');
  assert.equal(deleteFirst.conflictBody, null);
  assert.deepEqual(deleteFirst.conflictBodies, []);
});

const note = (body: string | undefined, baseRevision: number, resolveConflicts?: boolean) => ({
  kind: 'upsert' as const,
  id: 'ann-3',
  baseRevision,
  anchor: 'a',
  quote: 'q',
  ...(body === undefined ? {} : { body }),
  ...(resolveConflicts === undefined ? {} : { resolveConflicts }),
});
const orders = <T>(items: T[]): T[][] =>
  items.length < 2
    ? [items]
    : items.flatMap((item, i) =>
        orders([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [item, ...rest]),
      );

test('every text written at the same time survives, in any order and however often it is sent', () => {
  const start = applyAnnotationOp(null, note('start', 0));
  for (const texts of orders(['phone', 'tablet', 'laptop', 'e-reader'])) {
    let state = start;
    for (const text of [...texts, ...texts]) state = applyAnnotationOp(state, note(text, 1));
    // The first arrives before anyone else has moved on, so it is simply the next text.
    assert.equal(state.body, texts[0]);
    assert.deepEqual(state.conflictBodies, texts.slice(1));
    assert.equal(state.conflictBody, texts[3]);
  }
});

test('saved texts stay until the reader settles them having seen them all', () => {
  let state = applyAnnotationOp(null, note('one', 0));
  for (const text of ['two', 'three', 'four']) state = applyAnnotationOp(state, note(text, 1));
  assert.equal(state.body, 'two');
  assert.deepEqual(state.conflictBodies, ['three', 'four']);
  assert.equal(state.revision, 4);

  // An ordinary edit keeps them. Choosing one of them moves it into the note.
  const edited = applyAnnotationOp(state, note('two, longer', 4));
  assert.equal(edited.body, 'two, longer');
  assert.deepEqual(edited.conflictBodies, ['three', 'four']);
  assert.equal(edited.conflictBody, 'four');
  const chosen = applyAnnotationOp(state, note('four', 4, false));
  assert.equal(chosen.body, 'four');
  assert.deepEqual(chosen.conflictBodies, ['three']);
  assert.equal(chosen.conflictBody, 'three');

  // Settled with new words, with the text already showing, or without sending a text at all.
  for (const [body, expected] of [
    ['all of them', 'all of them'],
    ['two', 'two'],
    [undefined, 'two'],
  ] as const) {
    const settled = applyAnnotationOp(state, note(body, 4, true));
    assert.equal(settled.body, expected);
    assert.deepEqual(settled.conflictBodies, []);
    assert.equal(settled.conflictBody, null);
    assert.equal(settled.revision, 5);
  }

  // An answer that missed the latest text settles nothing, and is kept like any other text.
  const late = applyAnnotationOp(state, note('answer', 3, true));
  assert.equal(late.body, 'two');
  assert.deepEqual(late.conflictBodies, ['three', 'four', 'answer']);
  assert.deepEqual(applyAnnotationOp(state, note('two', 3, true)).conflictBodies, ['three', 'four']);
});

test('a note saved when only one conflicting text was kept still has it', () => {
  const { conflictBodies: _, ...old } = {
    ...applyAnnotationOp(null, note('mine', 0)),
    conflictBody: 'theirs' as string | null,
  };
  assert.deepEqual(conflictsOf(old), ['theirs']);
  assert.deepEqual(conflictsOf({ ...old, conflictBody: null }), []);
  assert.deepEqual(conflictsOf({ conflictBody: 'b', conflictBodies: ['a', 'b'] }), ['a', 'b']);
  const next = applyAnnotationOp(old as AnnotationState, note('third', 0));
  assert.deepEqual(next.conflictBodies, ['theirs', 'third']);
});
