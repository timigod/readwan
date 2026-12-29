// Run against the built app. READWAN_CALCULUS_PDF optionally checks the pinned try-pack edition.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PDFDocument, PDFName, PDFString, rgb } from 'pdf-lib';
import { chromium, webkit } from 'playwright';
import { serve } from '../../landing/scripts/serve.mjs';

async function fixture(first, { bookmark = false, title = 'Sea', xmp } = {}) {
  const doc = await PDFDocument.create();
  if (title) doc.setTitle(title);
  if (xmp) {
    const xml = `<x:xmpmeta xmlns:x="adobe:ns:meta/">
      <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
        <rdf:Description xmlns:dc="http://purl.org/dc/elements/1.1/">
          <dc:title><rdf:Alt><rdf:li xml:lang="x-default">${xmp}</rdf:li></rdf:Alt></dc:title>
        </rdf:Description>
      </rdf:RDF></x:xmpmeta>`;
    const stream = doc.context.stream(xml, { Type: 'Metadata', Subtype: 'XML' });
    doc.catalog.set(PDFName.of('Metadata'), doc.context.register(stream));
  }
  for (const [i, words] of [first, 'Notes', 'Sea', 'Imprint', 'Sea: Poems', 'Chapter One'].entries()) {
    const page = doc.addPage([420, 640]);
    page.drawRectangle({ width: 420, height: 640, color: i === 4 ? rgb(0, 0, 1) : rgb(1, 0, 0) });
    if (words) page.drawText(words, { x: 25, y: 560, size: 14 });
  }
  if (bookmark) {
    const root = doc.context.nextRef();
    const item = doc.context.register(
      doc.context.obj({
        Title: PDFString.of('Boilerplate'),
        Parent: root,
        Dest: [doc.getPage(0).ref, 'Fit'],
      }),
    );
    doc.context.assign(root, doc.context.obj({ Type: 'Outlines', First: item, Last: item, Count: 1 }));
    doc.catalog.set(PDFName.of('Outlines'), root);
  }
  return doc.save();
}

async function leaveReader(page, library) {
  if (!(await page.locator('body.controls').count()))
    await page.locator('.reveal').evaluate((b) => b.click());
  await page.locator('#back').click();
  await library.click();
}

async function onShelf(browser, url, bytes, expected, { name = 'book.pdf', checkResume = false } = {}) {
  const page = await browser.newPage({ viewport: { width: 1000, height: 800 } });
  try {
    // Hold the native scroll event until the first draw and save have both happened.
    await page.addInitScript(() => {
      window.opening = { pages: [], saved: [], hold: true };
      document.addEventListener(
        'scroll',
        (event) => {
          if (window.opening.hold && event.target.id === 'pdf') event.stopImmediatePropagation();
        },
        true,
      );
      new MutationObserver((records) => {
        for (const { target, oldValue } of records) {
          if (target.id !== 'stage') continue;
          if (oldValue !== null) window.opening.pages.push(oldValue);
          window.opening.pages.push(target.dataset.page);
        }
      }).observe(document, { subtree: true, attributeFilter: ['data-page'], attributeOldValue: true });
      const { add } = IDBObjectStore.prototype;
      IDBObjectStore.prototype.add = function (value, ...args) {
        if (this.name === 'outbox' && value.entity === 'progress')
          window.opening.saved.push(value.op.locator.canonical);
        return add.call(this, value, ...args);
      };
    });
    await page.goto(url + '/?local=1');
    const library = page.locator('nav').getByText('Library', { exact: true });
    await library.click();
    await page
      .locator('input[type=file]')
      .first()
      .setInputFiles({
        name,
        mimeType: 'application/pdf',
        buffer: Buffer.from(bytes),
      });
    await page.locator('#stage[data-ready]').waitFor();
    await page.waitForFunction(() => window.opening.saved.length > 0);
    const { pages, saved } = await page.evaluate(() => {
      window.opening.hold = false;
      return window.opening;
    });
    assert.deepEqual([...new Set(pages)], [String(expected - 1)], name + ' first draw');
    assert.deepEqual([...new Set(saved)], ['p:' + (expected - 1)], name + ' first save');
    await page
      .locator('.pdf-page[aria-label="Page ' + expected + '"] canvas:not(.preview)')
      .first()
      .waitFor();
    assert.equal(await page.locator('#stage').getAttribute('data-page'), String(expected - 1));
    if (checkResume) {
      const jumps = await page.evaluate(() => {
        const jump = (code) => {
          window.dispatchEvent(new KeyboardEvent('keydown', { code, key: code, cancelable: true }));
          return document.querySelector('#stage').dataset.page;
        };
        return [jump('Home'), jump('End')];
      });
      assert.deepEqual(jumps, ['0', '5'], 'fraction jumps update the page before the key handler returns');
      if (!(await page.locator('body.controls').count()))
        await page.locator('.reveal').evaluate((b) => b.click());
      await page.locator('.hud .title').click();
      const immediate = await page
        .locator('.toc button')
        .first()
        .evaluate((button) => {
          button.click();
          return document.querySelector('#stage').dataset.page;
        });
      assert.equal(immediate, '0', 'Page 1 is current before the click handler returns');
      await page.waitForFunction(() => window.opening.saved.at(-1) === 'p:0');
      await leaveReader(page, library);
      await page.locator('.shelf strong').getByText('Sea', { exact: true }).first().click();
      await page.locator('#stage[data-ready][data-page="0"]').waitFor();
      assert.equal(await page.locator('#pdf').evaluate((el) => el.scrollTop), 0);
      await page.locator('#pdf').evaluate((el) => (el.scrollTop = el.clientHeight * 2));
      await page.waitForFunction(() => Number(document.querySelector('#stage').dataset.page) > 0);
    }
    await leaveReader(page, library);
    return await page
      .locator('.shelf .cover img')
      .first()
      .evaluate(async (image) => {
        await image.decode();
        const canvas = document.createElement('canvas');
        canvas.width = image.naturalWidth;
        canvas.height = image.naturalHeight;
        const pen = canvas.getContext('2d');
        pen.drawImage(image, 0, 0);
        return { pixel: [...pen.getImageData(20, 20, 1, 1).data], image: canvas.toDataURL() };
      });
  } finally {
    await page.close();
  }
}

