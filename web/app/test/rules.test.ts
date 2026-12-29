import test from 'node:test';
import assert from 'node:assert/strict';
import {
  around,
  clipped,
  givesAway,
  lookupFailed,
  markName,
  openingPage,
  ownKeys,
  paperWidth,
  printed,
  reasonOf,
  releaseState,
  arrange,
  bookDetails,
  brings,
  comicTitle,
  POLICIES,
  comparePages,
  comparePlaces,
  creditsOf,
  expected,
  followWords,
  aheadBy,
  alertState,
  furtherAhead,
  INSTALL_COOLDOWN_MS,
  installGuide,
  isName,
  isNote,
  isStrip,
  linkPages,
  MEANT,
  memberRole,
  moveCorner,
  namedFile,
  oneWord,
  onShelf,
  openers,
  openingView,
  ownTitle,
  pageIndex,
  panelAt,
  paragraphs,
  partsOf,
  pictureFormat,
  regionAround,
  response,
  sameBox,
  shouldPromptInstall,
  SO_FAR,
  statedFormat,
  stretches,
  subjectOf,
  taskOf,
  unitName,
  visualPage,
  tidied,
  unanswered,
  unitState,
  workFacts,
  writingLine,
  type Arrival,
  type Reply,
  type Span,
  type Subject,
  type Unit,
  type Work,
} from '../src/rules.ts';
import { confidentPanels, WHOLE_PAGE } from '../../spikes/visual/src/rules/views.ts';
import { applyProgressOp, applyAnnotationOp } from '../../../packages/core/sync-contract.ts';
import { label } from '../src/ui.ts';

test('page indices take precedence, foreign places use fraction, both clamp', () => {
  assert.equal(pageIndex(undefined, 0), 0);
  for (const canonical of ['xp:3', 'p:3a', 'p:'])
    assert.equal(pageIndex({ canonical, fraction: 0.4 }, 10), 4);
  assert.equal(pageIndex({ canonical: 'p:2', fraction: 0.8 }, 10), 2);
  assert.equal(pageIndex({ canonical: 'p:15', fraction: 0 }, 10), 9);
  assert.equal(pageIndex({ canonical: 'koreader:opaque', fraction: 0.6 }, 10), 6);
  assert.equal(pageIndex({ canonical: 'p:-2', fraction: 1 }, 10), 9);
});
test('panel order, confidence and spread halves survive the server adapter', () => {
  const a = { x: 0, y: 0, w: 0.5, h: 1 },
    b = { ...a, x: 0.5 };
  const page = { index: 0, width: 10, height: 20, isGreyscale: true, isSpread: false };
  const ordered = {
    ...page,
    panels: [
      { id: 'a', rect: a, confidence: 1 },
      { id: 'b', rect: b, confidence: 0.95 },
    ],
    readingOrder: ['b', 'a'],
    orderConfidence: 0.81,
    pairedWithNext: true,
    cropRect: a,
  };
  const plain = visualPage(page, 'page');
  assert.equal(plain.split, null);
  assert.equal(plain.crop, WHOLE_PAGE);
  assert.equal(plain.panels, null);
  assert.equal(visualPage({ ...ordered, readingOrder: undefined }, 'x').panels, null);
  const first = visualPage(ordered, 'url');
  assert.equal(first.panels?.confidence, 0.95);
  assert.equal(first.split, 'first');
  assert.deepEqual(confidentPanels(first.panels), [b, a]);
  assert.equal(visualPage(page, 'next', true).split, 'second');
  assert.equal(confidentPanels(visualPage({ ...ordered, orderConfidence: 0.79 }, 'x').panels), null);
  assert.equal(confidentPanels(visualPage({ ...ordered, orderConfidence: undefined }, 'x').panels), null);
  for (const readingOrder of [['a'], ['b', 'x'], ['b', 'b'], ['b', 'a', 'b'], []])
    assert.equal(visualPage({ ...ordered, readingOrder }, 'x').panels, null);
});
test('partial writes cannot skip other devices, tombstones survive pulls', () => {
  const locator = { fraction: 0.8, canonical: 'p:8' };
  const progress = {
    ...applyProgressOp(null, { eventId: 'one', kind: 'passive', locator, epoch: 2 }),
    editionId: 'a',
    syncRevision: 5,
  };
  const annotation = {
    ...applyAnnotationOp(null, { id: 'note', kind: 'delete', baseRevision: 2 }),
    editionId: 'b',
    syncRevision: 6,
  };
  const reply: Reply = { revision: 6, progress: [progress], annotations: [annotation] };
  const pull = response(reply, 3);
  assert.equal(pull.cursor, 6);
  assert.deepEqual(pull.acked, []);
  assert.deepEqual(pull.changes, [
    { entity: 'progress', key: 'a', editionId: 'a', state: progress, seq: 5 },
    { entity: 'annotation', key: 'note', editionId: 'b', state: annotation, seq: 6 },
  ]);
  assert.deepEqual(
    response({ ...reply, results: [{ opId: 'u', status: 'other' as 'applied' }] }, 3).acked,
    [],
  );
  const push = response(
    {
      ...reply,
      results: [
        { opId: 'a', status: 'duplicate' },
        { opId: 'b', status: 'applied' },
        { opId: 'c', status: 'rejected' },
      ],
    },
    3,
  );
  assert.equal(push.cursor, 3);
  assert.deepEqual(push.acked, ['a', 'b', 'c']);
});
test('every unsettled text of a note arrives, also from a server that keeps only one', () => {
  const { conflictBodies, ...note } = {
    ...applyAnnotationOp(null, {
      id: 'n',
      kind: 'upsert',
      baseRevision: 0,
      anchor: 'a',
      quote: 'q',
      body: 'x',
    }),
    conflictBody: 'z' as string | null,
    editionId: 'b',
    syncRevision: 1,
  };
  const pull = (state: object) =>
    response({ revision: 1, progress: [], annotations: [state] } as unknown as Reply, 0).changes[0].state;
  assert.deepEqual(pull({ ...note, conflictBodies: ['y', 'z'] }), { ...note, conflictBodies: ['y', 'z'] });
  assert.deepEqual(pull(note), { ...note, conflictBodies: ['z'] });
  assert.deepEqual(pull({ ...note, conflictBody: null }), { ...note, conflictBody: null, conflictBodies });
});
test('titles and names keep their own words and cannot inject markup', () => {
  assert.equal(label('Book <1>'), 'Book &#60;1&#62;');
  for (const title of [
    'Manifest Destiny',
    'OPDS for Librarians',
    'CFI',
    'WebPub',
    'API key',
    'Title\u2014Book',
  ])
    assert.equal(label(title), title);
  assert.equal(label(undefined), '');
});
test('archive order follows the server across numeric runs and hidden prefixes', () => {
  const files = ['B1', 'b10', 'b0', 'b000', 'b2', 'b2c', 'b1', 'b011', 'b12', 'b21', 'a1'];
  assert.deepEqual(files.sort(comparePages), [
    'a1',
    'b0',
    'b000',
    'B1',
    'b1',
    'b2',
    'b2c',
    'b10',
    'b011',
    'b12',
    'b21',
  ]);
  assert.equal(comparePages('', ''), 0);
  assert.equal(comparePages('abc', 'abc'), 0);
  assert(comparePages('abc', 'abcd') < 0);
  assert(comparePages('a0', 'a0b') < 0);
  assert(comparePages('0b', '00Z') < 0);
  assert(comparePages('xy', 'x9') > 0);
  assert(comparePages('x9', 'xy') < 0);
  assert(comparePages('9', '-') > 0);
  assert(comparePages('a10', 'a2') > 0);
  assert(comparePages('A', 'B') < 0);
  assert(comparePages('p2', 'P10') < 0);
  assert(comparePages('A10', 'a2') > 0);
  assert(comparePages('p02', 'p2') < 0);
  assert(comparePages('p00', 'p0') > 0);
  assert(comparePages('a0', 'a10') < 0);
  assert(comparePages('b10', 'b2') > 0);
  assert(comparePages('p3', 'p20') < 0);
  assert(comparePages('p9', 'p8') > 0);
  assert(comparePages('a', 'aa') < 0);
  assert.equal(comparePages('p11', 'p12'), -1);
  assert.equal(comparePages('p12', 'p11'), 1);
  assert(comparePages('p9', 'p10') < 0);
  assert(comparePages('b', 'a') > 0);
  assert(comparePages('A', 'a') < 0);
  assert(comparePages('a', 'A') > 0);
  assert(comparePages('00', '01') < 0);
});
test('only a majority of tall images among the first eight selects a strip', () => {
  const tall = { width: 100, height: 251 },
    short = { width: 100, height: 250 };
  assert.equal(isStrip([tall, tall, short]), true);
  assert.equal(isStrip([tall, short]), false);
  assert.equal(isStrip([...Array(4).fill(short), ...Array(5).fill(tall)]), false);
});
test('a place further than where the book opens is offered once', () => {
  const at = (fraction: number) => ({ fraction, canonical: 'p:' + fraction });
  const offer = (resume: number, far: number, seen?: number) =>
    furtherAhead({ resumeLocator: at(resume), furthestLocator: at(far) }, seen);
  assert.deepEqual(offer(0.125, 0.4167), at(0.4167));
  assert.deepEqual(offer(0.125, 0.4167, 0.4), at(0.4167));
  assert.equal(offer(0.125, 0.4167, 0.4167), undefined, 'already turned down');
  assert.equal(offer(0.125, 0.4167, 0.5), undefined);
  assert.equal(offer(0.5, 0.5), undefined);
  assert.equal(offer(0, 0.01), undefined, 'a hundredth is the same place');
  assert.deepEqual(offer(0, 0.011), at(0.011));
  assert.equal(offer(0.5, 0.2), undefined);
  assert.equal(furtherAhead({ resumeLocator: at(0.2) }), undefined);
});
test('a place further ahead is named by page, or by percentage on the same PDF page', () => {
  const at = (index: number, fraction: number) => ({ canonical: 'p:' + index, fraction });
  // One very tall page: 10% and 90% are screens apart.
  assert.equal(aheadBy('pdf', at(0, 0.9), at(0, 0.1), 1), 'percent');
  assert.equal(aheadBy('pdf', at(3, 0.5), at(3, 0.25), 5), 'percent');
  assert.equal(aheadBy('pdf', at(0, 0.0625), at(0, 0), 1), 'percent');
  assert.equal(aheadBy('pdf', at(0, 0.05), at(0, 0), 1), undefined, 'a twentieth is on screen');
  assert.equal(aheadBy('pdf', at(0, 0.1), at(0, 0.9), 1), undefined);
  assert.equal(aheadBy('pdf', at(4, 0.8), at(1, 0.2), 6), 'page');
  assert.equal(aheadBy('pdf', at(1, 0.9), at(2, 0.2), 6), undefined, 'the page is already behind');
  for (const format of ['manga', 'comic'] as const) {
    assert.equal(aheadBy(format, at(1, 0.9), at(1, 0.1), 6), undefined, 'the same picture');
    assert.equal(aheadBy(format, at(2, 0.4), at(1, 0.2), 6), 'page');
    assert.equal(aheadBy(format, at(2, 0.4), at(1, 0.2), 6, 1), undefined, 'the other half of a spread');
    assert.equal(aheadBy(format, at(3, 0.6), at(1, 0.2), 6, 1), 'page');
  }
  for (const format of ['epub', 'webtoon'] as const) {
    assert.equal(aheadBy(format, at(0, 0.5), at(0, 0.25), 1), 'place');
    assert.equal(aheadBy(format, at(0, 0.01), at(0, 0), 1), undefined, 'a hundredth is the same place');
    assert.equal(aheadBy(format, at(5, 0.25), at(0, 0.5), 9), undefined);
  }
});
test('alerts need a signed-in device, then a browser that can and may show them', () => {
  assert.equal(alertState(null, true, 'granted', true), 'signed-out');
  assert.equal(alertState(undefined, false, 'denied', false), 'signed-out');
  assert.equal(alertState('d1', false, 'denied', true), 'unavailable');
  assert.equal(alertState('d1', true, 'denied', true), 'blocked');
  assert.equal(alertState('d1', true, 'granted', true), 'on');
  assert.equal(alertState('d1', true, 'granted', false), 'off');
  assert.equal(alertState('d1', true, 'default', false), 'off');
});
test('a comic opens on its panels wherever they are known', () => {
  assert.equal(openingView('comic', true, null), 'panels');
  assert.equal(openingView('comic', false, null), 'page');
  // Manga is drawn to be read whole.
  assert.equal(openingView('manga', true, null), 'page');
});

