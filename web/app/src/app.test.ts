// The rules behind the shelf, the search and what is on its way.
import assert from 'node:assert/strict';
import test from 'node:test';
import { checkFriendCopyForBannedJargon } from '../../../packages/core/interaction-contract.ts';
import * as rules from './rules.ts';
import type { Arrival, Shelved, Unit, Work } from './rules.ts';

const work = (x: Partial<Work> = {}): Work =>
  ({
    provider: 'open_library',
    externalId: '7',
    formatFamily: 'book',
    title: 'Walden',
    creators: ['Henry David Thoreau', 'Someone Else'],
    firstYear: 1854,
    alreadyOwned: false,
    onTheWay: false,
    credits: [],
    ...x,
  }) as Work;
const credit = (name: string) => ({ name, url: 'https://example.org/' + name });
const unit = (kind: Unit['span']['kind'], start: number, x: Partial<Unit> = {}): Unit => ({
  span: { kind, start, end: start },
  alreadyOwned: false,
  onTheWay: false,
  ...x,
});
const arrival = (x: Partial<Arrival> = {}): Arrival => ({
  id: 'r1',
  workId: 'w1',
  title: 'Night Ferry',
  formatFamily: 'manga',
  span: { kind: 'volume', start: 3, end: 3 },
  stage: 'Downloading', stageCode:'downloading',
  canCancel: false,
  updatedAt: 1,
  ...x,
});
const at = (fraction: number, updatedAt = 1, completed = false, canonical = 'p:1') => ({
  resumeLocator: { canonical, fraction },
  completed,
  updatedAt,
});
const book = (editionId: string, x: Partial<Shelved> = {}): Shelved => ({
  editionId,
  title: editionId,
  format: 'manga',
  ...x,
});
const ids = (books: Shelved[]) => books.map((b) => b.editionId);

test('words of catalogues, transport and the database never reach a reader', () => {
  const said = {
    TPB: ['the tpb of it', 'atpb'],
    HC: ['HC only', 'hc only'],
    'Trade Paperback': ['a trade paperback', 'trade paperbacks'],
    tankobon: ['Tankōbon and tankobon', 'tank'],
    doujinshi: ['a Doujinshi', 'doujin'],
    GCD: ['from gcd', 'gcds'],
    ISBN: ['ISBN-13: 1', 'isbns'],
    ASIN: ['asin B00', 'basin'],
    API: ['the api', 'rapid'],
    Newznab: ['newznab', 'newznabs'],
    Torznab: ['torznab', 'torznabs'],
    NZB: ['an nzb', 'nzbs'],
    Usenet: ['usenet', 'usenets'],
    indexer: ['an indexer', 'indexers'],
    Prowlarr: ['prowlarr', 'prowlarrs'],
    provider: ['provider', 'providers'],
    externalId: ['external_id', 'externalIds'],
    workId: ['workId', 'workIds'],
    editionId: ['edition_id', 'editionIds'],
    binding: ['binding', 'bindings'],
    edition_kind: ['edition_kind', 'edition kind'],
    unit_kind: ['unit_kind', 'unit kind'],
    format_family: ['format_family', 'format family'],
    pilot_rolling: ['pilot_rolling', 'pilot rolling'],
    all_released: ['all_released', 'all released'],
    ongoing_only: ['ongoing_only', 'ongoing only'],
  };
  for (const [term, [bad, fine]] of Object.entries(said)) {
    assert.deepEqual(checkFriendCopyForBannedJargon(bad), [term], bad);
    assert.deepEqual(checkFriendCopyForBannedJargon(fine), [], fine);
  }
  for (const text of ['isbn', 'ISBN10', 'isbn-10', 'isbn13'])
    assert.deepEqual(checkFriendCopyForBannedJargon(text), ['ISBN'], text);
  assert.deepEqual(checkFriendCopyForBannedJargon('externalId workid work_id editionid'), [
    'externalId',
    'workId',
    'editionId',
  ]);
  for (const text of ['API key', 'api-key'])
    assert.deepEqual(checkFriendCopyForBannedJargon(text), ['API key']);
  // It is the name of a catalogue too, and that has to be credited.
  assert.deepEqual(checkFriendCopyForBannedJargon('Catalogue records from Hardcover'), []);
});

