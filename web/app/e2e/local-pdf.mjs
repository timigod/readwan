// Run against the built app. READWAN_CALCULUS_PDF optionally checks the pinned try-pack edition.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { PDFDocument, PDFName, PDFString, rgb } from 'pdf-lib';
import { chromium, webkit } from 'playwright';
import { serve } from '../../landing/scripts/serve.mjs';

async function fixture(first, bookmark = false) {
  const doc = await PDFDocument.create();
  doc.setTitle('Sea');
  for (const [i, words] of [first, 'Notes', 'Sea', 'Imprint', 'Sea: Poems', 'Chapter One'].entries()) {
    const page = doc.addPage([420, 640]);
    page.drawRectangle({ width: 420, height: 640, color: i === 0 ? rgb(1, 0, 0) : rgb(0, 0, 1) });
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

async function onShelf(browser, url, bytes, expected) {
  const page = await browser.newPage({ viewport: { width: 1000, height: 800 } });
  try {
    await page.goto(url + '/?local=1');
    const library = page.locator('nav').getByText('Library', { exact: true });
    await library.click();
    await page
      .locator('input[type=file]')
      .first()
      .setInputFiles({
        name: 'book.pdf',
        mimeType: 'application/pdf',
        buffer: Buffer.from(bytes),
      });
    await page.locator('#stage[data-ready]').waitFor();
    await page
      .locator('.pdf-page[aria-label="Page ' + expected + '"] canvas:not(.preview)')
      .first()
      .waitFor();
    assert.equal(await page.locator('#stage').getAttribute('data-page'), String(expected - 1));
    if (!(await page.locator('body.controls').count()))
      await page.locator('.reveal').evaluate((b) => b.click());
    await page.locator('#back').click();
    await library.click();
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
      for (const bookmark of [false, true]) {
        const pdf = await fixture('The Project Gutenberg eBook of Sea', bookmark);
        const cover = await onShelf(browser, site.url, pdf, 5);
        assert(cover.pixel[2] > 240 && cover.pixel[0] < 10, 'skip distribution page');
      }
      console.log(engine.name(), 'passed genuine cover, first chapter, mention, no outline and notices only');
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
