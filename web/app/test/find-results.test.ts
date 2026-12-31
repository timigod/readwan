import assert from 'node:assert/strict';
import test from 'node:test';
import type { Family, Work } from '../src/catalogue.ts';
import { mergeResults, searchNotice, visibleCards } from '../src/find.ts';

const work = (externalId: string, title: string, formatFamily: Family, extra: Partial<Work> = {}): Work => ({
  externalId, title, formatFamily, provider: 'open_library', creators: [], credits: [],
  alreadyOwned: false, onTheWay: false, ...extra,
});

test('Sea credits follow visible retained works through a comic-only retry', () => {
  const ol = { name: 'Open Library', url: 'https://openlibrary.org/works/OL1W' };
  const gcd = { name: 'Grand Comics Database', url: 'https://www.comics.org/series/1/', license: 'CC BY-SA 4.0' };
  const initial = mergeResults({
    works: [work('novel', 'Sea', 'book', { sources: [ol] })],
    providers: [ol], failedFamilies: ['comic', 'webtoon'], partial: true,
  });
  assert.equal(searchNotice(initial, ''), 'Webtoon and comic catalogues did not answer.');
  const result = mergeResults({
    works: [work('serial', 'Sea Adventures', 'comic', { provider: 'gcd' })],
    providers: [gcd], queriedFamilies: ['comic'], partial: false,
  }, initial, 'comic');
  const sources = (filter: Family | '') =>
    visibleCards(result.works.filter((w) => !filter || w.formatFamily === filter)).sources;
  assert.deepEqual(sources(''), [ol, gcd]);
  assert.deepEqual(sources('book'), [ol]);
  assert.deepEqual(sources('comic'), [gcd]);
  assert.deepEqual(sources('webtoon'), []);
  assert.equal(searchNotice(result, ''), 'Webtoon catalogues did not answer.');
  assert.equal(searchNotice(result, 'book'), '');
  assert.equal(searchNotice(result, 'comic'), '');
  const more = mergeResults({ works: result.works.slice(1), partial: true }, result, 'comic');
  assert.equal(searchNotice(more, 'comic'), 'Some comic results could not be loaded.');
  assert.equal(searchNotice(more, 'webtoon'), 'Webtoon catalogues did not answer.');
  assert.deepEqual(mergeResults({ works: [] }, more, 'comic').works, initial.works);
});

test('each card keeps its own contributing catalogues, including a cross-listed title', () => {
  const ani = { name: 'AniList', provider: 'anilist' };
  const mu = { name: 'MangaUpdates', provider: 'mangaupdates' };
  const result = mergeResults({
    works: [
      work('1', 'Sea', 'manga', { provider: 'anilist', sources: [ani, mu] }),
      work('2', 'Sea', 'webtoon', { provider: 'mangaupdates' }),
    ],
    providers: [ani, mu],
  });
  assert.deepEqual(visibleCards(result.works.slice(0, 1)).sources, [ani, mu]);
  assert.deepEqual(visibleCards(result.works.slice(1)).sources, [mu]);
});

test('legacy credits match the work link and never leak to unrelated cards', () => {
  const source = { name: 'Local editions', url: 'https://example.org/editions/1' };
  const result = mergeResults({
    works: [
      work('1', 'Sea', 'book', { provider: 'local', attributionUrl: source.url }),
      work('2', 'Sea Journal', 'book'),
    ],
    providers: [source],
    partial: true,
  });
  assert.deepEqual(visibleCards(result.works).sources, [source]);
  assert.deepEqual(visibleCards(result.works.slice(1)).sources, []);
  const retry = mergeResults({ works: [] }, result, 'comic');
  assert.equal(searchNotice(retry, ''), 'Some results could not be loaded.');
});

test('only repeated visible titles use the work subtitle or start year', () => {
  const titles = (works: Work[]) => visibleCards(works).cards.map((c) => c.title);
  for (const title of ['Batman', 'Superman', 'Dune', 'Spider-Man']) {
    const first = work('1', title, 'book', { subtitle: 'The Killing Joke', firstYear: 1988 });
    const second = work('2', title, 'book', { subtitle: 'Hush' });
    const run = work('3', title, 'comic', { firstYear: 1940, subtitle: title.toUpperCase() });
    const later = work('4', title, 'comic', { firstYear: 2011 });
    assert.deepEqual(titles([first, second, run, later]), [
      title + ': The Killing Joke', title + ': Hush', title + ' (1940)', title + ' (2011)',
    ]);
    assert.deepEqual(titles([first]), [title]);
    assert.deepEqual(titles([run]), [title]);
    assert.equal(first.title, title);
  }
  assert.deepEqual(titles([
    work('1', 'Absolute Batman', 'comic', { firstYear: 2024 }),
    work('2', 'Dune', 'book', { firstYear: 1965 }),
    work('3', 'DUNE!', 'book', { subtitle: '  ', firstYear: 2020 }),
  ]), ['Absolute Batman', 'Dune (1965)', 'DUNE! (2020)']);
});

test('a failed corrected lookup keeps the attesting card and offers a book retry', () => {
  const manga = work('1', 'Dracula', 'manga', { provider: 'mangaupdates' });
  const failed = mergeResults({ works: [manga], failedFamilies: ['book'], partial: true });
  assert.equal(searchNotice(failed, ''), 'Book catalogues did not answer.');
  assert.equal(searchNotice(failed, 'manga'), '');
  const retried = mergeResults({ works: [work('2', 'Dracula', 'book')] }, failed, 'book');
  assert.equal(searchNotice(retried, ''), '');
  assert.deepEqual(retried.works.map((card) => card.formatFamily), ['manga', 'book']);
});

test('Find credits ebook and vertical series catalogues even without an expanded source list', () => {
  const apple = 'https://books.apple.com/us/book/id12';
  const dex = 'https://mangadex.org/title/ef525177-734a-4ae0-bc66-b2d377f3ada9';
  const { sources } = visibleCards([
    work('12', 'Wave', 'comic', { provider: 'apple_books', attributionUrl: apple }),
    work('13', 'Sea', 'webtoon', { provider: 'mangadex', attributionUrl: dex }),
  ]);
  assert.deepEqual(sources, [{ name: 'Apple Books', url: apple }, { name: 'MangaDex', url: dex }]);
});
