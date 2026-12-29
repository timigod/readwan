import assert from 'node:assert/strict';
import test from 'node:test';
import { WHOLE_PAGE, buildViews, confidentPanels, placeView, type ViewPage } from '../src/rules/views.ts';

const page = (over: Partial<ViewPage> = {}): ViewPage => ({
  w: 100,
  h: 200,
  chapter: 0,
  split: null,
  crop: WHOLE_PAGE,
  ...over,
});
const pages = (n: number, over: Record<number, Partial<ViewPage>> = {}) =>
  Array.from({ length: n }, (_, i) => page(over[i]));

test('single layout shows one page at a time', () => {
  assert.deepEqual(buildViews(pages(3), 'single'), [[0], [1], [2]]);
});

test('spreads pair pages after a chapter opener that stands alone', () => {
  assert.deepEqual(buildViews(pages(6), 'spread'), [[0], [1, 2], [3, 4], [5]]);
});

test('spreads never join two chapters', () => {
  const list = pages(6, { 2: { chapter: 1 }, 3: { chapter: 1 }, 4: { chapter: 1 }, 5: { chapter: 1 } });
  assert.deepEqual(buildViews(list, 'spread'), [[0], [1], [2], [3, 4], [5]]);
});

test('a split drawing is always shown whole, even if that leaves a page alone', () => {
  const at2 = pages(6, { 2: { split: 'first' }, 3: { split: 'second' } });
  assert.deepEqual(buildViews(at2, 'spread'), [[0], [1], [2, 3], [4, 5]]);
  const opener = pages(3, { 0: { split: 'first' }, 1: { split: 'second' } });
  assert.deepEqual(buildViews(opener, 'spread'), [[0, 1], [2]]);
  const last = pages(2, { 1: { split: 'first' } });
  assert.deepEqual(buildViews(last, 'spread'), [[0], [1]]);
});

test('a page is fitted by height or by width, whichever is tighter, and centred', () => {
  const list = [page()];
  const by = (w: number, h: number) => placeView([0], list, false, 'ltr', w, h)[0]?.rect;
  assert.deepEqual(by(400, 200), { x: -50, y: -100, w: 100, h: 200 });
  assert.deepEqual(by(50, 900), { x: -25, y: -50, w: 50, h: 100 });
});

test('a spread puts the first page on the right when reading right to left, with no gap', () => {
  const list = [page(), page({ w: 200 })];
  const rtl = placeView([0, 1], list, false, 'rtl', 300, 200);
  assert.deepEqual(rtl.map((p) => p.page), [1, 0]);
  assert.deepEqual(rtl.map((p) => p.rect), [
    { x: -150, y: -100, w: 200, h: 200 },
    { x: 50, y: -100, w: 100, h: 200 },
  ]);
  assert.deepEqual(placeView([0, 1], list, false, 'ltr', 300, 200).map((p) => p.page), [0, 1]);
  assert.deepEqual(placeView([0, 1], list, false, 'vertical-rl', 300, 200).map((p) => p.page), [1, 0]);
});

test('cropping fits what is left of the page and leaves the image alone', () => {
  const crop = { x: 0.1, y: 0.25, w: 0.8, h: 0.5 };
  const list = [page({ crop })];
  const [cropped] = placeView([0], list, true, 'ltr', 160, 200);
  assert.deepEqual(cropped, { page: 0, source: crop, rect: { x: -80, y: -100, w: 160, h: 200 } });
  assert.deepEqual(placeView([0], list, false, 'ltr', 160, 200)[0]?.source, { x: 0, y: 0, w: 1, h: 1 });
});

test('Guided View needs panels and confidence in both the boxes and their order', () => {
  const boxes = [WHOLE_PAGE];
  assert.equal(confidentPanels(null), null);
  assert.equal(confidentPanels({ boxes: [], confidence: 1, orderConfidence: 1 }), null);
  assert.equal(confidentPanels({ boxes, confidence: 0.79, orderConfidence: 1 }), null);
  assert.equal(confidentPanels({ boxes, confidence: 1, orderConfidence: 0.79 }), null);
  assert.equal(confidentPanels({ boxes, confidence: 0.8, orderConfidence: 0.8 }), boxes);
});

test('shift pairs the intro and cover without splitting drawings or crossing chapters', () => {
  assert.deepEqual(buildViews(pages(5), 'spread', true), [[0, 1], [2, 3], [4]]);
  assert.deepEqual(buildViews(pages(2), 'single', true), [[0], [1]]);
  const list = pages(5, { 1: { split: 'first' }, 2: { split: 'second' }, 4: { chapter: 1 } });
  assert.deepEqual(buildViews(list, 'spread', true), [[0], [1, 2], [3], [4]]);
});

test('wide spreads always stand alone', () => {
  for (const i of [1,2]) {
    assert.deepEqual(buildViews(pages(3, {[i]: {w:300,h:200}}), 'spread'), [[0],[1],[2]]);
    assert.deepEqual(buildViews(pages(3, {[i]: {w:200,h:200}}), 'spread'), [[0],[1,2]]);
  }
  const list = pages(3, { 1: { w: 300, h: 200, wide: true } });
  assert.deepEqual(buildViews(list, 'spread'), [[0], [1], [2]]);
  assert.deepEqual(buildViews(list, 'spread', true), [[0], [1], [2]]);
  assert.deepEqual(buildViews(pages(4, { 2: {wide:true} }), 'spread'), [[0], [1], [2], [3]]);
});
