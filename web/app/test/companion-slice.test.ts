import test from 'node:test';
import assert from 'node:assert/strict';
import {
  sliceEpubContext,
  sliceWebtoonViewport,
  slicePdfContext,
  sliceVisualRegion,
  sliceComicRegion,
} from '../src/companion/slice.ts';

test('the range end, not a repeated quote, a suffix or the end of the chapter, fixes the cut', () => {
  const input = {
    visibleText: 'one two twoCANARY two',
    here: 11,
    selectedText: 'two',
    anchorSuffix: 'CANARY',
  };
  assert.deepEqual(sliceEpubContext(input), { text: 'two', before: ['one two'] });
  assert.deepEqual(sliceEpubContext({ ...input, selectedText: 'twoCANARY two' }), {
    text: 'two',
    before: ['one two'],
  });
  assert.deepEqual(sliceEpubContext({ ...input, anchorSuffix: 'two' }), { text: 'two', before: ['one two'] });
  assert.throws(() => sliceEpubContext({ ...input, anchorSuffix: '', selectedText: 'twoAfter' }));
  assert.throws(() => sliceEpubContext({ ...input, anchorSuffix: '', selectedText: 'oops' }));
  for (const here of [NaN, 0, 10, 11.1, 13, -10, 99])
    assert.throws(() => sliceEpubContext({ ...input, here }), {
      message: 'Selection is outside the reading limit.',
    });
  assert.throws(() => sliceEpubContext({ ...input, selectedText: '' }));
  const tail = (text: string) =>
    sliceEpubContext({ visibleText: text + 'a', here: text.length + 1, selectedText: 'a' }).before;
  assert.deepEqual(tail(' '), []);
  assert.deepEqual(tail('x'.repeat(2047) + '   '), ['x'.repeat(2047)]);
  assert.deepEqual(tail('x'.repeat(2050) + '�'), ['x'.repeat(2045) + '�']);
  assert.deepEqual(tail('  words    '), ['  words']);
  assert.deepEqual(tail('a ' + 'b'.repeat(2046)), ['a ' + 'b'.repeat(2046)]);
  assert.deepEqual(tail('xx  ' + 'b'.repeat(2045)), ['b'.repeat(2045)]);
  assert.deepEqual(tail('🦊'.repeat(800)), ['🦊'.repeat(512)]);
  assert.deepEqual(tail('漢'.repeat(800)), ['漢'.repeat(682)]);
  assert.deepEqual(tail('漢'.repeat(800) + '�'), ['漢'.repeat(681) + '�']);
  assert.deepEqual(tail('z'.repeat(100) + '\t' + 'x'.repeat(2047)), ['x'.repeat(2047)]);
});

const page = { page: 1, currentPage: 1, width: 100, height: 80 };
const right = { x: 0.5, y: 0, w: 0.5, h: 1 },
  left = { x: 0, y: 0, w: 0.5, h: 1 };