test('a card says who, when and how long, and knows what to leave out where there is little room', () => {
  const line = (more: Parameters<typeof work>[0] = {}) => rules.cardLine(work(more));
  const said = (more?: Parameters<typeof work>[0]) =>
    line(more)
      .map(({ text }) => text)
      .join(' · ');
  const short = (more?: Parameters<typeof work>[0]) =>
    line(more)
      .filter(({ spare }) => !spare)
      .map(({ text }) => text)
      .join(' · ');
  assert.equal(said(), 'Henry David Thoreau · 1854 · Book');
  assert.equal(short(), 'Henry David Thoreau · Book');
  const comic = { formatFamily: 'comic' as const, firstYear: 2024, creators: [], publisher: 'DC' };
  // A catalogue that knows the latest number of a comic does not know how many there are.
  assert.equal(said({ ...comic, latestUnit: 9 }), 'DC · 2024 · Comic');
  assert.equal(short(comic), '2024 · Comic');
  assert.equal(short({ ...comic, firstYear: null }), 'DC · Comic');
  assert.equal(
    said({ ...comic, creators: ['Scott Snyder'], unitCount: 19 }),
    'Scott Snyder · 2024 · 19\u00a0issues',
  );
  assert.equal(said({ ...comic, unitCount: 1 }), 'DC · 2024 · 1\u00a0issue');
  assert.equal(said({ ...comic, unitCount: 1, unitKind: 'volume' }), 'DC · 2024 · 1\u00a0vol');
  assert.equal(short({ ...comic, standalone: true, unitCount: 3 }), 'DC · Comic');
  const manga = { formatFamily: 'manga' as const, creators: ['Mio Arai'] };
  assert.equal(said({ ...manga, latestUnit: 12 }), 'Mio Arai · 1854 · 12\u00a0vol');
  assert.equal(short({ ...manga, latestUnit: 12 }), 'Mio Arai · 12\u00a0vol');
  assert.equal(said({ ...manga, formatFamily: 'webtoon', latestUnit: 200 }), 'Mio Arai · 1854 · 200\u00a0ch');
  assert.equal(short({ formatFamily: 'manga', creators: [] }), '1854 · Manga');
  assert.equal(said({ creators: [], firstYear: null }), 'Book');
  assert.equal(said({ standalone: false, unitCount: 2 }), 'Henry David Thoreau · 1854 · 2\u00a0book');
});
test('one book stands alone, and so does anything the server says', () => {
  assert.equal(rules.standsAlone(work()), true);
  assert.equal(rules.standsAlone(work({ formatFamily: 'manga' })), false);
  assert.equal(rules.standsAlone(work({ formatFamily: 'manga', standalone: true })), true);
  assert.equal(rules.standsAlone(work({ standalone: false })), false);
});
test('a work has one name everywhere, or its name in one catalogue', () => {
  assert.equal(rules.keyOf(work({ workKey: 'cw_1' })), 'cw_1');
  assert.equal(rules.keyOf(work()), 'open_library:7');
});
test('each catalogue is named once, in the order they were found', () => {
  const works = [
    work({ credits: [credit('Open Library')] }),
    work({ credits: [credit('MangaUpdates'), credit('Open Library')] }),
  ];
  works[1].credits[1].url = 'https://example.org/again';
  assert.deepEqual(rules.cataloguesOf(works), [credit('Open Library'), credit('MangaUpdates')]);
});

