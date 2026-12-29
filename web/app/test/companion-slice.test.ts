import test from 'node:test';
import assert from 'node:assert/strict';
import {
  readPaper,
  type PdfPiece,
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
  assert.deepEqual(sliceEpubContext(input), { text: 'two', before: ['one two'], after: ['CANARY two'] });
  assert.deepEqual(sliceEpubContext({ ...input, selectedText: 'twoCANARY two' }), {
    text: 'two',
    before: ['one two'],
    after: ['CANARY two'],
  });
  assert.deepEqual(sliceEpubContext({ ...input, anchorSuffix: 'two' }), {
    text: 'two',
    before: ['one two'],
    after: ['CANARY two'],
  });
  assert.throws(() => sliceEpubContext({ ...input, anchorSuffix: '', selectedText: 'twoAfter' }));
  assert.throws(() => sliceEpubContext({ ...input, anchorSuffix: '', selectedText: 'oops' }));
  for (const here of [NaN, 0, 10, 11.1, 13, -10, 99])
    assert.throws(() => sliceEpubContext({ ...input, here }), {
      message: 'Selection is outside the reading limit.',
    });
  assert.throws(() => sliceEpubContext({ ...input, selectedText: '' }));
  const tail = (text: string) =>
    sliceEpubContext({ visibleText: text + 'a', here: text.length + 1, selectedText: 'a' }).before;
  const after = (rest: string) =>
    sliceEpubContext({ visibleText: 'a' + rest, selectedText: 'a', here: 1 }).after;
  assert.deepEqual(after('  next  '), ['next  ']);
  assert.deepEqual(after(' '), []);
  assert.deepEqual(after('界'.repeat(700)), ['界'.repeat(682)]);
  assert.deepEqual(after('b'.repeat(2049)), ['b'.repeat(2048)]);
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
  assert.deepEqual(sliceVisualRegion({ ...page, width: 2500, height: 2500 }).output, {
    width: 1265,
    height: 1265,
  });
  const frame = sliceVisualRegion({ ...page, rect: { x: 0.122, y: 0.132, w: 0.156, h: 0.512 } });
  assert.deepEqual(frame.rect, { x: 0.12, y: 0.125, w: 0.16, h: 0.525 });
  assert.deepEqual(frame.pieces[0].source, { x: 12, y: 10, w: 16, h: 42 });
  assert.deepEqual(frame.output, { width: 16, height: 42 });
  assert.deepEqual(sliceVisualRegion({ ...page, width: 4096, height: 2 }).output, { width: 1568, height: 1 });
  assert.deepEqual(sliceVisualRegion({ ...page, width: 1, height: 4096 }).output, { width: 1, height: 1568 });
  assert.deepEqual(sliceVisualRegion({ ...page, width: 2048, height: 1025 }).output, {
    width: 1568,
    height: 785,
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

const piece = (text: string, x: number, y: number, w = 0.3, h = 0.02): PdfPiece => ({ text, x, y, w, h });
test('letters on one line are read as one, from left to right', () => {
  const read = (...pieces: PdfPiece[]) => readPaper(1, pieces).text;
  assert.equal(read(), '');
  assert.equal(read(piece('two', 0.42, 0.1), piece('one ', 0.1, 0.1)), 'one two');
  // Set a little higher or lower, such as a figure over a line, it still belongs to it.
  assert.equal(read(piece('x', 0.1, 0.1), piece('2', 0.41, 0.1002, 0.01, 0.01)), 'x 2');
  assert.equal(read(piece('x', 0.1, 0.1), piece('y', 0.41, 0.1101)), 'x\ny');
  assert.equal(read(piece('x', 0.1, 0.1), piece('y', 0.41, 0.1099)), 'x y');
  // Too far along to be the same line of words, but near enough to come next.
  assert.equal(read(piece('x', 0.1, 0.1), piece('y', 0.429, 0.1)), 'x y');
  assert.equal(read(piece('xxxxxxxxxxxxx', 0.1, 0.1), piece('y', 0.433, 0.1)), 'xxxxxxxxxxxxx\ny');
  // What stood between two runs joins them, and the order they were found in does not matter.
  assert.equal(
    read(piece('one', 0.1, 0.102, 0.2), piece('three', 0.52, 0.101, 0.2), piece('two', 0.31, 0.103, 0.2)),
    'one two three',
  );
  assert.equal(read(piece('b', 0.1, 0.2), piece('a', 0.1, 0.1), piece('c', 0.1, 0.3)), 'a\nb\nc');
});
const one = [piece('left one', 0.1, 0.2), piece('left two', 0.1, 0.25), piece('left three', 0.1, 0.3)],
  two = [piece('right one', 0.6, 0.2), piece('right two', 0.6, 0.25), piece('right three', 0.6, 0.3)];
test('a page in two columns is read down the first, then down the second', () => {
  const read = (...pieces: PdfPiece[]) => readPaper(1, pieces).text.split('\n');
  const names = (pieces: PdfPiece[]) => pieces.map(({ text }) => text);
  assert.deepEqual(read(...two, ...one), names([...one, ...two]));
  // A title over both comes first, and a line under both comes last.
  assert.deepEqual(read(piece('Title', 0.1, 0.1, 0.8), ...one, ...two, piece('Foot', 0.1, 0.4, 0.8)), [
    'Title',
    ...names([...one, ...two]),
    'Foot',
  ]);
  // Three columns are read one after the other, and what stands over them still comes first.
  const thirds = [0.05, 0.37, 0.69].map((x, i) =>
    [0.2, 0.25].map((y, j) => piece(`column ${i} ${j}`, x, y, 0.26)),
  );
  assert.deepEqual(read(piece('Title', 0.05, 0.1, 0.9), ...thirds.flat().reverse()), [
    'Title',
    ...names(thirds.flat()),
  ]);
  const uneven = [
    piece('first', 0.05, 0.2, 0.2, 0.01),
    piece('second', 0.28, 0.2, 0.2, 0.01),
    piece('third one', 0.52, 0.2, 0.43, 0.01),
  ];
  assert.deepEqual(read(...uneven, piece('T', 0.05, 0.1, 0.9)), ['T', 'first', 'second', 'third one']);
  // Lines that all run across are one column, whatever stands beside them now and then.
  const across = [0.05, 0.1, 0.15].map((y) => piece('all the way across the page', 0.1, y, 0.8));
  assert.deepEqual(read(...across, ...one.slice(0, 1), ...two.slice(0, 1)), [
    ...names(across),
    'left one',
    'right one',
  ]);
});

test('a line is as wide and as high as all that stands on it', () => {
  const read = (...pieces: PdfPiece[]) => readPaper(1, pieces).text;
  // At exactly half a letter's height, or one and a half letters along, it is another line.
  const letter = (text: string, x: number, y: number, h = 0.0625) => piece(text, x, y, 0.125, h);
  assert.equal(read(letter('a', 0.125, 0.125), letter('b', 0.25, 0.15625)), 'a\nb');
  assert.equal(read(letter('a', 0.125, 0.125), letter('b', 0.25, 0.15)), 'a b');
  assert.equal(read(letter('aaaaaaa', 0.125, 0.125), letter('b', 0.34375, 0.125)), 'aaaaaaa\nb');
  assert.equal(read(letter('aaaaaaa', 0.125, 0.125), letter('b', 0.34, 0.125)), 'aaaaaaa b');
  // The smaller of the two decides, whichever came first.
  assert.equal(read(letter('a', 0.125, 0.125, 0.25), letter('b', 0.25, 0.175)), 'a\nb');
  assert.equal(read(letter('b', 0.25, 0.175), letter('a', 0.125, 0.125, 0.25)), 'a\nb');
  // Printed over each other, they keep the order they are given in.
  assert.equal(read(piece('a ', 0.1, 0.1), piece(' b', 0.1, 0.1)), 'a b');
  // It reaches as far as the longest run, and no further.
  assert.equal(
    read(piece('a', 0.1, 0.1, 0.5), piece('b', 0.2, 0.1, 0.1), piece('c', 0.62, 0.1, 0.1)),
    'a b c',
  );
  assert.equal(
    read(piece('a', 0.1, 0.1, 0.2), piece('b', 0.32, 0.1, 0.2), piece('c', 0.54, 0.1, 0.2)),
    'a b c',
  );
  assert.equal(
    read(piece('aaaaaa', 0.3, 0.1, 0.1), piece('b', 0.42, 0.1, 0.1), piece('c', 0.8, 0.1, 0.1)),
    'aaaaaa b\nc',
  );
  // One run a little lower than the other makes the line higher, on whichever side it is.
  for (const [one, other] of [
    [0.1, 0.105],
    [0.105, 0.1],
  ]) {
    const line = [piece('a', 0.1, one, 0.2), piece('b', 0.32, other, 0.2)];
    assert.equal(read(...line, piece('c', 0.54, 0.1124, 0.2)), 'a b c');
    assert.equal(read(...line, piece('c', 0.54, 0.0926, 0.2)), 'a b c');
    assert.equal(read(...line, piece('c', 0.54, 0.1126, 0.2)), 'a b\nc');
    assert.equal(read(...line, piece('c', 0.54, 0.0924, 0.2)), 'a b\nc');
  }
});
test('columns are told apart by the strip between them, and by what each holds', () => {
  const read = (...pieces: PdfPiece[]) => readPaper(1, pieces).text.split('\n');
  // Only the very middle is free.
  const narrow = [
    piece('left one', 0.1, 0.2, 0.395),
    piece('left two', 0.1, 0.3, 0.395),
    piece('right one', 0.505, 0.25, 0.395),
    piece('right two', 0.505, 0.35, 0.395),
  ];
  assert.deepEqual(read(...narrow), ['left one', 'left two', 'right one', 'right two']);
  // They may even touch.
  const touching = [
    piece('left one', 0, 0.2, 0.5),
    piece('left two', 0, 0.3, 0.5),
    piece('right one', 0.5, 0.25, 0.5),
    piece('right two', 0.5, 0.35, 0.5),
  ];
  assert.deepEqual(read(...touching), ['left one', 'left two', 'right one', 'right two']);
  // A page number at the side is not a column.
  assert.deepEqual(read(piece('7', 0.85, 0.1, 0.05), piece('A long line of text', 0.1, 0.1, 0.4)), [
    'A long line of text',
    '7',
  ]);
  assert.deepEqual(read(piece('7', 0.85, 0.05, 0.05), piece('A long line of text', 0.1, 0.2, 0.4)), [
    '7',
    'A long line of text',
  ]);
  // A sixth of the letters may run across, and no more.
  const sides = [piece('fives', 0.1, 0.2), piece('sixes', 0.6, 0.25)];
  assert.deepEqual(read(...sides, piece('xx', 0.1, 0.3, 0.8), piece('five', 0.1, 0.4)).at(-1), 'xx');
  assert.deepEqual(read(piece('sixes', 0.6, 0.2), piece('fives', 0.1, 0.25), piece('xx', 0.1, 0.1, 0.8)), [
    'xx',
    'fives',
    'sixes',
  ]);
  assert.deepEqual(read(piece('sixes', 0.6, 0.2), piece('fives', 0.1, 0.25), piece('xxx', 0.1, 0.1, 0.8)), [
    'xxx',
    'sixes',
    'fives',
  ]);
  // What runs across beside the second column or under its top is read last, and once.
  const tall = [piece('left hand', 0.1, 0.2), piece('right one', 0.6, 0.2), piece('right two', 0.6, 0.5)];
  assert.deepEqual(read(...tall, piece('mid', 0.1, 0.4, 0.8)), [
    'left hand',
    'right one',
    'right two',
    'mid',
  ]);
  assert.deepEqual(read(...tall, piece('mid', 0.1, 0.2, 0.8, 0.1)), [
    'left hand',
    'right one',
    'right two',
    'mid',
  ]);
});
test('what comes before a point on a page ends there', () => {
  const page = readPaper(4, [piece('Title', 0.1, 0.1, 0.8), ...two, ...one]);
  const at = (text: string, column: number, order: number) => ({ text, page: 4, column, order });
  const all = [
    at('Title', 0, 0),
    at('left one', 0, 1),
    at('left two', 0, 2),
    at('left three', 0, 3),
    at('right one', 1, 0),
    at('right two', 1, 1),
    at('right three', 1, 2),
  ];
  // At the start of a line, nothing of that line has been read.
  assert.deepEqual(page.upTo(0.1, 0.26), { lines: all, column: 0, order: 2 });
  // Past the first word of a line, that word has been.
  assert.deepEqual(page.upTo(0.38, 0.26), { lines: [...all, at('left', 0, 1.5)], column: 0, order: 2 });
  assert.deepEqual(page.upTo(0.85, 0.31), { lines: [...all, at('right', 1, 1.5)], column: 1, order: 2 });
  // A point between lines, over them or beside them belongs to the nearest.
  for (const [x, y, column, order] of [
    [0.1, 0.2, 0, 1],
    [0.1, 0.22, 0, 1],
    [0.1, 0.233, 0, 1],
    [0.1, 0.24, 0, 2],
    [0, 0.9, 0, 3],
    [0.45, 0.2, 0, 1],
    [0.55, 0.2, 1, 0],
    [0.95, 0.3, 1, 2],
    [0.5, 0, 0, 0],
  ]) {
    const { column: c, order: o } = page.upTo(x, y);
    assert.deepEqual([c, o], [column, order], `${x} ${y}`);
  }
  assert.deepEqual(readPaper(1, []).upTo(0.5, 0.5), { lines: [], column: 0, order: 0 });
});
