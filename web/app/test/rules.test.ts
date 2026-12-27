import test from 'node:test';
import assert from 'node:assert/strict';
import {
  comparePages,
  aheadBy,
  alertState,
  furtherAhead,
  INSTALL_COOLDOWN_MS,
  installGuide,
  isStrip,
  memberRole,
  openingView,
  pageIndex,
  pagesLeft,
  pictureFormat,
  response,
  shouldPromptInstall,
  statedFormat,
  visualPage,
  type Reply,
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
test('one page left is singular', () => {
  assert.deepEqual([0, 1, 2].map(pagesLeft), ['0 pages left', '1 page left', '2 pages left']);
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
test('a comic opens on its panels where the whole page is too small to read', () => {
  const opens = (panels: number[], phone = false, format = 'comic', chosen: string | null = null) =>
    openingView(format as 'comic', panels, phone, chosen);
  // A crowded page is too fine for any screen. An ordinary one only for a phone.
  assert.equal(opens([13, 12, 14]), 'panels');
  assert.equal(opens([9]), 'panels');
  assert.equal(opens([8]), 'page');
  assert.equal(opens([8], true), 'panels');
  // One crowded page does not speak for the rest, whatever their order.
  assert.equal(opens([10, 3, 4]), 'page');
  assert.equal(opens([10, 9, 3]), 'panels');
  assert.equal(opens([3, 10, 9, 4]), 'panels');
  assert.equal(opens([4, 10, 5]), 'page');
  // Known on fewer than half of the pages is not enough. Exactly half is.
  assert.equal(opens([5, 0, 0], true), 'page');
  assert.equal(opens([5, 0], true), 'panels');
  assert.equal(opens([0, 0], true), 'page');
  assert.equal(opens([], true), 'page');
  // Manga is drawn to be read whole.
  assert.equal(opens([5, 5], true, 'manga'), 'page');
});

test('what someone chose decides how the next comic opens, when its panels are known', () => {
  assert.equal(openingView('comic', [13], true, 'page'), 'page');
  assert.equal(openingView('manga', [5, 0, 0], false, 'panels'), 'panels');
  assert.equal(openingView('comic', [0, 0], true, 'panels'), 'page');
  assert.equal(openingView('comic', [4], false, 'other'), 'page');
  assert.equal(openingView('comic', [4], true, 'other'), 'panels');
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
    installGuide('Mozilla/5.0 (iPhone; CPU iPhone OS 27_0 like Mac OS X) AppleWebKit/605.1.15 Version/27.12 Mobile/15E148 Safari/604.1'),
    'ios27',
  );
  assert.equal(
    installGuide('Mozilla/5.0 (iPhone; CPU iPhone OS 27_0 like Mac OS X) AppleWebKit/605.1.15 Version/27 Mobile/15E148 Safari/604.1'),
    'ios27',
  );
  assert.equal(
    installGuide('Mozilla/5.0 (iPhone; CPU iPhone OS 27_0 like Mac OS X) AppleWebKit/605.1.15 Version/27.0x Mobile/15E148 Safari/604.1'),
    'top',
  );
  assert.equal(
    installGuide('Mozilla/5.0 (iPhone; CPU iPhone OS 26_1 like Mac OS X) AppleWebKit/605.1.15 Version/26.1 Mobile/15E148 Safari/604.1'),
    'ios26',
  );
  assert.equal(
    installGuide('Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 Version/18.1 Mobile/15E148 Safari/604.1'),
    'safari',
  );
  assert.equal(
    installGuide('Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 Version/18.1 CriOS/130.0 Mobile/15E148 Safari/604.1'),
    'top',
  );
  assert.equal(
    installGuide('Mozilla/5.0 (iPod touch; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148'),
    'top',
  );
  assert.equal(
    installGuide('Mozilla/5.0 (iPad; CPU OS 18_1 like Mac OS X) AppleWebKit/605.1.15 Version/18.1 Safari/604.1'),
    'top',
  );
  assert.equal(
    installGuide('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/18.1 Safari/604.1', 5),
    'top',
  );
  assert.equal(
    installGuide('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/18.1 Safari/604.1', 1),
    'desktop',
  );
  assert.equal(
    installGuide('Mozilla/5.0 (Linux; Android 15; Pixel 8) AppleWebKit/537.36 Chrome/131.0 Mobile Safari/537.36'),
    'chrome',
  );
  assert.equal(
    installGuide('Mozilla/5.0 (Linux; Android 15) SamsungBrowser/27.0 Mobile Safari/537.36'),
    'menu',
  );
  assert.equal(
    installGuide('Mozilla/5.0 (Android 15; Mobile; rv:132.0) Gecko/132.0 Firefox/132.0'),
    'menu',
  );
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