test('a part is here, coming or missing', () => {
  assert.equal(rules.unitState(unit('volume', 1)), 'missing');
  assert.equal(rules.unitState(unit('volume', 1, { alreadyOwned: true, onTheWay: true })), 'owned');
  assert.equal(rules.unitState(unit('volume', 1, { ownedEditionId: 'e' })), 'owned');
  assert.equal(
    rules.unitState(unit('issue', 1, { containedIn: { label: 'Vol. 1', editionId: 'e' } })),
    'owned',
  );
  assert.equal(rules.unitState(unit('volume', 1, { onTheWay: true })), 'coming');
  assert.equal(rules.unitState(unit('volume', 1, { activeRequestId: 'r' })), 'coming');
  const run = Array.from({ length: 60 }, (_, i) =>
    unit('issue', i + 1, { ownedEditionId: i < 30 ? 'e' : null }),
  );
  assert.equal(rules.stretches(run).opening, 1);
});
test('what holds a part is named the way parts are', () => {
  const holder = {label:'volume 1 to 3',editionId:'x',unitKind:'issue' as const, unitStart:0,unitEnd:3};
  assert.equal(rules.holderName(holder),'Issues #0 to 3');
  for (const missing of ['unitKind','unitStart','unitEnd']) assert.equal(rules.holderName({...holder,[missing]:undefined}),holder.label);
});
test('the usual way a series is cut up comes first, with how many there are', () => {
  const groups = [[unit('volume', 1), unit('volume', 2)], [unit('issue', 1)], [unit('chapter', 1)]];
  const names = (...rest: [Unit['span']['kind']?, Work['counts']?]) =>
    rules.unitTabs(groups, ...rest).map(({ name }) => name);
  assert.deepEqual(names(), ['Volumes (2)', 'Issues (1)', 'Chapters (1)']);
  assert.deepEqual(names('issue', { issues: 25, volumes: 3 }), [
    'Issues (25)',
    'Volumes (3)',
    'Chapters (1)',
  ]);
  assert.deepEqual(names('chapter'), ['Chapters (1)', 'Volumes (2)', 'Issues (1)']);
  assert.equal(rules.unitTabs([[unit('book', 1)]])[0].name, 'Books (1)');
  assert.deepEqual(rules.unitTabs(groups, 'issue')[0], {
    kind: 'issue',
    units: groups[1],
    name: 'Issues (1)',
  });
});
test('nothing new is offered of a series that is complete', () => {
  const keys = (...rest: Parameters<typeof rules.policiesFor>) =>
    rules.policiesFor(...rest).map(([key]) => key);
  assert.deepEqual(keys('ongoing'), ['pilot_rolling', 'all_released', 'ongoing_only']);
  assert.deepEqual(keys('completed'), ['pilot_rolling', 'all_released']);
  assert.deepEqual(keys('completed', 'ongoing_only'), ['pilot_rolling', 'all_released', 'ongoing_only']);
});

test('only what was measured is a number', () => {
  const moving = (x: Partial<Arrival>) => rules.transferOf(arrival(x));
  assert.deepEqual(moving({ phase: 'downloading', percent: 42.9, etaSeconds: 180 }), {
    words: 'Downloading',
    at: 42,
    detail: '42% · 3 min left',
    left: '3 min left',
  });
  assert.deepEqual(moving({}), { words: 'Downloading', at: undefined, detail: '', left: '' });
  assert.deepEqual(moving({ percent: null, etaSeconds: 9 }), {
    words: 'Downloading',
    at: undefined,
    detail: '',
    left: '',
  });
  // Only a server that names the phase knows how long it takes, and only for the part it measures.
  assert.equal(moving({ phase: 'saving', percent: 0, etaSeconds: 9 })?.detail, '0%');
  assert.equal(moving({ phase: 'downloading', etaSeconds: null, percent: 5 })?.detail, '5%');
  assert.equal(
    moving({ phase: 'downloading', percent: 5, etaSeconds: 9, stalled: true })?.detail,
    'Waiting for more',
  );
  assert.equal(moving({ percent: 5, etaSeconds: 9, stalled: true })?.left, 'Waiting for more');
  assert.equal(moving({ percent: 100 })?.at, 99);
  assert.equal(moving({ percent: -3 })?.at, 0);
  const words = {
    searching: 'Looking for a copy',
    queued: 'Queued',
    downloading: 'Downloading',
    unpacking: 'Unpacking',
    saving: 'Saving to the library',
    verifying: 'Checking file',
    indexing: 'Adding to the library',
  };
  for (const [phase, name] of Object.entries(words)) assert.equal(moving({ phase })?.words, name);
  for (const phase of ['requested', 'ready', 'needs_attention', 'cancelled'])
    assert.equal(moving({ phase }), undefined);
  assert.equal(moving({ stage: 'Translated', stageCode: 'verifying' })?.words, 'Checking file');
  assert.equal(moving({ stage: 'Ready to read',stageCode:undefined }), undefined);
});
test('the time that is left is said the way people say it', () => {
  const left = (etaSeconds: number) =>
    rules.transferOf(arrival({ phase: 'downloading', etaSeconds }))?.detail;
  assert.equal(left(59), 'under a minute left');
  assert.equal(left(60), '1 min left');
  assert.equal(left(5399), '90 min left');
  assert.equal(left(5400), '2 h left');
});
test('a bar that moves is not news, and anything else is', () => {
  const before = [arrival({ percent: 1 })];
  const ticked = {
    percent: 2,
    bytesDone: 1,
    bytesTotal: 2,
    rateBps: 3,
    etaSeconds: 4,
    updatedAt: 9,
  };
  assert.equal(rules.onlyMoved(before, [arrival(ticked)]), true);
  assert.equal(rules.onlyMoved(before, [arrival({ ...ticked, stalled: true })]), false);
  assert.equal(rules.onlyMoved(before, [arrival({ ...ticked, phase: 'saving' })]), false);
  assert.equal(rules.onlyMoved(before, []), false);
});

