import assert from 'node:assert/strict';
import test from 'node:test';
import { pdfNoticePages, pdfOpeningPage } from '../src/positions.ts';
import { bookDetails, pdfTitle } from '../src/publication.ts';

const cover = { label: 'Cover', href: '0' };
const chapter = { label: 'Chapter I', href: '7' };
const later = ['Notes', 'Sea', 'Imprint', 'Sea: Poems', 'Chapter I'];

test('a first-page bookmark still inspects Page 1, even before a chapter', async () => {
  for (const outline of [[cover], [cover, chapter], [{ label: 'Title', href: '0' }, chapter]]) {
    const first = await pdfOpeningPage(outline, 12, 0, async (page, notices) => {
      assert.equal(page, 1);
      assert.equal(notices.size, 0);
      return pdfNoticePages('Sea', later, notices).opening ?? page;
    });
    assert.equal(first, 5);
    assert.equal(await pdfOpeningPage(outline, 12, 0, async (page) => page), 1);
    assert.equal(pdfOpeningPage(outline, 12), 1);
  }
  const unexpected = async () => assert.fail('explicit destinations skip inspection');
  assert.equal(pdfOpeningPage([chapter], 12, 0, unexpected), 8);
  assert.equal(pdfOpeningPage([cover, chapter], 12, 12, unexpected), 12);
  assert.equal(pdfOpeningPage([cover], 12, 1, unexpected), 1);
});

test('a first-page bookmark keeps other notice destinations out of the title scan', async () => {
  const outline = [cover, { label: 'Licence', href: '4' }, chapter];
  const first = await pdfOpeningPage(outline, 12, 0, async (page, notices) => {
    assert.deepEqual([...notices], ['4']);
    return pdfNoticePages('Sea', later, notices).opening ?? page;
  });
  assert.equal(first, 3);
});

test('each PDF candidate is cleaned and checked against the stem before selection', () => {
  for (const infoTitle of [
    undefined,
    '',
    '   ',
    'River',
    'RIVER',
    ' River.pdf ',
    'Unknown',
    'Document',
    'Microsoft Word - Notes',
    'The Project Gutenberg eBook of Untitled',
    'THE PROJECT GUTENBERG EBOOK OF river',
    'The Project Gutenberg eBook #12345: Document',
    'The Project Gutenberg eBook of Microsoft Word - Notes',
    'The Project Gutenberg eBook of ???',
  ]) {
    const title = pdfTitle({ infoTitle, xmpTitle: ' Sea ' }, 'River');
    assert.equal(title, 'Sea', String(infoTitle));
    assert.deepEqual(pdfNoticePages(title, later, new Set()), { cover: 5, opening: 5 });
    assert.equal(
      pdfTitle({ infoTitle, xmpTitle: 'The Project Gutenberg eBook of Unknown' }, 'River'),
      'River',
    );
  }
  assert.equal(pdfTitle({ infoTitle: null, xmpTitle: 'RIVER' }, 'River'), 'River');
  assert.equal(pdfTitle({ infoTitle: 'rIvEr', xmpTitle: 'SEA' }, ' River '), 'SEA');
  assert.equal(pdfTitle({ infoTitle: 'Sea', xmpTitle: 'Lake' }, 'River'), 'Sea');
  assert.equal(bookDetails({ title: 'River' }, 'The Project Gutenberg eBook of Untitled', '').title, 'River');
});

test('catalogue syntax, control characters and genuine numbered titles survive both metadata paths', () => {
  for (const [value, expected] of [
    ['The Project Gutenberg eBook of 1984', '1984'],
    ['1. Introduction', '1. Introduction'],
    ['The Project Gutenberg eBook of #12345: Sea', '#12345: Sea'],
    ['THE PROJECT GUTENBERG EBOOK #12345: Sea', 'Sea'],
    ['The\u0000Project  Gutenberg\teBook of Sea\n  Poems', 'Sea Poems'],
    ['١٩٨٤', '١٩٨٤'],
  ]) {
    assert.equal(pdfTitle({ infoTitle: value, xmpTitle: 'Lake' }, 'River'), expected);
    assert.equal(pdfTitle({ infoTitle: 'River', xmpTitle: value }, 'River'), expected);
  }
});

test('raw filename stems with author or release details fall through to XMP consistently', () => {
  assert.equal(
    pdfTitle(
      { infoTitle: 'Jane Doe - River (2020)', xmpTitle: 'Sea' },
      'River',
      'Jane Doe - River (2020)',
    ),
    'Sea',
  );
  assert.equal(
    pdfTitle(
      { infoTitle: 'River', xmpTitle: 'Sea' },
      'River',
      'Jane Doe - River (2020)',
    ),
    'Sea',
  );
  assert.equal(
    pdfTitle(
      { infoTitle: 'River', xmpTitle: 'Sea' },
      'Sea',
      'Jane Doe - River (2020)',
    ),
    'Sea',
  );
  assert.equal(
    pdfTitle(
      { infoTitle: 'Sea', xmpTitle: 'Other' },
      'Sea',
      'Jane Doe - River (2020)',
    ),
    'Sea',
  );
  assert.equal(
    pdfTitle(
      { infoTitle: 'Jane Doe - River (2020)', xmpTitle: 'Jane Doe - River (2020)' },
      'River',
      'Jane Doe - River (2020)',
    ),
    'River',
  );
});