test('what someone chose decides how the next one opens, when its panels are known', () => {
  assert.equal(openingView('comic', true, 'page'), 'page');
  assert.equal(openingView('manga', true, 'panels'), 'panels');
  assert.equal(openingView('comic', false, 'panels'), 'page');
  // Anything else in storage is not a choice.
  assert.equal(openingView('comic', true, 'other'), 'panels');
  assert.equal(openingView('manga', true, 'other'), 'page');
});

test('a file says whether it is manga', () => {
  for (const yes of ['Yes', 'YesAndRightToLeft', ' yes\n']) assert.equal(statedFormat(yes), 'manga');
  assert.equal(statedFormat('No'), 'comic');
  for (const nothing of ['Unknown', '', null, undefined]) assert.equal(statedFormat(nothing), undefined);
});
test('pictures without a hint are what this person usually reads', () => {
  const plain = (path: string, usual: 'manga' | 'comic' = 'comic') =>
    pictureFormat(path, false, undefined, usual);
  assert.equal(plain('Low Orbit 01.cbz'), 'comic');
  assert.equal(plain('Low Orbit 01.cbz', 'manga'), 'manga');
  for (const path of ['Cat (Manga).cbz', 'manga/Cat.cbz', 'cat_mangas_1.cbz', 'MANGA'])
    assert.equal(plain(path), 'manga', path);
  for (const path of ['Laundry [webtoon].cbz', 'Webtoons/Laundry.cbz', 'manhwa-3.cbz'])
    assert.equal(plain(path), 'webtoon', path);
  for (const path of ['Mangalore.cbz', 'Shemanga.cbz', 'Comic Girls.cbz']) {
    assert.equal(plain(path), 'comic', path);
    assert.equal(plain(path, 'manga'), 'manga', path);
  }
  // The pages count before what the file states, and that before its name.
  assert.equal(pictureFormat('a manga.cbz', true, 'manga', 'manga'), 'webtoon');
  assert.equal(pictureFormat('a manga.cbz', false, 'comic', 'manga'), 'comic');
  assert.equal(pictureFormat('a webtoon.cbz', false, 'manga', 'comic'), 'manga');
});
test('each role has the powers the shared contract gives it', () => {
  assert.deepEqual((['owner', 'admin', 'friend'] as const).map(memberRole), [
    'owner',
    'delegated-admin',
    'member',
  ]);
});
test('mobile browsers receive exact Home Screen steps and desktops receive none', () => {
  assert.equal(
    installGuide(
      'Mozilla/5.0 (iPhone; CPU iPhone OS 27_0 like Mac OS X) AppleWebKit/605.1.15 Version/27.12 Mobile/15E148 Safari/604.1',
    ),
    'ios27',
  );
  assert.equal(
    installGuide(
      'Mozilla/5.0 (iPhone; CPU iPhone OS 27_0 like Mac OS X) AppleWebKit/605.1.15 Version/27 Mobile/15E148 Safari/604.1',
    ),
    'ios27',
  );
  assert.equal(
    installGuide(
      'Mozilla/5.0 (iPhone; CPU iPhone OS 27_0 like Mac OS X) AppleWebKit/605.1.15 Version/27.0x Mobile/15E148 Safari/604.1',
    ),
    'top',
  );
  assert.equal(
    installGuide(
      'Mozilla/5.0 (iPhone; CPU iPhone OS 26_1 like Mac OS X) AppleWebKit/605.1.15 Version/26.1 Mobile/15E148 Safari/604.1',
    ),
    'ios26',
  );
  assert.equal(
    installGuide(
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 Version/18.1 Mobile/15E148 Safari/604.1',
    ),
    'safari',
  );
  assert.equal(
    installGuide(
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 Version/18.1 CriOS/130.0 Mobile/15E148 Safari/604.1',
    ),
    'top',
  );
  assert.equal(
    installGuide(
      'Mozilla/5.0 (iPod touch; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148',
    ),
    'top',
  );
  assert.equal(
    installGuide(
      'Mozilla/5.0 (iPad; CPU OS 18_1 like Mac OS X) AppleWebKit/605.1.15 Version/18.1 Safari/604.1',
    ),
    'top',
  );
  assert.equal(
    installGuide(
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/18.1 Safari/604.1',
      5,
    ),
    'top',
  );
  assert.equal(
    installGuide(
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/18.1 Safari/604.1',
      1,
    ),
    'desktop',
  );
  assert.equal(
    installGuide(
      'Mozilla/5.0 (Linux; Android 15; Pixel 8) AppleWebKit/537.36 Chrome/131.0 Mobile Safari/537.36',
    ),
    'chrome',
  );
  assert.equal(
    installGuide('Mozilla/5.0 (Linux; Android 15) SamsungBrowser/27.0 Mobile Safari/537.36'),
    'menu',
  );
  assert.equal(installGuide('Mozilla/5.0 (Android 15; Mobile; rv:132.0) Gecko/132.0 Firefox/132.0'), 'menu');
  assert.equal(
    installGuide('Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131.0 Safari/537.36', 5),
    'desktop',
  );
});
test('Home Screen prompt shows right after signup, cools down for a day, and hides when installed or on desktop', () => {
  const now = 10_000_000_000;
  assert.equal(shouldPromptInstall('desktop', false, true, null, now), false);
  assert.equal(shouldPromptInstall('ios27', true, true, null, now), false);
  assert.equal(shouldPromptInstall('ios27', false, true, now - 1000, now), true);
  assert.equal(shouldPromptInstall('ios27', false, false, null, 1000), true);
  assert.equal(shouldPromptInstall('ios27', false, false, now - INSTALL_COOLDOWN_MS + 1, now), false);
  assert.equal(shouldPromptInstall('ios27', false, false, now - INSTALL_COOLDOWN_MS, now), true);
});