test('unread, reading and finished', () => {
  assert.equal(rules.readState({}), 'unread');
  assert.equal(rules.readState({ progress: at(0) }), 'unread');
  assert.equal(rules.readState({ progress: at(0.1) }), 'reading');
  assert.equal(rules.readState({ progress: at(0.1, 1, true) }), 'finished');
});
test('a place is told in pages where there are pages', () => {
  const place = (x: Partial<Shelved>) => rules.placeOf(book('a', x));
  assert.equal(place({ pageCount: 10, progress: at(0.5, 1, false, 'p:4') }), 'Page 5 of 10');
  assert.equal(place({ pageCount: 10 }), 'Page 1 of 10');
  assert.equal(place({}), '0% read');
  assert.equal(place({ progress: at(1, 1, true), pageCount: 10 }), 'Done');
  assert.equal(place({ format: 'webtoon', pageCount: 10, progress: at(0.254) }), '25% read');
  assert.equal(place({ format: 'epub', pageCount: 10, progress: at(0.5) }), '50% read');
  assert.equal(place({ format: 'epub', bookPages: 300, progress: at(0.5) }), 'Page 151 of 300');
  assert.equal(place({ format: 'epub', bookPages: 300, progress: at(1) }), 'Page 300 of 300');
  assert.equal(
    place({ format: 'epub', bookPages: 234, bookPage: 21, bookPageAt: 'epubcfi(/6/8)', progress: at(0.07, 1, false, 'epubcfi(/6/8)') }),
    'Page 21 of 234',
  );
  assert.equal(
    place({ format: 'epub', bookPages: 234, bookPage: 21, bookPageAt: 'epubcfi(/6/4)', progress: at(0.5, 1, false, 'epubcfi(/6/8)') }),
    'Page 118 of 234',
  );
  assert.equal(place({ format: 'epub', bookPages: 234, bookPage: 21 }), 'Page 1 of 234');
  assert.equal(place({ format: 'epub', bookPages: 234, bookPage: 21, bookPageAt: 'p:1' }), 'Page 1 of 234');
  assert.equal(
    place({ format: 'epub', bookPages: 234, bookPage: 0, bookPageAt: 'p:1', progress: at(0.5, 1, false, 'p:1') }),
    'Page 118 of 234',
  );
  assert.equal(place({ format: 'pdf', bookPages: 300, pageCount: 4 }), 'Page 1 of 4');
});

