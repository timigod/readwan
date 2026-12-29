import test from 'node:test';
import assert from 'node:assert/strict';
import { ScreenPages } from '../../../packages/foliate-fork/progress.js';

const shape = 'phone';
/** Turns through chapters of these many screens, and says the number under each. */
function walk(sizes: number[], real: number[], back = false, pages = new ScreenPages(sizes)) {
  const seen: number[] = [];
  const chapters = [...real.keys()];
  for (const index of back ? chapters.reverse() : chapters) {
    const screens = [...Array(real[index]).keys()];
    for (const page of back ? screens.reverse() : screens)
      seen.push(pages.see({ index, page, pages: real[index], shape, room: 1000 }).current + 1);
  }
  return { seen, pages };
}
test('every screen has a number of its own, one after the other', () => {
  const real = [1, 5, 9, 2, 14];
  const { seen, pages } = walk([400, 9000, 8000, 3000, 20000], real);
  assert.equal(seen[0], 1);
  // Only a new chapter can hold more or less than was thought, and then the count still goes on.
  for (const [i, number] of seen.entries()) if (i) assert.equal(number, seen[i - 1] + 1);
  assert.equal(pages.total, 31);
});
test('turned back, the numbers count down', () => {
  const { seen } = walk([9000, 9000, 9000, 9000], [12, 7, 9, 9], true);
  for (const [i, number] of seen.slice(0, 18).entries()) if (i) assert.equal(number, seen[i - 1] - 1);
  assert(seen.every((number, i) => !i || number <= seen[i - 1]));
  assert(seen.every((number) => number >= 1));
});
test('a chapter further on starts where the ones before it end', () => {
  const pages = new ScreenPages([1000, 4000, 5000]);
  const at = pages.see({ index: 2, page: 0, pages: 5, shape, room: 1000 });
  assert.deepEqual(at, { current: 5, total: 10 });
  assert.deepEqual(pages.find(1), { index: 0, fraction: 0 });
  assert.deepEqual(pages.find(2), { index: 1, fraction: 0 });
  assert.deepEqual(pages.find(5), { index: 1, fraction: 1 });
  assert.deepEqual(pages.find(8), { index: 2, fraction: 0.5 });
  assert.deepEqual(pages.find(99), { index: 2, fraction: 1 });
});
test('another size of letters or screen is counted anew', () => {
  const pages = new ScreenPages([4000, 4000]);
  pages.see({ index: 0, page: 0, pages: 4, shape, room: 1000 });
  assert.equal(pages.total, 8);
  pages.see({ index: 0, page: 0, pages: 8, shape: 'larger', room: 500 });
  assert.equal(pages.total, 16);
});
test('a part with nothing in it has no page', () => {
  const pages = new ScreenPages([0, 1000, 0, 1000]);
  pages.see({ index: 1, page: 0, pages: 1, shape, room: 1000 });
  assert.equal(pages.count(0), 0);
  assert.equal(pages.total, 2);
  assert.deepEqual(pages.find(2), { index: 3, fraction: 0 });
});
test('saved screen counts restore the same page number when reopening at the same shape', () => {
  const first = new ScreenPages([1200, 1200, 1200, 9000, 9000]);
  first.see({ index: 0, page: 0, pages: 1, shape, room: 1000 });
  first.see({ index: 1, page: 0, pages: 2, shape, room: 1000 });
  first.see({ index: 2, page: 0, pages: 2, shape, room: 1000 });
  const beforeClose = first.see({ index: 3, page: 2, pages: 6, shape, room: 1000 });
  const snap = first.snapshot();
  const reopened = new ScreenPages([1200, 1200, 1200, 9000, 9000]);
  assert.ok(reopened.restore(snap));
  assert.deepEqual(reopened.see({ index: 3, page: 2, pages: 6, shape, room: 1000 }), beforeClose);
  assert.equal(reopened.restore({ shape: 'other', real: [], held: [] }), null);
});
test('late font layout refreshes earlier held estimates and reopen restore overwrites fresh guesses', () => {
  const sizes = [1500, 3000, 4500, 6000, 9000];
  const session = new ScreenPages(sizes);
  // Fallback font measures chapter 3 as 12 screens, then loaded font settles at 8 screens.
  session.see({ index: 3, page: 0, pages: 12, shape: 'newsreader', room: 1000 });
  const settled = session.see({ index: 3, page: 0, pages: 8, shape: 'newsreader', room: 1000 });
  const fresh = new ScreenPages(sizes);
  assert.deepEqual(fresh.see({ index: 3, page: 0, pages: 8, shape: 'newsreader', room: 1000 }), settled);

  // Reopening at chapter 3 after visiting chapters 0..2 must recover the exact saved counts even
  // after the initial open populated guessed #held counts for 0..2.
  const walked = new ScreenPages(sizes);
  walked.see({ index: 0, page: 0, pages: 2, shape, room: 1000 });
  walked.see({ index: 1, page: 0, pages: 5, shape, room: 1000 });
  walked.see({ index: 2, page: 0, pages: 3, shape, room: 1000 });
  const before = walked.see({ index: 3, page: 1, pages: 8, shape, room: 1000 });
  const reopened = new ScreenPages(sizes);
  reopened.see({ index: 3, page: 1, pages: 8, shape, room: 1000 });
  assert.deepEqual(reopened.restore(walked.snapshot()), before);
});