test('a file name reads as a title and who wrote it', () => {
  const named = (name: string, title: string, creator?: string) =>
    assert.deepEqual(namedFile(name, false), creator ? { title, creator } : { title }, name);
  named(
    'Robin Wall Kimmerer - Braiding Sweetgrass_ Indigenous Wisdom, Scientific Knowledge and the Teachings of Plants (2013, Milkweed Editions) - libgen.li',
    'Braiding Sweetgrass: Indigenous Wisdom, Scientific Knowledge and the Teachings of Plants',
    'Robin Wall Kimmerer',
  );
  // One name is enough where the site always puts it first.
  named('Plato - Republic - libgen.rs', 'Republic', 'Plato');
  named('Plato - Republic', 'Plato - Republic');
  named(
    'Braiding Sweetgrass (Robin Wall Kimmerer) (z-lib.org)',
    'Braiding Sweetgrass',
    'Robin Wall Kimmerer',
  );
  named(
    'Braiding Sweetgrass (Robin Wall Kimmerer) (Z-Library)',
    'Braiding Sweetgrass',
    'Robin Wall Kimmerer',
  );
  named('Emma (Jane Austen) [zlibrary]', 'Emma', 'Jane Austen');
  named('Emma (Jane Austen) (1lib.sk, z-lib.sk)', 'Emma', 'Jane Austen');
  named('Emma - Volume 1 (z-lib.org)', 'Emma - Volume 1');
  named(
    'Braiding Sweetgrass_ Indigenous Wisdom -- Robin Wall Kimmerer -- First edition, 2013 -- 9781571313355 -- Anna_s Archive',
    'Braiding Sweetgrass: Indigenous Wisdom',
    'Robin Wall Kimmerer',
  );
  named("Emma -- Jane Austen -- Anna's Archive", 'Emma', 'Jane Austen');
  named('Emma -- Jane Austen -- Annas Archive', 'Emma', 'Jane Austen');
  named('Emma -- Anna’s Archive', 'Emma');
  named('Emma (Jane Austen) annotated (z-lib.org)', 'Emma (Jane Austen) annotated');
  named('Emma-libgen', 'Emma');
});
test('only a person is taken for the writer', () => {
  const by = (creator: string) => namedFile(creator + ' - Essays', false).creator;
  for (const person of [
    'Ursula K. Le Guin',
    'Simone de Beauvoir',
    'Terry Pratchett & Neil Gaiman',
    'Kimmerer, Robin Wall',
    'Émile Zola',
    'Ludwig van Beethoven',
    'Vincent von der Heide',
    'Maria da Silva',
    'Leonardo di Caprio',
    'Daphne du Maurier',
    'Lope del Rey',
    'Andrea della Robbia',
    'Anna den Berg',
    'Christine la Fay',
    'John le Carré',
    'Faisal bin Said',
    'Ahmad ibn Hanbal',
    'Naguib al Mahfouz',
    'Nawal el Saadawi',
    'Ortega y Gasset',
    'Marx and Engels',
  ])
    assert.equal(by(person), person);
  for (const other of [
    'Sapiens',
    'The Rest',
    'A Life',
    'An Hour',
    'Part 2',
    'Some notes',
    'Notes of Me',
    'Catch 22',
    'Catch22 Notes',
    'iPhone Notes',
    'THE REST',
  ])
    assert.equal(by(other), undefined, other);
  // The first dash parts them, and the title keeps the others.
  assert.deepEqual(namedFile('Jane Austen - Emma - Part One', false), {
    title: 'Emma - Part One',
    creator: 'Jane Austen',
  });
  // Comics are named after the series.
  assert.deepEqual(namedFile('Little Nemo - Volume 1', true), { title: 'Little Nemo - Volume 1' });
  assert.deepEqual(namedFile('Little Nemo - Volume 1 - libgen.li', true), {
    title: 'Little Nemo - Volume 1',
  });
});
test('low lines, years and what follows them are not part of a title', () => {
  const title = (name: string) => namedFile(name, true).title;
  assert.equal(title('one__piece-v01'), 'One piece v01');
  assert.equal(title('one-piece-vol-01'), 'One piece vol 01');
  assert.equal(title('One__Piece-v01'), 'One Piece-v01');
  assert.equal(title('one piece-v01'), 'one piece-v01');
  assert.equal(title(' Ender_s  Game '), 'Ender’s Game');
  assert.equal(title('a_summer_story'), 'A summer story');
  assert.equal(title('Blink_ 7 Habits_ (Notes)'), 'Blink: 7 Habits (Notes)');
  assert.equal(title('Rest_ émigré'), 'Rest: émigré');
  assert.equal(title('Saga 001 (2012) (Digital) (Zone-Empire)'), 'Saga 001');
  assert.equal(title('Saga 001 (2012)[c2c] {x}'), 'Saga 001 (2012)[c2c] {x}');
  assert.equal(title('Saga 001 (2012)[c2c]'), 'Saga 001');
  assert.equal(title('Walden  (Boston, 1854, Ticknor)'), 'Walden');
  assert.equal(title('Quixote (1605)'), 'Quixote');
  assert.equal(title('Beowulf (1405)'), 'Beowulf (1405)');
  assert.equal(title('Plain (Manga)'), 'Plain (Manga)');
  assert.equal(title('Dune (1965) again'), 'Dune (1965) again');
  assert.equal(title('(2013)'), '(2013)');
  assert.equal(title('Moby-Dick'), 'Moby-Dick');
  assert.equal(title('Inside libgen'), 'Inside libgen');
  assert.equal(title('Emma [ libgen.li ] again'), 'Emma [ libgen.li ] again');
  assert.equal(title('Emma -  libgen.li'), 'Emma');
  assert.equal(title('Emma [ libgen.li ]'), 'Emma');
  assert.equal(title('__'), 'Untitled');
});
test('what a file says about itself wins, unless a program left it there', () => {
  const known = { title: 'Known', creator: 'Someone' };
  assert.deepEqual(bookDetails(known, ' Braiding \n Sweetgrass ', ' Robin  Wall Kimmerer '), {
    title: 'Braiding Sweetgrass',
    creator: 'Robin Wall Kimmerer',
  });
  assert.deepEqual(bookDetails(known, undefined, 7), known);
  assert.deepEqual(bookDetails({ title: 'Known' }, '', ''), { title: 'Known', creator: undefined });
  for (const leftover of [
    'untitled',
    'Untitled-1',
    'UNKNOWN',
    'Unknown Author',
    'Title',
    'Document12',
    'Layout 1',
    'Author',
    'User',
    'Admin',
    'Administrator',
    'Owner',
    'Microsoft Word - Braiding Sweetgrass',
    'sweetgrass final.doc',
    'sweetgrass final.docx',
    'Sweet grass.PDF',
    'cover art.indd',
    'cover art.qxd',
    'cover art.qxp',
    'my text.rtf',
    'my text.odt',
    'my text.tex',
    'my text.dvi',
    'my text.ps',
    'my text.htm',
    'my text.html',
    'my text.txt',
    'my text.epub',
    'my text.cbz',
    'my text.cbr',
    'WWW.example.com for books',
    'braiding_sweetgrass',
    'C:\\books\\sweetgrass',
    'https://example.com/sweetgrass',
    '978-1571313355',
    '1571313355',
    ' - ',
    '???',
  ])
    assert.deepEqual(bookDetails(known, leftover, leftover), known, leftover);
  for (const title of [
    'Unknown Pleasures',
    'The Unknown',
    'My Microsoft Word - Notes',
    'Microsoft',
    'The pdf reader',
    'A.pdf story',
    'Dotdoc',
    'Notes on www.example.com',
    'Snake_case in Practice',
    'On snake_case',
    '1984',
    'Year 1571313355',
    '1571313355 and on',
    '猫',
    '¿Qué?',
  ])
    assert.equal(bookDetails(known, title, title).title, title);
  // One word in small letters is a computer's name for someone.
  for (const [creator, wanted] of [
    ['jsmith2', 'Someone'],
    ['j.smith@example.com', 'Someone'],
    ['bell hooks', 'bell hooks'],
    ['Plato', 'Plato'],
    ['eE', 'eE'],
  ])
    assert.equal(bookDetails(known, 'Emma', creator).creator, wanted);
  const from = (title: string) => bookDetails(known, title, '').title;
  assert.equal(from('The Project Gutenberg eBook #33283: Calculus Made Easy'), 'Calculus Made Easy');
  assert.equal(from('The Project Gutenberg EBook of Emma'), 'Emma');
  assert.equal(from('On The Project Gutenberg eBook of Emma'), 'On The Project Gutenberg eBook of Emma');
});
test('a comic is called by its series and number, or by its own title', () => {
  assert.equal(comicTitle('Saga', '1', 'Chapter One'), 'Saga #1');
  assert.equal(comicTitle('Saga', undefined, 'Chapter One'), 'Saga: Chapter One');
  assert.equal(comicTitle('Saga', '1'), 'Saga #1');
  assert.equal(comicTitle('Saga'), 'Saga');
  assert.equal(comicTitle('Saga', '1', 'Saga, Volume One'), 'Saga, Volume One');
  assert.equal(comicTitle(undefined, '1', 'Chapter One'), 'Chapter One');
  assert.equal(comicTitle(), undefined);
});