test('books of a series lie on one pile, in order', () => {
  const books = [
    book('c10', { title: 'Cat 10', series: 'The Cat' }),
    book('solo'),
    book('c2', { title: 'Cat 2', series: 'the cat' }),
    book('novel', { series: 'The Cat', format: 'epub' }),
    book('s2', { seriesId: 's', seriesTitle: 'Sea', seriesOrdinal: 2, creator: 'A' }),
    book('s1', { seriesId: 's', seriesOrdinal: 1 }),
  ];
  const piles = rules.stacked(books);
  assert.deepEqual(
    piles.map((pile) => ids(pile.books)),
    [['c2', 'c10'], ['solo'], ['novel'], ['s1', 's2']],
  );
  assert.deepEqual(
    piles.map(({ title }) => title),
    ['The Cat', 'solo', 'The Cat', 'Sea'],
  );
  assert.deepEqual(
    piles.map(({ seriesId }) => seriesId),
    [undefined, undefined, undefined, 's'],
  );
  assert.equal(piles[3].creator, 'A');
  assert.equal(new Set(piles.map(({ key }) => key)).size, 4);
  assert.equal(piles[1].key, 'book solo');
});
test('a number puts a book in its place before its title does', () => {
  const pile = (a?: number, b?: number) =>
    ids(
      rules.stacked([
        book('a', { title: 'Alpha', series: 'S', seriesOrdinal: a }),
        book('b', { title: 'Beta', series: 'S', seriesOrdinal: b }),
      ])[0].books,
    );
  assert.deepEqual(pile(2, 1), ['b', 'a']);
  assert.deepEqual(pile(1, 1), ['a', 'b']);
  assert.deepEqual(pile(undefined, 1), ['a', 'b']);
  assert.deepEqual(pile(2), ['a', 'b']);
});
test('the server knows best what belongs together', () => {
  const known = [{ seriesId: 'k', title: 'Known', creator: 'B', editionIds: ['a', 'b'] }];
  const [pile, ...rest] = rules.stacked(
    [book('a', { creator: 'A' }), book('b', { series: 'Other' }), book('c')],
    known,
  );
  assert.deepEqual(
    [pile.key, pile.seriesId, pile.title, pile.creator, ids(pile.books)],
    ['id k', 'k', 'Known', 'B', ['a', 'b']],
  );
  assert.equal(rest.length, 1);
});
test('a title is filed without its article, and numbers count', () => {
  const order = (...titles: string[]) =>
    rules.sortStacks(rules.stacked(titles.map((title) => book(title))), 'title').map(({ title }) => title);
  assert.deepEqual(order('Into the Air', 'Into Beta', 'The   Yak', 'Xylem'), [
    'Into Beta',
    'Into the Air',
    'Xylem',
    'The   Yak',
  ]);
  assert.deepEqual(order('The Zoo', 'An Apple', 'A Cat', 'Theory', 'Bird 10', 'bird 2'), [
    'An Apple',
    'bird 2',
    'Bird 10',
    'A Cat',
    'Theory',
    'The Zoo',
  ]);
});

const series = (...progress: (Shelved['progress'] | undefined)[]) =>
  progress.map((p, i) => book('v' + (i + 1), { series: 'S', seriesOrdinal: i + 1, progress: p }));
