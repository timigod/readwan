import assert from 'node:assert/strict';
import test from 'node:test';
import { searchNotice } from '../src/find.ts';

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