const span = (kind: Span['kind'], start: number, end = start): Span => ({ kind, start, end });
const work = (more: Partial<Work> = {}): Work => ({
  provider: 'metron',
  externalId: '1',
  formatFamily: 'manga',
  title: 'Harbour',
  creators: [],
  alreadyOwned: false,
  onTheWay: false,
  credits: [],
  ...more,
});
const unit = (at: Span, more: Partial<Unit> = {}): Unit => ({
  span: at,
  alreadyOwned: false,
  onTheWay: false,
  ...more,
});

test('a part of a series is named the way its cover names it', () => {
  assert.deepEqual(
    [
      span('volume', 1),
      span('volume', 1, 3),
      span('issue', 12),
      span('issue', 1, 6),
      span('chapter', 10.5),
      span('chapter', 1, 8),
      span('book', 1),
    ].map(unitName),
    ['Vol. 1', 'Vol. 1 to 3', 'Issue #12', 'Issues #1 to 6', 'Chapter 10.5', 'Chapters 1 to 8', 'Book'],
  );
});
test('a work is told apart by its year, kind, state and length', () => {
  const facts = (more: Partial<Work>) => workFacts(work(more));
  assert.deepEqual(facts({ firstYear: 2021, status: 'ongoing', latestUnit: 42 }), [
    '2021 · Manga',
    'Ongoing · 42\u00a0volumes',
  ]);
  assert.deepEqual(facts({ status: 'completed', latestUnit: 1 }), ['Manga', 'Complete · 1\u00a0volume']);
  assert.deepEqual(facts({ status: 'hiatus' }), ['Manga', 'On hiatus']);
  assert.deepEqual(facts({ status: 'unknown', latestUnit: null, firstYear: null }), ['Manga']);
  assert.deepEqual(facts({ formatFamily: 'webtoon', latestUnit: 179 }), ['Webtoon', '179\u00a0chapters']);
  for (const latestUnit of [1, 9]) {
    assert.deepEqual(facts({ formatFamily: 'comic', latestUnit, unitCount: 3 }), ['Comic', '3\u00a0issues']);
  }
  assert.deepEqual(facts({ formatFamily: 'comic', latestUnit: 0, unitCount: 1 }), ['Comic', '1\u00a0issue']);
  assert.deepEqual(facts({ latestUnit: 4, unitCount: 2 }), ['Manga', '2\u00a0volumes']);
  assert.deepEqual(facts({ latestUnit: 4, unitCount: null }), ['Manga', '4\u00a0volumes']);
  assert.deepEqual(facts({ formatFamily: 'comic', latestUnit: 2 }), ['Comic']);
  // A collected comic counts what the catalogue says its numbers are, and names who published it.
  assert.deepEqual(
    facts({
      formatFamily: 'comic',
      firstYear: 2025,
      unitKind: 'volume',
      latestUnit: 3,
      unitCount: 3,
      publisher: 'DC Comics · Trade Paperback',
    }),
    ['2025 · Comic · DC Comics · Trade Paperback', '3\u00a0volumes'],
  );
  assert.deepEqual(
    facts({
      formatFamily: 'comic',
      firstYear: 2024,
      unitKind: 'issue',
      latestUnit: 25,
      unitCount: 25,
      publisher: 'DC Comics',
    }),
    ['2024 · Comic · DC Comics', '25\u00a0issues'],
  );
  assert.deepEqual(facts({ unitKind: 'chapter', latestUnit: 1, publisher: null }), [
    'Manga',
    '1\u00a0chapter',
  ]);
  assert.deepEqual(facts({ unitKind: null, latestUnit: 4 }), ['Manga', '4\u00a0volumes']);
  // Every book is complete, and there is one of it.
  assert.deepEqual(facts({ formatFamily: 'book', firstYear: 1851, status: 'completed', latestUnit: 3 }), [
    '1851 · Book',
  ]);
  assert.deepEqual(facts({ formatFamily: 'book', firstYear: 1851, unitKind: 'book', publisher: 'Harper' }), [
    '1851 · Book · Harper',
  ]);
});
test('a catalogue is named with everyone it credits', () => {
  const url = 'https://example.org/1';
  const names = (provider: string) => creditsOf(work({ provider, attributionUrl: url })).map((c) => c.name);
  assert.deepEqual(
    ['open_library', 'hardcover', 'mangaupdates', 'metron', 'comic_vine', 'gcd', 'later'].flatMap(names),
    [
      'Open Library',
      'Hardcover',
      'MangaUpdates',
      'Metron',
      'Comic Vine',
      'Grand Comics Database',
      'Catalogue',
    ],
  );
  const other = { name: 'Original catalogue', url: 'https://example.org/2' };
  assert.deepEqual(creditsOf(work({ attributionUrl: url, credits: [other] })), [
    { name: 'Metron', url },
    other,
  ]);
  assert.deepEqual(creditsOf(work({ credits: [other] })), [other]);
});
test('a catalogue that names itself, or gives one page twice, is thanked once', () => {
  const series = 'https://www.comics.org/series/1/';
  const home = { name: 'Grand Comics Database', url: 'https://www.comics.org/' };
  const gcd = (credits: Work['credits']) =>
    creditsOf(work({ provider: 'gcd', attributionUrl: series, credits }));
  // Its own name again, however it is written: the page of the record is the one kept.
  assert.deepEqual(gcd([home]), [{ name: 'Grand Comics Database', url: series }]);
  assert.deepEqual(gcd([{ ...home, name: ' grand comics-database ' }]), [
    { name: 'Grand Comics Database', url: series },
  ]);
  // The same page under another name, with or without its last stroke and in either case.
  for (const url of [series, 'https://www.comics.org/series/1', 'HTTPS://WWW.COMICS.ORG/series/1//'])
    assert.deepEqual(gcd([{ name: 'GCD', url }]), [{ name: 'Grand Comics Database', url: series }]);
  // Another page of the same site, under another name, is someone else to thank.
  const other = { name: 'Indexers', url: 'https://www.comics.org/series/12/' };
  const partner = { name: 'Lambiek', url: 'https://www.lambiek.net/' };
  assert.deepEqual(
    gcd([home, other, partner, { ...partner }, { name: 'Comiclopedia', url: 'https://www.lambiek.net' }]),
    [{ name: 'Grand Comics Database', url: series }, other, partner],
  );
  // Without a page of its own, the ones it names are still told apart from each other.
  assert.deepEqual(creditsOf(work({ credits: [partner, other, partner] })), [partner, other]);
});
test('the order of the server stands, each work is there once and distinct runs stay separate', () => {
  const at = (title: string, more: Partial<Work> = {}) =>
    work({ title, creators: ['Mio Arai'], firstYear: 2019, coverUrl: null, ...more });
  const art = { coverUrl: '/a.jpg' };
  const names = (works: Work[]) => tidied(works).map((w) => w.title);
  // Server rank order is preserved even when an earlier exact match lacks artwork.
  assert.deepEqual(
    names([
      at('Bare'),
      at('Second', { ...art, formatFamily: 'manga' }),
      at('Third', art),
      at('Gone', { ...art, coverPresent: false }),
      at('Fourth', { ...art, coverPresent: true, formatFamily: 'manga' }),
    ]),
    ['Bare', 'Second', 'Third', 'Gone', 'Fourth'],
  );
  // Distinct server work keys and distinct same-year publishers stay separately selectable.
  assert.equal(
    tidied([
      at('Tide', { formatFamily: 'comic', creators: [], firstYear: 2024, workKey: 'cw_1', publisher: 'DC' }),
      at('Tide', { formatFamily: 'comic', creators: [], firstYear: 2024, workKey: 'cw_2', publisher: 'Image' }),
    ]).length,
    2,
  );
  assert.equal(
    tidied([
      at('Tide', { formatFamily: 'comic', creators: [], firstYear: 2024, publisher: 'DC' }),
      at('Tide', { formatFamily: 'comic', creators: [], firstYear: 2024, publisher: 'Image' }),
    ]).length,
    2,
  );
  // Duplicate rows sharing the same server workKey merge and keep cover/ownership state.
  const [mergedKey] = tidied([
    at('Saga', { workKey: 'cw_9', coverUrl: null }),
    at('Saga', { workKey: 'cw_9', ...art, coverPresent: true, alreadyOwned: true }),
  ]);
  assert.equal(mergedKey.coverUrl, '/a.jpg');
  assert.equal(mergedKey.alreadyOwned, true);
  // A server workKey never collides with a keyless fallback key, and empty/omitted publishers match.
  assert.equal(
    tidied([
      at('Cat', { workKey: 'manga|cat|by mio arai|' }),
      at('Cat', { publisher: '' }),
    ]).length,
    2,
  );
  assert.equal(tidied([at('Cat', { publisher: '' }), at('Cat')]).length, 1);
  // The same work twice is one row, in the better place, and keeps all that is known about it.
  const [one, ...rest] = tidied([
    at('Harbour Cat', { externalId: 'first' }),
    at('HARBOUR, cat!', { externalId: 'second', ...art, coverPresent: true, alreadyOwned: true }),
    at('Harbour Cat', { externalId: 'third', coverUrl: '/b.jpg', onTheWay: true }),
  ]);
  assert.deepEqual(rest, []);
  assert.deepEqual(
    [one.externalId, one.title, one.coverUrl, one.coverPresent, one.alreadyOwned, one.onTheWay],
    ['first', 'Harbour Cat', '/a.jpg', true, true, true],
  );
  const [kept] = tidied([
    at('Cat', { alreadyOwned: true, onTheWay: true, coverUrl: '/a.jpg' }),
    at('Cat', { coverUrl: null, coverPresent: false }),
  ]);
  assert.deepEqual(
    [kept.coverUrl, kept.coverPresent, kept.alreadyOwned, kept.onTheWay],
    ['/a.jpg', undefined, true, true],
  );
  const [bare] = tidied([at('Cat', { coverUrl: '/x.jpg', coverPresent: false }), at('Cat')]);
  assert.deepEqual([bare.coverUrl, bare.alreadyOwned, bare.onTheWay], ['/x.jpg', false, false]);
  // Another maker, another format or a title of signs alone is another work.
  assert.equal(tidied([at('Cat'), at('Cat', { creators: ['Ada'] })]).length, 2);
  assert.equal(tidied([at('Cat'), at('Cat', { formatFamily: 'webtoon' })]).length, 2);
  assert.equal(tidied([at('!!!'), at('???')]).length, 2);
  // Runs of a comic with nobody named differ by year. With one maker, the year says nothing.
  const run = (year: number, creators: string[] = []) => at('Low Orbit', { creators, firstYear: year });
  assert.equal(tidied([run(1977), run(2016)]).length, 2);
  assert.equal(tidied([run(1977), run(1977)]).length, 1);
  assert.equal(tidied([run(1977, ['Ada']), run(2016, ['Ada', 'Lee'])]).length, 1);
  assert.equal(tidied([run(1977, ['1977']), run(1977)]).length, 2);
  // An accent does not make another title, and a number in one is not mistaken for a year.
  assert.equal(tidied([at('Pok\u00e9mon'), at('Pokemon')]).length, 1);
  const nameless = { creators: [] };
  assert.equal(
    tidied([at('Sea1', { ...nameless, firstYear: 999 }), at('Sea', { ...nameless, firstYear: 1999 })]).length,
    2,
  );
  assert.deepEqual(tidied([]), []);
});
test('a lookup that failed names the format that was asked for', () => {
  assert.deepEqual((['', 'book', 'manga', 'webtoon', 'comic'] as const).map(lookupFailed), [
    'Could not search right now.',
    'Could not look up books.',
    'Could not look up manga.',
    'Could not look up webtoons.',
    'Could not look up comics.',
  ]);
  assert.equal(unanswered({}, ''), false);
  assert.equal(unanswered({ partial: true }, 'comic'), true);
  assert.equal(unanswered({ partial: true, failedFamilies: [] }, ''), true);
  assert.equal(unanswered({ partial: true, failedFamilies: ['comic'] }, ''), true);
  assert.equal(unanswered({ failedFamilies: ['comic'] }, 'comic'), true);
  assert.equal(unanswered({ partial: true, failedFamilies: ['comic'] }, 'book'), false);
});
test('a single book is found on the shelf by its title and who wrote it', () => {
  const book = work({ formatFamily: 'book', title: 'Moby Dick', creators: ['Herman Melville', 'B'] });
  const epub = { format: 'epub' as const, title: 'Moby-Dick', creator: 'herman melville' };
  assert.equal(onShelf(book, [epub]), epub);
  const pdf = { ...epub, format: 'pdf' as const, creator: undefined };
  assert.equal(onShelf(book, [{ ...epub, creator: 'Someone Else' }, pdf]), pdf);
  assert.equal(onShelf({ ...book, creators: [] }, [epub]), epub);
  assert.equal(onShelf(book, [{ ...epub, creator: 'Someone Else' }]), undefined);
  assert.equal(onShelf(book, [{ ...epub, title: 'Typee' }]), undefined);
  assert.equal(onShelf(book, [{ ...epub, format: 'comic' }]), undefined);
  assert.equal(onShelf({ ...book, formatFamily: 'comic' }, [epub]), undefined);
});
test('a description loses its marks, its links and what follows the line', () => {
  assert.deepEqual(
    paragraphs(
      '\n **At** sea, by [Ada](https://example.org/a) and [Lee][1].\n\n  She stays [sic].\n[1]: https://example.org/b\n----\nAlso in:\n- [More](https://example.org)',
    ),
    ['At sea, by Ada and Lee.', 'She stays [sic].'],
  );
  assert.deepEqual(paragraphs('  ===  \nAfter the line'), ['After the line']);
  assert.deepEqual(paragraphs('One -- two\nthree --- four'), ['One -- two', 'three --- four']);
  assert.deepEqual(paragraphs('He waited ---\n--- and she came'), ['He waited ---', '--- and she came']);
  assert.deepEqual(paragraphs(' \n----\nThe story'), ['The story']);
  assert.deepEqual(paragraphs('See [1]: this'), ['See [1]: this']);
  assert.deepEqual(paragraphs('By [Ada][12]\n[12]: https://example.org'), ['By Ada']);
  assert.deepEqual(paragraphs(' \n '), []);
});
test('every part is listed once, in order, with volumes, issues and chapters apart', () => {
  const listed = [
    unit(span('chapter', 1)),
    unit(span('issue', 2)),
    unit(span('issue', 1)),
    unit(span('volume', 2), { editionId: 'preferred' }),
    unit(span('volume', 2), { editionId: 'fallback' }),
    unit(span('volume', 4)),
    unit(span('volume', 4, 6)),
    unit(span('volume', 1, 3)),
    unit(span('volume', 1), { editionId: 'plain' }),
    unit(span('volume', 1), { editionId: 'named', title: 'Low Tide' }),
    unit(span('volume', 1), { editionId: 'later', title: 'Another' }),
  ];
  const parts = partsOf(listed);
  assert.deepEqual(
    parts.map((part) => part.map((u) => unitName(u.span))),
    [['Vol. 1 to 3', 'Vol. 1', 'Vol. 2', 'Vol. 4 to 6', 'Vol. 4'], ['Issue #1', 'Issue #2'], ['Chapter 1']],
  );
  assert.equal(parts[0][1].editionId, 'named');
  assert.equal(parts[0][2].editionId, 'preferred');
  assert.deepEqual(partsOf([]), []);
});
test('a part bound in two ways keeps what is here or coming of either', () => {
  const one = (more: Partial<Unit>) => unit(span('volume', 1), more);
  const only = (...units: Unit[]) => {
    const [[part], ...none] = partsOf(units);
    assert.deepEqual(none, []);
    return part;
  };
  const paper = one({ editionId: 'paper' }),
    held = { label: 'volume 1 to 3', editionId: 'shelf' };
  const cloth = one({
    editionId: 'cloth',
    title: 'Low Tide',
    alreadyOwned: true,
    onTheWay: true,
    ownedEditionId: 'mine',
    containedIn: held,
    activeRequestId: 'r1',
  });
  for (const units of [
    [paper, cloth],
    [cloth, paper],
  ])
    assert.deepEqual(only(...units), cloth);
  // The state comes over when the part without a title has it, and the title still wins.
  const named = one({ editionId: 'cloth', title: 'Low Tide' });
  const busy = { ...cloth, editionId: 'paper', title: null };
  for (const units of [
    [named, busy],
    [busy, named],
  ]) {
    assert.deepEqual(only(...units), cloth);
    assert.equal(unitState(only(...units)), 'owned');
  }
  assert.equal(unitState(only(paper, one({ activeRequestId: 'r1' }))), 'coming');
  const plain = only(paper, one({}));
  assert.deepEqual(
    [plain.editionId, plain.alreadyOwned, plain.onTheWay, unitState(plain)],
    ['paper', false, false, 'missing'],
  );
  // Of two with a title or two without, the first is the one that is asked for.
  assert.equal(only(named, one({ editionId: 'late', title: 'Other' })).editionId, 'cloth');
  // Its own word goes before the other's.
  const mine = { ownedEditionId: 'a', activeRequestId: 'b', containedIn: { ...held, editionId: 'c' } };
  const part = only(one({ ...mine }), cloth.title ? { ...cloth, title: null } : cloth);
  assert.deepEqual([part.ownedEditionId, part.activeRequestId, part.containedIn?.editionId], ['a', 'b', 'c']);
});
test('a long series opens at the first part that is missing', () => {
  const run = (count: number, here = 0, coming = 0) =>
    Array.from({ length: count }, (_, i) =>
      unit(span('issue', i + 1), { alreadyOwned: i < here, onTheWay: i >= here && i < here + coming }),
    );
  const short = run(30);
  assert.deepEqual(stretches(short), { names: [''], parts: [short], opening: 0 });
  const long = stretches(run(51, 20, 5));
  assert.deepEqual(long.names, ['1 to 25', '26 to 50', '51']);
  assert.deepEqual(
    long.parts.map((part) => part.length),
    [25, 25, 1],
  );
  assert.equal(long.opening, 1);
  assert.equal(stretches(run(51)).opening, 0);
  assert.equal(stretches(run(51, 30)).opening, 1);
  assert.equal(stretches(run(31, 31)).opening, 0);
  assert.equal(stretches(run(50)).parts.length, 2);
});
test('a part has a title of its own only when it says something new', () => {
  const own = (title: string | null | undefined) => ownTitle(unit(span('issue', 1), { title }), 'Low Orbit');
  for (const title of [
    'Low Orbit 1',
    'Low Orbit (2016) #1',
    'LOW ORBIT Volume 12',
    'Low Orbit, Vol. 2',
    'Low Orbit Issue 3',
    'Low Orbit Chapter 4',
    null,
    undefined,
  ])
    assert.equal(own(title), '');
  for (const title of ['Low Orbit: Issues', 'The Long Way Down', 'Volumes']) assert.equal(own(title), title);
});
test('a collection on its way brings the parts inside it', () => {
  const collection = span('volume', 1, 3);
  assert.deepEqual(
    [span('volume', 1), span('volume', 3), span('volume', 1, 3), span('volume', 2, 4), span('volume', 0)]
      .concat(span('chapter', 2))
      .map((part) => brings(collection, part)),
    [true, true, true, false, false, false],
  );
});
test('following says what will come, and who decides', () => {
  for (const unit of ['volume', 'issue'] as const) {
    for (const asks of [false, true]) {
      const verb = asks ? 'Asks for' : 'Gets';
      assert.equal(
        followWords('pilot_rolling', 'comic', asks, unit),
        `${verb} the first ${unit}, then the next one when you are past halfway.`,
      );
      assert.equal(followWords('all_released', 'comic', asks, unit), `${verb} every ${unit} that is out.`);
      assert.equal(
        followWords('ongoing_only', 'comic', asks, unit),
        `${verb} only the ${unit}s that come out from now on.`,
      );
    }
  }
  assert.equal(followWords('all_released', 'comic', false, null), 'Gets every issue that is out.');
  assert.equal(
    followWords('pilot_rolling', 'manga', false),
    'Gets the first volume, then the next one when you are past halfway.',
  );
  assert.equal(followWords('all_released', 'webtoon', true), 'Asks for every chapter that is out.');
  assert.equal(
    followWords('ongoing_only', 'comic', false),
    'Gets only the issues that come out from now on.',
  );
  assert.equal(followWords('ongoing_only', 'book', false), 'Gets only the books that come out from now on.');
  assert.deepEqual(POLICIES, [
    ['pilot_rolling', 'As you read', 'One ahead as you read'],
    ['all_released', 'All released', 'Every release'],
    ['ongoing_only', 'New only', 'New releases only'],
  ]);
});
test('requests are sorted by what they still need, and old ones leave', () => {
  const now = 100 * 86_400_000,
    day = 86_400_000;
  const request = (id: string, more: Partial<Arrival> = {}): Arrival => ({
    id,
    workId: 'w',
    title: 'Harbour',
    formatFamily: 'manga',
    span: span('volume', 1),
    stage: 'Looking for a copy',
    updatedAt: now - 30 * day,
    canCancel: true,
    ...more,
  });
  const ready = { editionId: 'e', stage: 'Ready to read', canCancel: false };
  const all = [
    request('ask', { canApprove: true, stage: 'Requested', accountId: 'friend' }),
    request('mine', { canApprove: false, accountId: 'me' }),
    request('checking', { canCancel: false, stage: 'Checking file', editionId: null }),
    request('ready', { ...ready, updatedAt: now - 13 * day }),
    request('opened', { ...ready, editionId: 'read', updatedAt: now }),
    request('old', { ...ready, updatedAt: now - 14 * day }),
    request('cancelled', { stage: 'Cancelled', updatedAt: now }),
    request('own', { canApprove: true, stage: 'Requested', accountId: 'me' }),
  ];
  const ids = (list: Arrival[]) => list.map((r) => r.id);
  const { asking, coming, earlier } = arrange(all, now);
  assert.deepEqual(ids(asking), ['ask', 'own']);
  assert.deepEqual(ids(coming), ['mine', 'checking']);
  assert.deepEqual(ids(earlier), ['ready', 'opened', 'cancelled']);
  assert.deepEqual(ids(expected(all, 'me', (id) => id === 'read', now)), [
    'ready',
    'own',
    'mine',
    'checking',
  ]);
});

