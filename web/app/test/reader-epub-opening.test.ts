import assert from 'node:assert/strict';
import test from 'node:test';
import { JSDOM } from 'jsdom';

const { window } = new JSDOM();
Object.assign(globalThis, { HTMLElement: window.HTMLElement, customElements: window.customElements });
const { View } = await import('../../../packages/foliate-fork/view.js');

const prose = '<p>' + 'A boat crossed the bay. '.repeat(8) + '</p>';
async function opening(first: string) {
  const sections = [first, '<section epub:type="dedication">For Ada</section>', prose, prose].map(
    (html, index) => ({
      id: String(index),
      createDocument: async () => new window.DOMParser().parseFromString(html, 'text/html'),
    }),
  );
  const toc = [
    { href: '0', label: 'I' },
    { href: '1', label: 'II' },
    { href: '2', label: 'La traversée' },
    { href: '3', label: 'Chapter 1' },
  ];
  return View.prototype.textStart.call({
    book: { sections, toc },
    resolveNavigation: (href: string) => ({ index: Number(href) }),
  });
}

test('a long marked opening page gives way to the first story in spine order', async () => {
  for (const type of ['copyright-page', 'frontmatter']) {
    const target = await opening(`<section epub:type="${type}">${prose}</section>`);
    assert.deepEqual(target, { href: '2', label: 'La traversée', plate: 0 });
  }
});

test('opening prose stays first even if a later chapter has a numbered title', async () => {
  assert.equal(await opening(prose), undefined);
  assert.equal(await opening('<p>The last boat left at dawn.</p>'), undefined);
});
