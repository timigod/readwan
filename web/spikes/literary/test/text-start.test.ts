import test from 'node:test';
import assert from 'node:assert/strict';
import { JSDOM } from 'jsdom';

const dom = new JSDOM('');
Object.assign(globalThis, { HTMLElement: dom.window.HTMLElement, customElements: dom.window.customElements });
const { View } = await import('../../../../packages/foliate-fork/view.js');

function reader(label = 'Chapter 1', index = 4, length = 0) {
  const sections = Array.from({ length: 7 }, (_, i) => ({
    linear: i === 0 ? 'no' : 'yes',
    async createDocument() {
      return { body: { querySelectorAll: () => [], textContent: 'x'.repeat(i === 1 ? length : 120) } };
    },
  }));
  const book = {
    sections,
    landmarks: [] as { type: string[]; href: string }[],
    toc: [{ label: 'Contents', href: '2', subitems: [{ label, href: String(index) }] }],
  };
  const visits: (number | string)[] = [];
  const view = {
    book,
    isFixedLayout: false,
    resolveNavigation: (href: string) => ({ index: Number(href) }),
    goTo: async (href: string | number) => {
      visits.push(href);
      return true;
    },
    textStart: View.prototype.textStart,
  };
  const open = async () => {
    await View.prototype.goToTextStart.call(view);
    return visits;
  };
  return { book, open, view };
}

test('prefer valid landmarks and skip plates only for a verified early narrative target', async () => {
  const { book, open } = reader();
  book.landmarks.push({ type: ['bodymatter'], href: '6' });
  assert.deepEqual(await open(), ['6']);
  for (const label of ['Prologue', 'Introduction', 'Chapter 1', 'Chapter One', 'Part I', '1. A start']) {
    assert.deepEqual(await reader(label, 5, 119).open(), ['5']);
  }
  const fixed = reader();
  fixed.view.isFixedLayout = true;
  assert.deepEqual(await fixed.open(), [1]);
  assert.deepEqual(await reader('Chapter 10').open(), [1]);
  assert.deepEqual(await reader('Part II').open(), [1]);
  const later = reader('Chapter 1', 6);
  assert.deepEqual(await later.open(), [1]);
  assert.equal((await later.view.textStart()).offerOnly, true);
  assert.deepEqual(await reader('Chapter 1', 3, 120).open(), [1]);
  const broken = reader();
  broken.book.sections[1]!.createDocument = async () => {
    throw Error('Unreadable');
  };
  assert.deepEqual(await broken.open(), [1]);
});
