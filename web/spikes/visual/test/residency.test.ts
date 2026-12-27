import assert from 'node:assert/strict';
import test from 'node:test';
import { BYTES_PER_PIXEL, budgetFor, planEviction, planResidency } from '../src/rules/residency.ts';

const MIB = 1048576;
const want = (key: string, bytes: number, visible = false) => ({ key, bytes, visible });

test('phones and tablets get the strict budget', () => {
  const strict = { residentBytes: 64 * MIB, bitmapBytes: 32 * MIB, maxDecodesInFlight: 1 };
  assert.deepEqual(budgetFor('phone'), strict);
  assert.deepEqual(budgetFor('tablet'), strict);
  assert.deepEqual(budgetFor('desktop'), { residentBytes: 192 * MIB, bitmapBytes: 96 * MIB, maxDecodesInFlight: 2 });
  assert.equal(BYTES_PER_PIXEL, 4);
});

test('preloads are accepted up to the limit, and stop at the first that does not fit', () => {
  const plan = planResidency([want('a', 40, true), want('b', 60), want('c', 1), want('d', 0)], 100);
  assert.deepEqual([...plan], ['a', 'b']);
  assert.deepEqual([...planResidency([want('a', 40, true), want('b', 61), want('c', 1)], 100)], ['a']);
});

test('what is on screen is accepted whatever it costs', () => {
  assert.deepEqual([...planResidency([want('a', 80, true), want('b', 80, true), want('c', 1)], 100)], ['a', 'b']);
});

test('releases nothing when there is room', () => {
  assert.deepEqual(planEviction([want('old', 50)], new Set(), 50, 100), []);
  assert.deepEqual(planEviction([], new Set(), 100, 100), []);
});

test('releases the least recent first, and only as many as needed', () => {
  const held = [want('a', 30), want('b', 30), want('c', 30)];
  assert.deepEqual(planEviction(held, new Set(), 20, 100), ['a']);
  assert.deepEqual(planEviction(held, new Set(), 60, 100), ['a', 'b']);
  assert.deepEqual(planEviction(held, new Set(), 100, 100), ['a', 'b', 'c']);
});

test('never releases an accepted image, and says so when that leaves no room', () => {
  const held = [want('a', 30), want('b', 30), want('c', 30)];
  assert.deepEqual(planEviction(held, new Set(['a']), 40, 100), ['b']);
  assert.equal(planEviction(held, new Set(['a']), 90, 100), null);
  assert.equal(planEviction([], new Set(), 101, 100), null);
});