test('the current page is inclusive and dimensions, order and bounds fail closed', () => {
  const expected = {
    width: 100,
    height: 80,
    output: { width: 100, height: 80 },
    rect: { x: 0, y: 0, w: 1, h: 1 },
    pieces: [{ page: 1, width: 100, height: 80, source: { x: 0, y: 0, w: 100, h: 80 }, top: 0, masks: [] }],
  };
  assert.deepEqual(sliceVisualRegion(page), expected);
  assert.deepEqual(sliceComicRegion(page), expected);
  assert.deepEqual(sliceVisualRegion({ ...page, currentPage: 2 }), expected);
  assert.throws(() => sliceVisualRegion({ ...page, page: 2 }), { message: 'Unread page.' });
  for (const key of ['page', 'currentPage', 'width', 'height'])
    for (const value of [0, 1.2, -1, Infinity, NaN, 2 ** 53])
      assert.throws(() => sliceVisualRegion({ ...page, [key]: value }), { message: 'Invalid page or size.' });
  for (const rect of [
    { ...right, w: 0, x: 0.123 },
    { ...right, h: 0, y: 0.123 },
    { ...right, x: 1 },
    { ...right, y: 1 },
    { ...right, x: 2 },
    { ...right, y: 2 },
    { ...right, h: Infinity },
    { ...right, w: Infinity },
    { ...right, y: NaN },
    { ...left, w: -0.001, x: 0.333 },
    { ...left, h: -0.001, y: 0.333 },
  ])
    assert.throws(() => sliceVisualRegion({ ...page, rect }), { message: 'Invalid selection.' });
  assert.deepEqual(sliceVisualRegion({ ...page, rect: { x: -0.1, y: -0.4, w: 2, h: 3 } }), expected);
  const frame = sliceVisualRegion({ ...page, rect: { x: 0.122, y: 0.132, w: 0.156, h: 0.512 } });
  assert.deepEqual(frame.rect, { x: 0.12, y: 0.125, w: 0.16, h: 0.525 });
  assert.deepEqual(frame.pieces[0].source, { x: 12, y: 10, w: 16, h: 42 });
  assert.deepEqual(frame.output, { width: 16, height: 42 });
  assert.deepEqual(sliceVisualRegion({ ...page, width: 4096, height: 2 }).output, { width: 1024, height: 1 });
  assert.deepEqual(sliceVisualRegion({ ...page, width: 1, height: 4096 }).output, { width: 1, height: 1024 });
  assert.deepEqual(sliceVisualRegion({ ...page, width: 2048, height: 1025 }).output, {
    width: 1024,
    height: 513,
  });
});
test('ordered panel masks and two-page spread use original source coordinates', () => {
  const orderedPanels = [right, left, { x: 0.121, y: 0.1, w: 0.04, h: 0.03 }];
  const guided = { activePanelIndex: 0, orderedPanels };
  const crop = sliceVisualRegion({ ...page, rect: right, guided });
  assert.deepEqual(crop.pieces[0].masks, [
    { x: 0, y: 0, w: 50, h: 80 },
    { x: 12, y: 8, w: 5, h: 3 },
  ]);
  const spread = sliceComicRegion({
    ...page,
    guided: { ...guided, activePanelIndex: 1 },
    rightPageWidth: 95,
  });
  assert.deepEqual(spread.pieces, [
    {
      page: 1,
      width: 195,
      height: 80,
      source: { x: 0, y: 0, w: 100, h: 80 },
      top: 0,
      masks: [{ x: 12, y: 8, w: 5, h: 3 }],
    },
  ]);
  assert.deepEqual(
    sliceComicRegion({ ...page, guided: { ...guided, activePanelIndex: 2 } }).pieces[0].masks,
    [],
  );
  assert.throws(() => sliceComicRegion({ ...page, rightPageWidth: 0 }));
  for (const activePanelIndex of [-1, 3, 1.2])
    assert.throws(() => sliceVisualRegion({ ...page, guided: { ...guided, activePanelIndex } }), {
      message: 'Unknown panel.',
    });
  const decimal = Object.assign([...orderedPanels], { '1.2': right });
  assert.throws(() =>
    sliceVisualRegion({ ...page, guided: { activePanelIndex: 1.2, orderedPanels: decimal } }),
  );
});
test('PDF reads earlier lines in this column and adds a raster for sparse, region or mathematical selections', () => {
  const input = {
    ...page,
    lines: [
      { page: 1, column: 2, order: 1, text: 'a' },
      { page: 1, column: 2, order: 3, text: 'c' },
      { page: 1, column: 2, order: 2, text: 'b' },
      { page: 1, column: 2, order: 4, text: 'same' },
      { page: 1, column: 2, order: 5, text: 'future' },
      { page: 2, column: 2, order: 1, text: 'unread' },
      { page: 1, column: 1, order: 1, text: 'other' },
    ],
    column: 2,
    order: 4,
    selectedText: 'abcdefghijkl',
    selectionBox: left,
  };
  assert.deepEqual(slicePdfContext(input), {
    page: 1,
    text: input.selectedText,
    before: ['a\nb\nc'],
    crop: undefined,
  });
  for (const text of [
    '  abcdefghijk   ',
    '',
    'abcde∫fghijkl',
    'abcd+efghijkl',
    'abcdefghijk²',
    'abcdefghijk^',
  ])
    assert.deepEqual(
      slicePdfContext({ ...input, selectedText: text }).crop,
      sliceVisualRegion({ ...page, rect: left }),
    );
  assert.deepEqual(
    slicePdfContext({ ...input, region: right }).crop,
    sliceVisualRegion({ ...page, rect: right }),
  );
  assert.throws(() => slicePdfContext({ ...input, page: 2 }));
  const scan = { ...input, selectionBox: undefined, selectedText: '' };
  assert.throws(() => slicePdfContext(scan), { message: 'Select the area to include.' });
  assert.deepEqual(
    slicePdfContext({ ...scan, region: left }).crop,
    sliceVisualRegion({ ...page, rect: left }),
  );
  assert.equal(slicePdfContext({ ...input, selectionBox: undefined }).crop, undefined);
});
test('strip composite never rounds out past the fold or includes empty intersections', () => {
  const segments = [1, 2, 3, 4].map((page) => ({ page, width: 75, height: 100 }));
  const view = (scrollTop: number, viewportHeight: number) =>
    sliceWebtoonViewport({ segments, scrollTop, viewportHeight });
  assert.deepEqual(view(100.1, 127.8), {
    width: 75,
    height: 126,
    output: { width: 75, height: 126 },
    pieces: [
      { ...segments[1], source: { x: 0, y: 1, w: 75, h: 99 }, top: 0, masks: [] },
      { ...segments[2], source: { x: 0, y: 0, w: 75, h: 27 }, top: 99, masks: [] },
    ],
  });
  assert.deepEqual(
    view(100, 200).pieces.map((p) => p.page),
    [2, 3],
  );
  assert.equal(view(-10, 40).height, 30);
  assert.equal(view(350, 125).height, 50);
  for (const args of [
    [20, 0],
    [400, 1],
    [0, -10],
    [NaN, 50],
  ])
    assert.throws(() => view(args[0], args[1]), RangeError);
  assert.throws(() => sliceWebtoonViewport({ segments: [], scrollTop: 0, viewportHeight: 100 }), RangeError);
  for (const key of ['page', 'width', 'height'])
    assert.throws(
      () =>
        sliceWebtoonViewport({ segments: [{ ...segments[0], [key]: 0 }], scrollTop: 0, viewportHeight: 50 }),
      RangeError,
    );
  for (const key of ['width', 'height']) {
    const invalid = [segments[0], { ...segments[1], [key]: 0 }];
    assert.throws(
      () => sliceWebtoonViewport({ segments: invalid, scrollTop: 0, viewportHeight: 30 }),
      RangeError,
    );
  }
  segments[1].width = 80;
  assert.throws(() => view(50, 100), { message: 'Different strip widths.' });
});
