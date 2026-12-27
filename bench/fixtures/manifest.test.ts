import test from 'node:test';
import assert from 'node:assert/strict';
import { manifestProblems } from './lib/manifest.ts';
import type { Fixture } from './lib/manifest.ts';

const HASH = 'a'.repeat(64);
const COMMIT = 'b'.repeat(40);

const synthetic = (over: Partial<Fixture> = {}): Fixture => ({
  id: 'synthetic-one', title: 'One', format: 'manga', license: 'Synthetic', sourceUrl: 'synthetic',
  path: 'library/manga/one.cbz', bytes: 1, sha256: HASH, traits: ['t'], golden: { direction: 'rtl' }, ...over,
});
const real = (over: Partial<Fixture> = {}): Fixture => ({
  ...synthetic(), id: 'real-one', license: 'CC-BY-4.0', attribution: 'Someone', sourceUrl: 'https://example.org/book',
  licenseEvidence: { url: 'https://example.org/license', text: 'CC BY 4.0' }, path: 'library/comic/real.cbz',
  build: { kind: 'cbz', downloads: [{ url: 'https://example.org/1.jpg', sha256: HASH }] }, ...over,
});
const check = (...fixtures: Fixture[]) => manifestProblems({ schemaVersion: 1, fixtures });
const download = (d: { url: string; sha256?: string; commit?: string }) => check(real({ build: { kind: 'copy', downloads: [d] } }));

test('valid synthetic and real entries have no problems', () => {
  assert.deepEqual(check(synthetic(), real()), []);
  for (const format of ['manga', 'webtoon', 'comic', 'epub', 'pdf']) assert.deepEqual(check(synthetic({ format })), []);
  for (const direction of ['ltr', 'rtl', 'ttb', 'vertical-rl']) assert.deepEqual(check(synthetic({ golden: { direction } })), []);
  for (const license of ['Public Domain', 'CC0-1.0', 'CC-BY-4.0', 'MIT']) assert.deepEqual(check(real({ license })), []);
  for (const kind of ['copy', 'cbz', 'standard-ebooks-source', 'aozora-epub']) {
    assert.deepEqual(check(real({ build: { ...real().build!, kind } })), []);
  }
});

test('schema version is pinned', () => {
  assert.deepEqual(manifestProblems({ schemaVersion: 2, fixtures: [] }), ['unsupported schemaVersion']);
});

test('each broken field is named once', () => {
  const cases: [Partial<Fixture>, string][] = [
    [{ id: 'Bad Id' }, 'bad id'],
    [{ id: 'x!' }, 'bad id'],
    [{ id: '!x' }, 'bad id'],
    [{ path: '../escape.cbz' }, 'path must be plain and relative'],
    [{ path: '/absolute.cbz' }, 'path must be plain and relative'],
    [{ path: 'a/../b.cbz' }, 'path must be plain and relative'],
    [{ format: 'cbr' }, 'unknown format'],
    [{ sha256: `${HASH}a` }, 'bad sha256'],
    [{ sha256: `x${HASH}` }, 'bad sha256'],
    [{ sha256: 'A'.repeat(64) }, 'bad sha256'],
    [{ bytes: 0 }, 'bad byte count'],
    [{ traits: [] }, 'no traits'],
    [{ golden: { direction: 'sideways' } }, 'golden.direction missing'],
  ];
  for (const [over, problem] of cases) assert.deepEqual(check(synthetic(over)), [`${over.id ?? 'synthetic-one'}: ${problem}`]);
});

test('commercial or unknown licenses are refused', () => {
  assert.deepEqual(check(real({ license: 'All rights reserved' })), ['real-one: license is not on the open list']);
  assert.deepEqual(check(real({ license: 'CC-BY-NC-4.0' })), ['real-one: license is not on the open list']);
});

test('a real work cannot be passed off as synthetic, nor the reverse', () => {
  const problem = 'Synthetic license and source must go together';
  assert.deepEqual(check(real({ license: 'Synthetic' })), [`real-one: ${problem}`]);
  assert.deepEqual(check(synthetic({ license: 'MIT' })), [`synthetic-one: ${problem}`]);
});

test('ids and paths are unique', () => {
  assert.deepEqual(check(synthetic(), synthetic({ path: 'other.cbz' })), ['synthetic-one: duplicate id']);
  assert.deepEqual(check(synthetic(), synthetic({ id: 'two' })), ['two: duplicate path']);
});

test('real entries need provenance', () => {
  const { licenseEvidence: _l, ...noEvidence } = real();
  const { attribution: _a, ...noCredit } = real();
  const { build: _b, ...noBuild } = real();
  assert.deepEqual(check(noEvidence), ['real-one: missing licenseEvidence']);
  assert.deepEqual(check(real({ licenseEvidence: { url: 'http://example.org', text: 'x' } })), ['real-one: missing licenseEvidence']);
  assert.deepEqual(check(real({ licenseEvidence: { url: 'https://example.org', text: '' } })), ['real-one: missing licenseEvidence']);
  assert.deepEqual(check(noCredit), ['real-one: CC-BY needs attribution']);
  assert.deepEqual(check({ ...noCredit, license: 'CC0-1.0' }), []);
  assert.deepEqual(check(noBuild), ['real-one: unknown build kind', 'real-one: no downloads']);
  assert.deepEqual(check(real({ build: { kind: 'scrape', downloads: real().build!.downloads } })), ['real-one: unknown build kind']);
  assert.deepEqual(check(real({ build: { kind: 'copy', downloads: [] } })), ['real-one: no downloads']);
  assert.deepEqual(check(real({ sourceUrl: 'http://example.org' })), ['real-one: sourceUrl is not https']);
});

test('every download is https and pinned by digest or commit', () => {
  const at = `https://example.org/${COMMIT}.zip`;
  assert.deepEqual(download({ url: at, commit: COMMIT }), []);
  assert.deepEqual(download({ url: 'http://example.org/a', sha256: HASH }), ['real-one: download is not https: http://example.org/a']);
  assert.deepEqual(download({ url: at, sha256: 'short' }), [`real-one: bad download sha256: ${at}`]);
  assert.deepEqual(download({ url: at }), [`real-one: download is not pinned: ${at}`]);
  assert.deepEqual(download({ url: 'https://example.org/main.zip', commit: COMMIT }), ['real-one: download is not pinned: https://example.org/main.zip']);
  for (const commit of ['main', `${COMMIT}b`, `x${COMMIT}`]) {
    const url = `https://example.org/${commit}.zip`;
    assert.deepEqual(download({ url, commit }), [`real-one: download is not pinned: ${url}`]);
  }
});