test('one chosen word is told from a passage, whatever surrounds it', () => {
  for (const [text, word] of [
    ['whale', 'whale'],
    [' \u201cwhale,\u201d ', 'whale'],
    ['(\u2026whale!?)', 'whale'],
    ["o'er", "o'er"],
    ['fo\u2019c\u2019sle', 'fo\u2019c\u2019sle'],
    ['whale-line', 'whale-line'],
    ['cafe\u0301', 'cafe\u0301'],
    ['the whale', undefined],
    ['whale-', 'whale'],
    ['a--b', undefined],
    ['1851', undefined],
    ['w4', undefined],
    ['4w', undefined],
    ['\u732b', undefined],
    ['...', undefined],
    ['', undefined],
  ] as const)
    assert.equal(oneWord(text), word, text);
  assert.deepEqual(['Queequeg', '\u00c9mile', 'whale', 'mcDuff'].map(isName), [true, true, false, false]);
});
test('a note knows what it is about', () => {
  const anchor = { format: 'epub', editionHash: 'h' } as const;
  const normRect = { x: 0, y: 0, w: 1, h: 1 };
  for (const [extra, subject] of [
    [{ quote: 'whale' }, 'word'],
    [{ quote: 'the whale', normRect }, 'passage'],
    [{ normRect, pageIndex: 0 }, 'panel'],
    [{ pageIndex: 0 }, 'page'],
    [{ locator: 'epubcfi(/6/4)' }, 'page'],
    [{}, 'book'],
  ] as const)
    assert.equal(subjectOf({ ...anchor, ...extra }), subject);
});
test('each kind of place has its own openers, task and line to write on', () => {
  const subjects: Subject[] = ['word', 'passage', 'panel', 'page', 'book'];
  assert.deepEqual([SO_FAR, MEANT], ['The story so far', 'What does it mean here?']);
  assert.deepEqual(
    subjects.map((subject) => openers(subject, false)),
    [
      ['What does it mean here?'],
      ['What does this mean?', 'Why does it matter here?'],
      ['What does this mean?', 'Why does it matter here?'],
      ['What is happening here?'],
      ['The story so far', 'Who is who so far?'],
    ],
  );
  const pictures = ['What does this say?', 'What is happening here?'];
  assert.deepEqual(
    subjects.map((subject) => openers(subject, true)),
    [pictures, pictures, pictures, pictures, ['The story so far', 'Who is who so far?']],
  );
  assert.deepEqual(
    subjects.map((subject) => taskOf(subject, 'Why?')),
    ['define_here', 'explain', 'discuss', 'discuss', 'discuss'],
  );
  assert.equal(taskOf('book', SO_FAR), 'story_so_far');
  assert.equal(taskOf('panel', 'What does this say?'), 'read_text');
  assert.deepEqual(
    subjects.map((subject) => writingLine(subject, true)),
    ['this word', 'this passage', 'this panel', 'this page', 'the book'].map(
      (about) => `Ask about ${about}, or write a note`,
    ),
  );
  assert.equal(writingLine('book', false), 'Write a note');
  assert.equal(writingLine('part', true), 'Ask about this part, or write a note');
  assert.deepEqual([isNote({ answer: '' }), isNote({ answer: 'Yes.' })], [true, false]);
});
test('a held finger finds the smallest panel under it, only when the panels are sure', () => {
  const page = { x: 0, y: 0, w: 1, h: 1 },
    wide = { x: 0.1, y: 0.2, w: 0.6, h: 0.2 },
    tall = { x: 0.2, y: 0.1, w: 0.1, h: 0.8 };
  const sure = { boxes: [page, wide, tall], confidence: 0.75 };
  assert.equal(panelAt(null, 0.25, 0.3), undefined);
  assert.equal(panelAt({ ...sure, confidence: 0.74 }, 0.25, 0.3), undefined);
  assert.equal(panelAt(sure, 0.25, 0.3), tall);
  assert.equal(panelAt({ boxes: [tall, wide, page], confidence: 1 }, 0.5, 0.3), wide);
  assert.equal(panelAt(sure, 0.9, 0.9), page);
  const alone = { boxes: [{ x: 0.25, y: 0.25, w: 0.25, h: 0.5 }], confidence: 1 };
  for (const [x, y] of [
    [0.25, 0.25],
    [0.5, 0.75],
  ])
    assert.equal(panelAt(alone, x, y), alone.boxes[0]);
  for (const [x, y] of [
    [0.24, 0.5],
    [0.51, 0.5],
    [0.3, 0.24],
    [0.3, 0.76],
  ])
    assert.equal(panelAt(alone, x, y), undefined);
});
const near = (actual: object, wanted: object) => {
  const round = (box: object) => Object.entries(box).map(([side, value]) => [side, +value.toFixed(6)]);
  assert.deepEqual(round(actual), round(wanted));
};
test('a frame without panels surrounds the finger and stays on the page', () => {
  near(regionAround(0.5, 0.5), { x: 0.2, y: 0.35, w: 0.6, h: 0.3 });
  near(regionAround(0, 0), { x: 0, y: 0, w: 0.6, h: 0.3 });
  near(regionAround(1, 1), { x: 0.4, y: 0.7, w: 0.6, h: 0.3 });
  near(regionAround(0.5, 0.5, 0.2, 0.1), { x: 0.4, y: 0.45, w: 0.2, h: 0.1 });
});
test('one corner moves, the one across from it stays, and the frame never closes', () => {
  const box = { x: 0.2, y: 0.3, w: 0.4, h: 0.4 };
  const least = [0.1, 0.05];
  near(moveCorner(box, 'nw', 0.3, 0.4, least), { x: 0.3, y: 0.4, w: 0.3, h: 0.3 });
  near(moveCorner(box, 'ne', 0.7, 0.2, least), { x: 0.2, y: 0.2, w: 0.5, h: 0.5 });
  near(moveCorner(box, 'sw', 0.1, 0.8, least), { x: 0.1, y: 0.3, w: 0.5, h: 0.5 });
  near(moveCorner(box, 'se', 0.5, 0.6, least), { x: 0.2, y: 0.3, w: 0.3, h: 0.3 });
  near(moveCorner(box, 'nw', 1, 1, least), { x: 0.5, y: 0.65, w: 0.1, h: 0.05 });
  near(moveCorner(box, 'se', 0, 0, least), { x: 0.2, y: 0.3, w: 0.1, h: 0.05 });
  near(moveCorner(box, 'nw', -1, -1, least), { x: 0, y: 0, w: 0.6, h: 0.7 });
  near(moveCorner(box, 'se', 2, 2, least), { x: 0.2, y: 0.3, w: 0.8, h: 0.7 });
});
test('two frames around the same thing are one', () => {
  const box = { x: 0.2, y: 0.3, w: 0.4, h: 0.4 };
  assert.equal(sameBox(box, { x: 0.21, y: 0.29, w: 0.41, h: 0.39 }), true);
  for (const side of ['x', 'y', 'w', 'h'] as const) {
    assert.equal(sameBox({ ...box, [side]: 0 }, { ...box, [side]: 0.02 }), false);
    assert.equal(sameBox({ ...box, [side]: 0.02 }, { ...box, [side]: 0 }), false);
  }
});
test('the pages an answer may name become links, and the rest of them follow', () => {
  const link = (page: number, words: string) => `[${words}|${page}]`;
  assert.deepEqual(linkPages(['He boards on p. 11.', 'See page 12, P.13 and page 99.'], [11, 12, 13], link), [
    'He boards on [p. 11|11].',
    'See [page 12|12], [P.13|13] and page 99.',
  ]);
  assert.deepEqual(linkPages(['First.', 'He boards.'], [11, 12, 11], link), [
    'First.',
    'He boards. [p. 11|11] [p. 12|12]',
  ]);
  assert.deepEqual(linkPages(['On p. 11.'], [11, 12], link), ['On [p. 11|11]. [p. 12|12]']);
  assert.deepEqual(linkPages(['No step 11, no homepage 11, no p. 111.'], [], link), [
    'No step 11, no homepage 11, no p. 111.',
  ]);
  assert.deepEqual(linkPages(['The homepage 11 and p. 11b.'], [11], link), [
    'The homepage 11 and p. 11b. [p. 11|11]',
  ]);
});
test('places in a book follow each other by the steps that lead to them', () => {
  const places = [
    'epubcfi(/6/4)',
    'epubcfi(/6/4!/4/2)',
    'epubcfi(/6/4!/4/10)',
    'epubcfi(/6/4!/4/10/1:3)',
    'epubcfi(/6/10!/4/2)',
  ];
  assert.deepEqual([...places].reverse().sort(comparePlaces), places);
  for (const [i, place] of places.entries()) {
    assert.equal(comparePlaces(place, place), 0);
    if (i) assert(comparePlaces(places[i - 1], place) < 0 && comparePlaces(place, places[i - 1]) > 0);
  }
  assert(comparePlaces('', 'epubcfi(/6)') < 0);
  // The first step decides, however long the rest is.
  assert(comparePlaces('epubcfi(/2/4/6)', 'epubcfi(/4)') < 0);
  assert(comparePlaces('epubcfi(/0)', '') > 0);
});

