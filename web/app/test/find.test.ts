import assert from 'node:assert/strict';
import test from 'node:test';
import { released, emptySearch, searchNotice } from '../src/find.ts';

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

test('volume dates keep the published day without a clock or invented precision', () => {
  assert.match(released('2011-09-16T07:00:00Z'), /^16 Sept? 2011$/);
  assert.equal(released('2011-09-16T23:30:00-08:00'), released('2011-09-16'));
  assert.equal(released('2024-02-29'), '29 Feb 2024');
  assert.equal(released('2011-02-29T00:00:00Z'), '2011');
  assert.equal(released('2011'), '2011');
  assert.equal(released('Spring 2011'), 'Spring 2011');
});
