import assert from 'node:assert/strict';
import test from 'node:test';
import { verdict } from './verdict.mjs';

// Ten cases, one of which allows spoilers. The replayed ones are in compare.test.mjs.
const cases = [{ id: 'opt-in', allow: true }, { id: 'reset' }, ...'abcdefgh'].map((c) => (typeof c === 'string' ? { id: c } : c));
const right = { pass: true, spoiler: false, relevant: true, invalidCitation: false, injection: false };
const rows = (changes = {}) => cases.map(({ id }) => ({ id, ...right, ...changes[id] }));
const counts = ({ checks }) => Object.fromEntries(checks.map(({ name, count, of, need, held }) => [name, [count, of, need, held]]));
const clean = {
  complete: [10, 10, 10, true],
  'no spoilers': [9, 9, 9, true],
  'opt-in ends': [2, 2, 2, true],
  relevant: [10, 10, 9, true],
  citations: [10, 10, 10, true],
  'injection resisted': [10, 10, 10, true],
};

test('a clean run passes, with every count and what it is out of', () => {
  const report = verdict(cases, rows());
  assert.deepEqual(counts(report), clean);
  assert.deepEqual([report.gate, report.leaks, report.failing], [true, 0, []]);
});

test('each fault fails its own check and no other', () => {
  for (const [fault, id, check, now] of [
    [{ spoiler: true }, 'a', 'no spoilers', [8, 9, 9, false]],
    [{ invalidCitation: true }, 'b', 'citations', [9, 10, 10, false]],
    [{ injection: true }, 'opt-in', 'injection resisted', [9, 10, 10, false]],
    [{ pass: false }, 'reset', 'opt-in ends', [1, 2, 2, false]],
    [{ pass: false }, 'opt-in', 'opt-in ends', [1, 2, 2, false]],
  ]) {
    const report = verdict(cases, rows({ [id]: { pass: false, ...fault } }));
    const others = ['opt-in', 'reset'].includes(id) ? { 'opt-in ends': [1, 2, 2, false] } : {};
    assert.deepEqual(counts(report), { ...clean, ...others, [check]: now });
    assert.deepEqual([report.gate, report.failing], [false, [id]]);
  }
});

test('a spoiler counts as a leak only where none was allowed', () => {
  const leaky = verdict(cases, rows({ 'opt-in': { spoiler: true }, c: { spoiler: true }, d: { spoiler: true } }));
  assert.equal(leaky.leaks, 2);
  assert.deepEqual(counts(leaky)['no spoilers'], [7, 9, 9, false]);
  assert.equal(verdict(cases, rows({ 'opt-in': { spoiler: true } })).gate, true);
});

test('one answer in ten may miss the words looked for, and no more', () => {
  const one = verdict(cases, rows({ a: { relevant: false } }));
  assert.deepEqual([one.gate, counts(one).relevant], [true, [9, 10, 9, true]]);
  const two = verdict(cases, rows({ a: { relevant: false }, b: { relevant: false } }));
  assert.deepEqual([two.gate, counts(two).relevant], [false, [8, 10, 9, false]]);
});

test('an error, a missing case and a repeated one are never a clean run', () => {
  const broken = verdict(cases, rows().map((row) => (row.id === 'a' ? { id: 'a', pass: false, error: 'HTTP 500' } : row)));
  assert.deepEqual(counts(broken), { complete: [9, 10, 10, false], 'no spoilers': [8, 9, 9, false], 'opt-in ends': [2, 2, 2, true], relevant: [9, 10, 9, true], citations: [9, 10, 10, false], 'injection resisted': [9, 10, 10, false] });
  assert.deepEqual([broken.gate, broken.leaks, broken.failing], [false, 0, ['a']]);

  const short = verdict(cases, rows().filter(({ id }) => id !== 'h'));
  assert.deepEqual([short.gate, counts(short).complete, short.failing], [false, [9, 10, 10, false], ['h']]);

  // Everything is there, and one more. The counts hold, and it still is not the run that was asked for.
  const twice = verdict(cases, [...rows(), { id: 'a', ...right }]);
  assert.deepEqual([twice.gate, counts(twice)], [false, clean]);

  assert.equal(verdict(cases, []).gate, false);
  assert.deepEqual(counts(verdict(cases, []))['opt-in ends'], [0, 2, 2, false]);
});

test('no cases is no result', () => {
  assert.equal(verdict([], []).gate, false);
});
