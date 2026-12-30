import assert from 'node:assert/strict';
import test from 'node:test';
import { emptySearch, searchNotice } from '../src/find.ts';

test('a normal window and a successful retry have no banner', () => {
  const works = Array.from({ length: 25 }, () => ({ formatFamily: 'manga' as const }));
  const answer = { works, failedFamilies: [], partial: false };
  assert.equal(searchNotice(answer, ''), '');
  assert.equal(searchNotice({ ...answer, partial: true, partialFamilies: ['manga'] }, 'manga'),
    'Some manga results could not be loaded.');
  assert.equal(searchNotice(answer, 'manga'), '');
});

test('the notice distinguishes missing and interrupted families, including legacy replies', () => {
  const works = [{ formatFamily: 'comic' as const }];
  const interrupted = { works, partial: true, failedFamilies: ['comic', 'manga', 'webtoon'] };
  assert.equal(searchNotice(interrupted, ''), 'Manga and webtoon catalogues did not answer. Some comic results could not be loaded.');
  assert.equal(searchNotice(interrupted, 'comic'), 'Some comic results could not be loaded.');
  assert.equal(searchNotice({ ...interrupted, works: [] }, 'comic'), 'Comic catalogues did not answer.');
  assert.equal(searchNotice({ ...interrupted, partialFamilies: ['comic'] }, 'book'), '');
  assert.equal(searchNotice({ works, partial: true }, ''), 'Some results could not be loaded.');
  assert.equal(searchNotice({ works }, ''), '');
});

test('empty All names the catalogues that answered and offers a retry for the rest', () => {
  const reply = { works: [], partial: true, failedFamilies: ['comic'] };
  assert.deepEqual(emptySearch(reply, ''), {
    title: 'Nothing found in books, manga, or webtoons.',
    detail: 'Comic catalogues did not answer.',
    retry: true,
  });
  assert.equal(emptySearch({ ...reply, queriedFamilies: ['book', 'comic'] }, '').title, 'Nothing found in books.');
  assert.equal(emptySearch(reply, 'comic').title, 'Could not look up comics');
  assert.equal(emptySearch(reply, 'book').retry, false);
  assert.equal(emptySearch({ ...reply, queriedFamilies: ['comic'] }, '').title, 'Could not search right now');
  assert.equal(emptySearch({ ...reply, failedFamilies: ['book', 'comic', 'manga', 'webtoon'] }, '').title,
    'Could not search right now');
  assert.equal(emptySearch({ works: [], partial: true }, '').title, 'Search incomplete');
  assert.equal(emptySearch({ works: [] }, '').retry, false);
});
