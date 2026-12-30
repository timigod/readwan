import assert from 'node:assert/strict';
import test from 'node:test';
import { pdfNoticePages, pdfOpeningPage } from '../src/positions.ts';
import { bookDetails, pdfTitle } from '../src/publication.ts';

const later = ['Notes', 'Sea', 'Imprint', 'Sea: Poems', 'Chapter I'];

test('an outline cannot establish that any page is a notice', async () => {
  for (const label of ['License', 'Licensing', 'Boilerplate', 'Project Gutenberg License', '']) {
    const outline = [{ label, href: '0' }, { label: 'Assignment', href: '18' }];
    assert.equal(await pdfOpeningPage(outline, 24, undefined, async () => undefined), 1);
    assert.equal(await pdfOpeningPage(outline.slice(1), 24, 0, async () => undefined), 1);
  }
});

test('only a nearby destination after a verified title may advance a fresh opening', async () => {
  const open = (destinations: number[], count = 24, pages = later) =>
    pdfOpeningPage(destinations.map((href) => ({ href: String(href) })), count, 0,
      async () => pdfNoticePages('Sea', pages));
  assert.equal(await open([0, 1, 7, 10, 11]), 8);
  assert.equal(await open([10, 7, 8, 4]), 8);
  assert.equal(await open([4, 5, 7]), 6);
  assert.equal(await open([0, 4, 11, 18]), 5);
  assert.equal(await open([10]), 11);
  assert.equal(await open([7], 7), 5);
  assert.equal(await open([7], 8), 8);
  assert.equal(await open([7], 24, [' ', 'Chapter I']), 3);
  assert.equal(await open([7], 24, []), 1);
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
    assert.deepEqual(pdfNoticePages(title, later), { cover: 5, opening: 5 });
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
