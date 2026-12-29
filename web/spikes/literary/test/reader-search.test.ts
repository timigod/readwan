import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';
import { epubSource, pdfSource, searchBook, type SearchHit } from '../../../app/src/reader-search.ts';

test('chapter hits preserve original offsets across accents, line breaks and inline markup', async () => {
  const sections = ['<p>Cover</p>', '<p hidden>café</p><p>東京</p><p>Here: Ca<em>fé</em> on\n  ice.</p>'].map(
    (body) => ({
      async createDocument() {
        return new JSDOM(body).window.document;
      },
    }),
  );
  const view = {
    resolveNavigation: () => ({ index: 1 }),
    getCFI: (index: number, range?: Range) =>
      [index, range?.startContainer.textContent, range?.startOffset].join('/'),
  };
  const source = epubSource(sections, [{ label: 'Prologue', href: 'start', depth: 0 }], view);
  const found: SearchHit[] = [];
  const run = (q: string) => searchBook(source, q, new AbortController().signal, (hit) => found.push(hit));
  assert.equal((await run('café ON ice')).hits, 1);
  assert.equal(found[0]?.match, 'Café on\n  ice');
  assert.equal(found[0]?.label, 'Prologue');
  assert.equal(found[0]?.target, '1/Here: Ca/6');
  assert.equal((await run('東京')).hits, 1);
  assert.equal((await run('東京Here')).hits, 0);
});

test('PDF results use page targets and distinguish scans from missing matches', async () => {
  const pages = ['', 'A hy-\nphen. A hy\u00adphen.', '後'];
  const source = pdfSource(3, async (n) => pages[n - 1]!);
  const found: SearchHit[] = [];
  const signal = new AbortController().signal;
  const result = await searchBook(source, 'hyphen', signal, (hit) => found.push(hit));
  assert.equal(result.hits, 2);
  assert.deepEqual(
    found.map((hit) => [hit.label, hit.target]),
    [
      ['Page 2', 1],
      ['Page 2', 1],
    ],
  );
  assert.equal((await searchBook(source, 'absent', signal, () => assert.fail())).searchable, true);
  assert.equal(
    (
      await searchBook(
        pdfSource(2, async () => '  '),
        'absent',
        signal,
        () => assert.fail(),
      )
    ).searchable,
    false,
  );
  await assert.rejects(
    searchBook(source, 'a', AbortSignal.abort(), () => assert.fail()),
    { name: 'AbortError' },
  );
});

test('search reuses chapters and targets the whole matching range', async () => {
  let reads = 0;
  const source = epubSource([{
    async createDocument() {
      reads++;
      return new JSDOM('<p>First <i>and</i> last.</p>').window.document;
    }
  }], [], { resolveNavigation: () => undefined, getCFI: (_, range) => range!.toString() });
  const hits: SearchHit[] = [];
  for (const query of ['first and', 'and last'])
    await searchBook(source, query, new AbortController().signal, hit => hits.push(hit));
  assert.deepEqual(hits.map(hit => hit.target), ['First and', 'and last']);
  assert.equal(reads, 1);
});