test('the next book is the one the server names, or the one beside it', () => {
  const books = series(undefined, undefined, undefined);
  const next = (b: Shelved) => rules.following(b, rules.stacked(books))?.editionId;
  assert.deepEqual(books.map(next), ['v2', 'v3', undefined]);
  books[0].nextEditionId = null;
  books[1].nextEditionId = 'v1';
  assert.deepEqual(books.map(next), [undefined, 'v1', undefined]);
  assert.equal(rules.following(book('x'), rules.stacked(books)), undefined);
});
test('a series goes on where it is open, or after the last that is finished', () => {
  const next = (...progress: (Shelved['progress'] | undefined)[]) =>
    rules.upNext(series(...progress))?.editionId;
  const done = at(1, 5, true);
  assert.equal(next(undefined, undefined), 'v1');
  assert.equal(next(done, undefined, undefined), 'v2');
  assert.equal(next(done, at(0.2, 3), at(0.2, 9), at(0.2, 4)), 'v3');
  assert.equal(next(at(0.2, 3), at(0.4, 3)), 'v1');
  assert.equal(next(undefined, done, undefined), 'v3');
  assert.equal(next(undefined, done), 'v1');
  assert.equal(next(done, done), undefined);
});
test('the line under a series says the open part, or how many there are', () => {
  const line = (books: Shelved[]) => rules.stackLine(books, ({ editionId }) => 'Vol. ' + editionId.slice(1));
  assert.equal(line(series(at(1, 5, true), at(0.604), undefined)), 'Vol. 2 · 60%');
  assert.equal(line(series(undefined, undefined)), '2 volumes');
  assert.equal(line(series(at(1, 5, true), undefined)), '2 volumes');
  assert.equal(line(series(at(1, 5, true), at(1, 6, true))), '2 volumes · Done');
  const words = { epub: 'books', pdf: 'books', comic: 'volumes', webtoon: 'chapters' } as const;
  for (const [format, name] of Object.entries(words) as [Shelved['format'], string][])
    assert.equal(line([book('v1', { format }), book('v2', { format })]), '2 ' + name);
});
test('what comes in stays where its place was held', () => {
  const stacks = rules.stacked([book('a'), book('b'), book('c')]);
  const names = (part: typeof stacks) => part.flatMap(({ books }) => ids(books));
  assert.deepEqual(rules.apart(stacks, new Set(['c', 'a'])).map(names), [['a', 'c'], ['b']]);
  // One new volume is enough to bring its whole series.
  const whole = rules.stacked(series(undefined, undefined));
  assert.deepEqual(rules.apart(whole, new Set(['v2'])).map(names), [['v1', 'v2'], []]);
  const cards = [{ key: 'r 2' }, { key: 'r 3' }, { key: 'one', from: 'r 1' }, { key: 'two' }];
  const order = (stood: (string | undefined)[]) => rules.inPlace(cards, stood).map(({ key }) => key);
  assert.deepEqual(order(['r 1', 'r 2', 'old']), ['one', 'r 2', 'r 3', 'two']);
  assert.deepEqual(order([undefined, 'two', 'one', 'r 3']), ['two', 'one', 'r 3', 'r 2']);
  assert.deepEqual(order([]), ['r 2', 'r 3', 'one', 'two']);
  assert.equal(cards[0].key, 'r 2');
});
test('a finished book gives its place to the one after it', () => {
  const now = (books: Shelved[]) =>
    ids(rules.readingNow(books, (b) => rules.following(b, rules.stacked(books))));
  const done = (when: number) => at(1, when, true);
  assert.deepEqual(now(series(done(9), undefined, undefined)), ['v2']);
  assert.deepEqual(now(series(done(9), done(3), undefined)), ['v3']);
  assert.deepEqual(now(series(done(9), done(3))), []);
  assert.deepEqual(now([...series(done(5), at(0.5, 2)), book('b', { progress: at(0.3, 9) })]), ['b', 'v2']);
  assert.deepEqual(now([book('older', { progress: at(0.3, 1) }), book('newer', { progress: at(0.3, 2) })]), [
    'newer',
    'older',
  ]);
  // Opened and still on its first page is being read. Put back to its beginning is not.
  assert.deepEqual(
    now([book('first', { progress: at(0) }), book('reset', { progress: at(0, 1, false, '') }), book('new')]),
    ['first'],
  );
  assert.deepEqual(now([book('far', { progress: at(0.5, 1, false, '') })]), ['far']);
  // Two books that name each other end, and stay out.
  const round = series(done(1), done(2));
  round[0].nextEditionId = 'v2';
  round[1].nextEditionId = 'v1';
  assert.deepEqual(now(round), []);
});