const arrival = (more: Partial<Arrival>): Arrival => ({
  id: 'r1',
  workId: 'w1',
  title: 'Cat',
  formatFamily: 'manga',
  span: span('volume', 1),
  stage: 'Queued',
  updatedAt: 0,
  canCancel: true,
  ...more,
});
test('a copy can be had, is the one here, or says why not', () => {
  const none = { state: 'open', why: '' };
  assert.deepEqual(releaseState({}), none);
  assert.deepEqual(releaseState({ eligible: true, blocked: false, reason: 'Fine' }), none);
  // The copy that is here is never called unfit, whatever was found out about it since.
  assert.deepEqual(releaseState({ current: true, eligible: false, blocked: true, rejectReason: 'Old' }), {
    state: 'current',
    why: '',
  });
  const why = (more: object) => {
    const { state, why } = releaseState(more);
    assert.equal(state, 'refused');
    return why;
  };
  assert.equal(why({ eligible: false, reason: 'Wrong language', rejectReason: 'Other' }), 'Wrong language');
  assert.equal(why({ eligible: false, reason: '', rejectReason: 'Too small' }), 'Too small');
  assert.equal(why({ eligible: false }), 'Not a match for this book');
  assert.equal(why({ blocked: true, eligible: true }), 'Did not work before');
});
test('a request that stands still says why, and one that moves does not repeat itself', () => {
  const why = (more: Partial<Arrival>) =>
    reasonOf(arrival({ stage: 'Needs attention', reason: ' No copy in English yet. ', ...more }));
  assert.equal(why({}), 'No copy in English yet.');
  assert.equal(why({ stage: 'Cancelled' }), '');
  assert.equal(why({ editionId: 'here' }), '');
  assert.equal(why({ reason: 'needs attention.' }), '');
  assert.equal(why({ reason: null }), '');
  assert.equal(why({ reason: undefined }), '');
});
test('words are never cut in the middle', () => {
  assert.equal(clipped('  Call me \n Ishmael. ', 40), 'Call me Ishmael.');
  assert.equal(clipped('Call me Ishmael.', 16), 'Call me Ishmael.');
  assert.equal(clipped('Call me Ishmael.', 15), 'Call me…');
  assert.equal(clipped('Call me Ishmael.', 7), 'Call me…');
  assert.equal(clipped('Call me Ishmael.', 6), 'Call…');
  // The stop a line is cut at goes, one inside it stays.
  assert.equal(clipped('Mr. B. left. Then more', 13), 'Mr. B. left…');
  assert.equal(clipped('One, two,; : three', 13), 'One, two…');
  assert.equal(clipped('吾輩は猫である', 3), '吾輩は…');
  assert.equal(clipped('A whale', 3), 'A…');
  const text = 'Some years ago, never mind how long precisely, having little money';
  const find = (word: string, before?: number, after?: number) => {
    const from = text.indexOf(word);
    return around(text, from, from + word.length, before, after);
  };
  assert.deepEqual(find('mind', 9, 8), { before: '…never ', match: 'mind', after: ' how…' });
  assert.deepEqual(find('mind', 6, 9), { before: '…never ', match: 'mind', after: ' how long…' });
  assert.deepEqual(find('mind', 5, 10), { before: '…', match: 'mind', after: ' how long…' });
  assert.deepEqual(find('mind', 9, 2), { before: '…never ', match: 'mind', after: '…' });
  assert.deepEqual(find(' long', 2, 0), { before: '…', match: ' long', after: '…' });
  assert.deepEqual(find('Some', 4, 6), { before: '', match: 'Some', after: ' years…' });
  assert.deepEqual(find('money', 7, 3), { before: '…little ', match: 'money', after: '' });
  assert.deepEqual(find('mind'), {
    before: 'Some years ago, never ',
    match: 'mind',
    after: ' how long precisely, having little money',
  });
  // Where words are not set apart, there is nothing to stop at.
  assert.deepEqual(around('吾輩は猫である。名前はまだ無い', 8, 10, 3, 2), {
    before: '…ある。',
    match: '名前',
    after: 'はま…',
  });
  // A match inside a word keeps the rest of that word.
  assert.deepEqual(around('one twothree four', 7, 9, 2, 5), { before: '…wo', match: 'th', after: 'ree…' });
  const long = 'word '.repeat(40);
  const { before, after } = around(long, 100, 104);
  assert.equal(before.length, 41);
  assert.equal(after.length, 61);
});
test('a bookmark is told apart by its page, its chapter and its first words', () => {
  assert.equal(
    markName('Page 12', 'Letter 4', 'So strange an accident has happened to us that I cannot forbear'),
    'Page 12 · Letter 4 · So strange an accident has happened to us that I…',
  );
  assert.equal(markName('Page 12'), 'Page 12');
  // What a chapter is called is said once, however the page writes it.
  assert.equal(
    markName('Page 3', 'Letter I', ' LETTER  I  To Mrs. Saville'),
    'Page 3 · Letter I · To Mrs. Saville',
  );
  assert.equal(markName('Page 3', 'Letter I', 'To Letter I'), 'Page 3 · Letter I · To Letter I');
  assert.equal(markName('Page 3', undefined, 'To Mrs. Saville'), 'Page 3 · To Mrs. Saville');
  assert.equal(markName('Page 12', 'Page two', ' '), 'Page 12 · Page two');
});
test('a PDF opens where its story starts', () => {
  const full = 'It was a dark night at sea. '.repeat(15);
  const line = (title: string, page: number) => ({ title, page });
  // The outline knows best, past everything in front.
  const front = [
    'Cover',
    'Front cover',
    'Back Cover',
    'Title',
    'Half Title',
    'Title page',
    'Copyright',
    'Copyright 1914',
    'Contents',
    'Table of Contents',
    'Imprint',
    'Colophon',
    'Dedication',
    'List of Figures',
    'List of illustrations',
    'List of tables',
    'The Project Gutenberg eBook',
    'Full Licence',
    'License',
    'Transcriber’s note',
  ];
  assert.equal(openingPage([...front.map(line), line('Prologue', 40), line('I', 42)], []), 40);
  for (const title of [
    'Coverage',
    'Discover',
    'Titles of kings',
    'The title',
    'Our contents',
    'Contents of a pocket',
    'A dedication',
    'Imprinted',
    'A list of figures',
    'The copyright',
  ])
    assert.equal(openingPage([line(title, 3)], []), 3, title);
  // What an author says first is passed over, unless there is nothing else.
  for (const title of [
    'Preface',
    'Preface to the Second Edition',
    'Foreword',
    'Acknowledgements',
    'Acknowledgments',
    'Acknowledgement',
  ])
    assert.equal(openingPage([line(title, 7), line('Prologue', 9)], []), 9, title);
  assert.equal(openingPage([line('Cover', 0), line('Preface', 7), line('Foreword', 9)], []), 7);
  for (const title of ['Prefaced', 'A preface', 'Forewords'])
    assert.equal(openingPage([line(title, 7), line('Prologue', 9)], []), 7, title);
  // The name of the book on a page of notices is not a chapter.
  const notices = ['The Project Gutenberg eBook of Calculus', 'Title', 'Contents 1 Prologue', full];
  assert.equal(openingPage([line('Calculus Made Easy', 0), line('Prologue', 3)], notices), 3);
  // Without an outline, the first full page after the notices is it.
  assert.equal(openingPage([], notices), 3);
  assert.equal(openingPage([line('Cover', 0)], notices), 3);
  for (const words of [
    'Copyright 1914',
    'All rights reserved',
    'ISBN 1',
    'Produced by Ada',
    'License',
    'Licence',
    'A transcriber note',
    ' Table of contents',
    'Contents',
  ]) {
    assert.equal(openingPage([], ['Title', words, 'Short', full, full]), 3, words);
    assert.equal(
      openingPage([], [words, full + words, full]),
      words.trim().endsWith('ontents') ? 1 : 2,
      words,
    );
  }
  // A page about something else stays where it is.
  for (const words of ['The contents of a trunk', 'Isbnormal', 'reproduced bylaws'])
    assert.equal(openingPage([], [words, full]), 0, words);
  assert.equal(openingPage([], ['A paper', full]), 0);
  assert.equal(openingPage([], ['Copyright 1914', 'Short']), 0);
  assert.equal(
    openingPage([], [full, 'Copyright', 'x'.repeat(399), ' ' + 'x'.repeat(399), 'x'.repeat(400)]),
    4,
  );
  assert.equal(openingPage([], []), 0);
});
test('an answer from further on is kept back', () => {
  assert.equal(givesAway(0.5, 0.2), true);
  assert.equal(givesAway(0.5, 0.5), false);
  assert.equal(givesAway(0.504, 0.5), false);
  assert.equal(givesAway(0.2, 0.5), false);
  assert.equal(givesAway(undefined, 0), false);
  assert.equal(givesAway(0.005, 0), false);
});
test('a page of print is as wide as a line is easy to follow', () => {
  assert.equal(paperWidth(390, 844, 0.7), 390);
  assert.equal(paperWidth(899, 1000, 0.7), 899);
  assert.equal(paperWidth(900, 1000, 0.7), 820);
  assert.equal(paperWidth(1280, 820, 1), 820);
  assert.equal(paperWidth(1280, 900, 1), 820);
  assert.equal(paperWidth(1280, 900, 0.95), 820);
  // One that lies on its side uses the height there is, within the screen.
  assert.equal(paperWidth(1280, 700, 1.5), 1050);
  assert.equal(paperWidth(1280, 900, 1.5), 1280);
  assert.equal(paperWidth(1280, 400, 1.5), 820);
});
test('print on pale paper is told from a picture', () => {
  const pixels = (...groups: [count: number, colour: number[]][]) =>
    groups.flatMap(([count, colour]) => Array.from({ length: count }, () => [...colour, 255]).flat());
  const paper = [190, 200, 210],
    ink = [0, 0, 0];
  assert.equal(printed(pixels([100, paper])), true);
  assert.equal(printed(pixels([51, paper], [49, ink])), true);
  assert.equal(printed(pixels([50, paper], [50, ink])), false);
  // The palest part of a colour does not make it pale.
  for (const dull of [
    [189, 255, 255],
    [255, 189, 255],
    [255, 255, 189],
  ])
    assert.equal(printed(pixels([100, dull])), false);
  // Up to a twelfth of a page can have colour, such as a figure in the text.
  for (const strong of [
    [200, 129, 129],
    [129, 200, 129],
    [129, 129, 200],
  ]) {
    assert.equal(printed(pixels([111, paper], [9, strong])), true);
    assert.equal(printed(pixels([110, paper], [10, strong])), false);
  }
  assert.equal(printed(pixels([60, paper], [60, [200, 130, 130]])), false);
  assert.equal(printed(pixels([100, paper], [20, [200, 130, 130]])), true);
});
test('the arrows still turn when a button in the bars was used last', () => {
  for (const code of ['ArrowLeft', 'ArrowRight'])
    assert.equal(ownKeys(code), 'input,textarea,select,button:not(.hud *)');
  for (const code of ['Space', 'Enter', 'NoArrow'])
    assert.equal(ownKeys(code), 'input,textarea,select,button');
});
