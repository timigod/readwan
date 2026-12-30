import assert from 'node:assert/strict';
import test from 'node:test';

import {
  buildBakedLibraryIndex,
  buildIsolatedEpubCsp,
  humanTitleFromPath,
  inferFormatFromPath,
  isEpubContainer,
  normalizeSafeRelativePath,
  slugifyPublicationTitle,
} from '../bake-contract.ts';

test('normalizeSafeRelativePath blocks traversal, absolute paths, and null bytes', () => {
  assert.equal(normalizeSafeRelativePath('manga//vol-01.cbz'), 'manga/vol-01.cbz');
  assert.equal(normalizeSafeRelativePath('./books\\moby-dick.epub'), 'books/moby-dick.epub');
  assert.equal(normalizeSafeRelativePath('../secret.epub'), null);
  assert.equal(normalizeSafeRelativePath('books/../../etc/passwd'), null);
  assert.equal(normalizeSafeRelativePath('/etc/passwd'), null);
  assert.equal(normalizeSafeRelativePath('books/a\0b.epub'), null);
  assert.equal(normalizeSafeRelativePath('   '), null);
  assert.equal(normalizeSafeRelativePath('./.'), null);
});

test('inferFormatFromPath classifies EPUB, PDF, manga, webtoon, and comics cleanly', () => {
  assert.deepEqual(inferFormatFromPath('books/moby.epub'), { format: 'epub', direction: 'ltr' });
  assert.deepEqual(inferFormatFromPath('webtoons/book.epub'), { format: 'epub', direction: 'ltr' });
  assert.deepEqual(inferFormatFromPath('comics/book.epub'), { format: 'epub', direction: 'ltr' });
  assert.deepEqual(inferFormatFromPath('papers/spec.PDF'), { format: 'pdf', direction: 'ltr' });
  assert.deepEqual(inferFormatFromPath('manga/one.cbz'), { format: 'manga', direction: 'rtl' });
  assert.deepEqual(inferFormatFromPath('webtoons/ep01.cbz'), { format: 'webtoon', direction: 'ltr' });
  assert.deepEqual(inferFormatFromPath('comics/issue01.cbz'), { format: 'comic', direction: 'ltr' });
  assert.deepEqual(inferFormatFromPath('archive/book.zip'), { format: 'comic', direction: 'ltr' });
  assert.equal(inferFormatFromPath('readme.txt'), null);
  assert.equal(inferFormatFromPath('noext'), null);
  assert.equal(inferFormatFromPath('.epub'), null);
  assert.equal(inferFormatFromPath('books/.epub'), null);
  assert.equal(inferFormatFromPath('../bad.epub'), null);
});

test('slugifyPublicationTitle and humanTitleFromPath sanitize cleanly', () => {
  assert.equal(slugifyPublicationTitle('Moby_Dick (1851).epub'), 'moby-dick-1851');
  assert.equal(slugifyPublicationTitle('vol.1.part.2.cbz'), 'vol-1-part-2');
  assert.equal(slugifyPublicationTitle('---.cbz'), 'untitled');
  assert.equal(slugifyPublicationTitle(`${'a'.repeat(80)}.epub`), 'a'.repeat(64));
  assert.equal(humanTitleFromPath('books/the__wind  in-the-willows.epub'), 'the wind in the willows');
  assert.equal(humanTitleFromPath('books/vol.1.part.2.cbz'), 'vol.1.part.2');
  assert.equal(humanTitleFromPath('books/___.epub'), 'Untitled');
  assert.equal(humanTitleFromPath('../bad.epub'), 'Untitled');
});

test('buildBakedLibraryIndex builds deterministic deduplicated index and skips invalid inputs', () => {
  const index = buildBakedLibraryIndex(
    [
      { relativePath: 'manga/vol_01.cbz', byteLength: 5000, sha256: 'ABCDEF0123456789ABCDEF0123456789' },
      { relativePath: 'comics/vol_01.cbz', byteLength: 6000, sha256: '11112222333344445555666677778888' },
      { relativePath: 'books/moby.epub', byteLength: 3000, sha256: 'fedcba9876543210fedcba9876543210' },
      { relativePath: '../escape.epub', byteLength: 1000, sha256: 'fedcba9876543210fedcba9876543210' },
      { relativePath: 'books/empty.epub', byteLength: 0, sha256: 'fedcba9876543210fedcba9876543210' },
      { relativePath: 'books/badhash1.epub', byteLength: 100, sha256: '!fedcba9876543210' },
      { relativePath: 'books/badhash2.epub', byteLength: 100, sha256: 'fedcba9876543210!' },
      { relativePath: 'notes/ignore.txt', byteLength: 100, sha256: 'fedcba9876543210fedcba9876543210' },
    ],
    '2026-12-27T00:00:00Z',
  );

  assert.equal(index.schemaVersion, 1);
  assert.equal(index.publications.length, 3);
  assert.equal(index.publications[0]?.slug, 'moby');
  assert.equal(index.publications[1]?.slug, 'vol-01');
  assert.equal(index.publications[1]?.format, 'comic');
  assert.equal(index.publications[2]?.slug, 'vol-01-abcdef');
  assert.equal(index.publications[2]?.format, 'manga');
  assert.equal(index.publications[2]?.contentHash, 'abcdef0123456789abcdef0123456789');
  assert.equal(index.publications[2]?.manifestPath, 'books/vol-01-abcdef-abcdef012345/manifest.json');
  assert.equal(index.publications[2]?.assetPrefix, 'books/vol-01-abcdef-abcdef012345/assets/');
});

test('buildIsolatedEpubCsp builds exact restrictive policy with and without inline styles', () => {
  const csp = buildIsolatedEpubCsp({ rendererOrigin: '  https://render.readwan.test///  ' });
  assert.equal(
    csp,
    [
      "default-src 'none'",
      "base-uri 'none'",
      "form-action 'none'",
      "object-src 'none'",
      "script-src 'none'",
      "connect-src 'none'",
      "media-src 'none'",
      "img-src 'self' https://render.readwan.test blob: data:",
      "font-src 'self' https://render.readwan.test blob: data:",
      "style-src 'self' 'unsafe-inline' https://render.readwan.test blob:",
    ].join('; '),
  );

  const strict = buildIsolatedEpubCsp({
    rendererOrigin: 'https://render.readwan.test',
    allowInlineStyles: false,
  });
  assert.equal(
    strict,
    [
      "default-src 'none'",
      "base-uri 'none'",
      "form-action 'none'",
      "object-src 'none'",
      "script-src 'none'",
      "connect-src 'none'",
      "media-src 'none'",
      "img-src 'self' https://render.readwan.test blob: data:",
      "font-src 'self' https://render.readwan.test blob: data:",
      "style-src 'self' https://render.readwan.test blob:",
    ].join('; '),
  );
});

test('EPUB declarations take precedence over pictures in the same archive', () => {
  const art = ['cover.jpg', '2.png'];
  const container = 'META-INF/container.xml';
  const opf = 'OPS/Book.OPF';
  assert.equal(isEpubContainer(art, ' application/epub+zip\n'), true);
  assert.equal(isEpubContainer([...art, container, opf], ''), true);
  assert.equal(isEpubContainer(art, 'image/png'), false);
  assert.equal(isEpubContainer([container, 'book.opf.bak', 'bookxopf'], ''), false);
  assert.equal(isEpubContainer([opf, 'other/container.xml'], ''), false);
  assert.equal(isEpubContainer([], ''), false);
});