test('the shelf is ordered by what someone chose', () => {
  const books = [
    book('a', { title: 'Alpha', creator: 'Zadie Smith', addedAt: 1, progress: at(0.1, 5) }),
    book('b', { title: 'Beta', creator: 'Jane van Austen, Someone Zed', addedAt: 3 }),
    book('c', { title: 'Gamma', addedAt: 2 }),
    book('d', { title: 'Delta', creator: 'Ann Smith', addedAt: 2 }),
    book('e', { title: 'Eta', creator: 'Ann Smith' }),
  ];
  const order = (by: rules.SortKey, list = books) =>
    rules.sortStacks(rules.stacked(list), by).flatMap((s) => ids(s.books));
  assert.deepEqual(order('recent'), ['a', 'b', 'd', 'c', 'e']);
  assert.deepEqual(order('added'), ['b', 'd', 'c', 'a', 'e']);
  assert.deepEqual(order('title'), ['a', 'b', 'd', 'e', 'c']);
  assert.deepEqual(order('author'), ['b', 'a', 'd', 'e', 'c']);
  // A pile stands where its latest book does.
  const pile = [
    book('one', { addedAt: 5 }),
    ...series(at(0.1, 1), at(0.1, 9)),
    book('two', { progress: at(0.1, 5) }),
  ];
  assert.deepEqual(order('recent', pile), ['v1', 'v2', 'two', 'one']);
  assert.deepEqual(rules.SORTS, [
    ['recent', 'Recent'],
    ['added', 'Date added'],
    ['title', 'Title'],
    ['author', 'Author'],
  ]);
});
test('the shelf shows what someone asked to see of it', () => {
  const reading = book('r', { progress: at(0.4), storage: 'opfs' }),
    gone = book('g', { storage: 'memory' });
  const shown = (b: Shelved) => rules.STATUSES.map(([key]) => key).filter((key) => rules.hasStatus(b, key));
  assert.deepEqual(shown(reading), ['all', 'reading', 'saved']);
  assert.deepEqual(shown(gone), ['all', 'unread']);
  assert.deepEqual(shown(book('f', { progress: at(1, 1, true) })), ['all', 'finished']);
  assert.deepEqual(
    rules.STATUSES.map(([key]) => key),
    ['all', 'unread', 'reading', 'finished', 'saved', 'hidden'],
  );
  assert.deepEqual(
    rules.STATUSES.map(([, name]) => name),
    ['All', 'Unread', 'Reading', 'Finished', 'Saved offline', 'Hidden'],
  );
});
test('the quality of a copy is a word', () => {
  assert.deepEqual(['W1', 'M2', 'C3', 'B4'].map(rules.tierWords), ['Readable', 'Good', 'Very good', 'Best']);
  for (const [i, codes] of ['C B1 M1 C1 W1','B B2 M2 C2','A B3 M3 C3 W2','S B4 M4 C4 W3'].entries())
    for (const code of codes.split(' ')) assert.equal(rules.tierWords(code),['Readable','Good','Very good','Best'][i]);
  assert.equal(rules.tierWords('4'), '');
  for (const none of [undefined, null, '', 'Z', 'B9', 'B0']) assert.equal(rules.tierWords(none), '');
});

test('search keys fold accents and repeated punctuation', () => {
  assert.equal(rules.bare('  Wélcome!!!   Sea '), 'welcome sea');
  assert.equal(rules.tierWords(null), '');
});

test('range requests skip holdings, including parts inside a collection', () => {
  const missing = unit('volume', 5);
  const track = [
    unit('volume', 1, { span: { kind: 'volume', start: 1, end: 2 }, alreadyOwned: true }),
    unit('volume', 1), unit('volume', 2), unit('volume', 3, { activeRequestId: 'pending' }),
    unit('volume', 4, { span: { kind: 'volume', start: 4, end: 6 } }), missing,
  ];
  assert.deepEqual(rules.missingSingles(track), [missing]);
  assert.deepEqual(rules.missingSingles([missing]), [missing]);
});

test('an interrupted download is different from a search without a match', () => {
  assert.equal(rules.reasonOf(arrival({ stalled: true })), 'Download interrupted');
  assert.equal(rules.reasonOf(arrival({ phase: 'failed_retryable' })), 'Download interrupted');
  assert.equal(rules.reasonOf(arrival({ reason: 'Download sources are temporarily busy.' })), 'Download interrupted');
  assert.equal(rules.reasonOf(arrival({ reason: 'No matching copy was found yet.' })), 'No matching edition found yet');
});

test('stack labels follow the edition even if the pages are PDF', () => {
  const pdf = book('a', { format: 'pdf', formatFamily: 'comic' });
  assert.equal(rules.stackCount([pdf]), '1 volume');
  assert.equal(rules.stackCount([pdf, book('b', { unitKind: 'issue' })]), '2 issues');
  assert.equal(rules.stackCount([pdf], 7), '7 volumes');
  assert.equal(rules.stackCount([book('c', { formatFamily: 'book' })]), '1 book');
});

test('numbered books keep separate range choices and action targets', () => {
  const books = [unit('book', 3), unit('book', 2), unit('book', 1)];
  const [parts] = rules.partsOf(books);
  assert.deepEqual(parts.map(item => rules.seriesUnit(item.span)), ['Book 1', 'Book 2', 'Book 3']);
  assert.equal(rules.seriesUnit({ kind: 'book', start: 1, end: 3 }), 'Books 1 to 3');
});