const site = await serve(resolve(import.meta.dirname, '../dist'));
try {
  for (const engine of [chromium, webkit]) {
    const browser = await engine.launch();
    try {
      for (const first of ['', 'Chapter One', 'About the Project Gutenberg License']) {
        const cover = await onShelf(browser, site.url, await fixture(first), 1);
        assert(cover.pixel[0] > 240 && cover.pixel[2] < 10, 'keep genuine first page');
      }
      for (const options of [
        {},
        { bookmark: true },
        { title: 'The Project Gutenberg eBook of Sea', xmp: 'River' },
        { title: null, name: 'Sea.pdf', checkResume: true },
        { title: null, xmp: 'Sea', name: 'River.pdf' },
        { title: 'Untitled', xmp: 'Sea', name: 'Sea.pdf' },
        { title: 'Sea.pdf', xmp: 'Sea', name: 'Sea.pdf' },
        { title: 'Document', xmp: 'Sea', name: 'River.pdf' },
        { title: 'Unknown', xmp: 'Sea', name: 'River.pdf' },
        { title: 'Microsoft Word - Sea.docx', xmp: 'Sea', name: 'River.pdf' },
        { title: 'Untitled', xmp: 'Document', name: 'Sea.pdf' },
      ]) {
        const pdf = await fixture('The Project Gutenberg eBook of Sea', options);
        const cover = await onShelf(browser, site.url, pdf, 5, options);
        assert(cover.pixel[2] > 240 && cover.pixel[0] < 10, 'skip distribution page');
      }
      console.log(
        engine.name(),
        'passed covers, title fallbacks, first draw and save, Page 1, resume and scrolling',
      );
      if (process.env.READWAN_CALCULUS_PDF) {
        const original = readFileSync(process.env.READWAN_CALCULUS_PDF);
        const book = await PDFDocument.load(original, { updateMetadata: false });
        const title = await PDFDocument.create();
        title.addPage((await title.copyPages(book, [4]))[0]);
        const reference = await onShelf(browser, site.url, await title.save(), 1);
        const withOutline = await onShelf(browser, site.url, original, 8);
        book.catalog.delete(PDFName.of('Outlines'));
        const withoutOutline = await onShelf(browser, site.url, await book.save(), 5);
        assert(
          withOutline.image === reference.image && withoutOutline.image === reference.image,
          'both shelf images must match Page 5 rendered on its own',
        );
        console.log(engine.name(), 'both Calculus covers match Page 5 pixel for pixel');
      }
    } finally {
      await browser.close();
    }
  }
} finally {
  await site.close();
}
