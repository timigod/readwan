import assert from 'node:assert/strict';
import { test } from 'node:test';
import { getViewport, parseViewBox, parseViewport } from '../../../../packages/foliate-fork/viewport.js';

const page = ({ root = 'html', viewBox, viewport, image }: { root?: string; viewBox?: string; viewport?: string; image?: object } = {}) => ({
  documentElement: { localName: root, getAttribute: (name: string) => (name === 'viewBox' ? (viewBox ?? null) : null) },
  querySelector: (selector: string) =>
    selector === 'meta[name="viewport"]'
      ? viewport === undefined ? null : { getAttribute: (name: string) => (name === 'content' ? viewport : null) }
      : selector === 'img' ? (image ?? null) : null,
});

test('a viewport string gives a width and a height', () => {
  const expected = { width: 1200, height: 1600 };
  for (const text of ['width=1200,height=1600', 'width=1200, height=1600', 'HEIGHT = 1600 ; Width = 1200', 'width=1200px  height=1600px', 'width  =  1200,height=  1600']) {
    assert.deepEqual(parseViewport(text), expected, text);
  }
});

test('a viewport without two usable sizes is no viewport', () => {
  for (const text of ['', 'width=1200', 'height=1600', 'width=device-width,height=1600', 'width=1200,height=auto', 'width=0,height=1600',
    'width=1200,height=0', 'width=-5,height=10', 'width=10,height=-5', 'width=Infinity,height=10', 'width=10,height=Infinity', undefined, null, { width: 1 }]) {
    assert.equal(parseViewport(text as string), null, String(text));
  }
});

test('a viewBox may use spaces or commas', () => {
  for (const text of ['0 0 600 800', '0,0,600,800', ' 0, 0,  600   800 ']) assert.deepEqual(parseViewBox(text), { width: 600, height: 800 }, text);
  for (const text of ['', '0 0 600', '0 0 a b', null]) assert.equal(parseViewBox(text as string), null);
});

test("a page's own size comes before the book's, and the book's before a picture's", () => {
  const image = { naturalWidth: 30, naturalHeight: 40 };
  assert.deepEqual(getViewport(page({ viewport: 'width=10,height=20', image }), 'width=1,height=2'), { width: 10, height: 20 });
  assert.deepEqual(getViewport(page({ root: 'svg', viewBox: '0 0 5 6', viewport: 'width=10,height=20' }), 'width=1,height=2'), { width: 5, height: 6 });
  assert.deepEqual(getViewport(page({ viewport: 'width=device-width', image }), 'width=1,height=2'), { width: 1, height: 2 });
  assert.deepEqual(getViewport(page({ image }), { width: '7', height: 8 }), { width: 7, height: 8 });
  assert.deepEqual(getViewport(page({ image }), undefined), { width: 30, height: 40 });
  assert.deepEqual(getViewport(page({ image }), 'nonsense'), { width: 30, height: 40 });
  assert.deepEqual(getViewport(page({ image }), { width: Infinity, height: 8 }), { width: 30, height: 40 });
  assert.deepEqual(getViewport(page({ image }), { width: 7, height: Infinity }), { width: 30, height: 40 });
});

test('a page that says nothing gets a tall default', () => {
  assert.deepEqual(getViewport(page(), undefined), { width: 1000, height: 2000 });
  assert.deepEqual(getViewport(page({ image: { naturalWidth: 0, naturalHeight: 0 } }), null), { width: 1000, height: 2000 });
});

import { touchPoint, swipeStep } from '../../../../packages/foliate-fork/viewport.js';

test('a masked screen and a moving frame still measure the physical drag', () => {
  const touch = { screenX: 0, screenY: 0, clientX: 710, clientY: 390 };
  let left = -400;
  const frame = { getBoundingClientRect: () => ({ left, top: 25 }) };
  assert.deepEqual(touchPoint(touch, frame), { x: 310, y: 415 });
  left -= 110;
  assert.deepEqual(touchPoint(touch, frame), { x: 200, y: 415 });
  assert.deepEqual(touchPoint(touch, null), { x: 710, y: 390 });
});

test('commit only past one quarter or with a flick in the same direction', () => {
  for (const sign of [-1, 1]) {
    assert.equal(swipeStep(sign * 100, 0, 400), 0);
    assert.equal(swipeStep(sign * 101, 0, 400), sign);
    assert.equal(swipeStep(sign * 10, sign * 600, 400), 0);
    assert.equal(swipeStep(sign * 11, sign * 600, 400), sign);
    assert.equal(swipeStep(sign * 50, -sign * 2000, 400), 0);
  }
});
