// Run after the app build. The sample catalogue and generated PDFs stay on this device.
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { build, preview } from 'vite';
const app = resolve(import.meta.dirname, '../../../app');
const require = createRequire(resolve(app, 'package.json'));
const { chromium } = require('playwright');
const { PDFDocument, PDFName, PDFHexString } = require('pdf-lib');
const host = await preview({ root: app, configFile: false, preview: { host: '127.0.0.1', port: 0 } });
const origin = 'http://127.0.0.1:' + host.httpServer.address().port;
const browser = await chromium.launch();
try {
  const page = await browser.newPage({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
    serviceWorkers: 'block',
  });
  page.setDefaultTimeout(6000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  const books = JSON.parse(readFileSync(resolve(app, 'dist/assets/demo/books.json')));
  const comic = books.find((b) => b.format === 'comic');
  const manga = books.find((b) => b.format === 'manga');
  comic.nextTitle = manga.title;
  comic.nextEditionId = manga.editionId;
  await page.route('**/assets/demo/books.json', (route) => route.fulfill({ json: books }));
  const ready = () => page.locator('#stage[data-ready]').waitFor();
  async function open(title) {
    await page.goto(origin + '/?demo=1');
    await page.locator('.shelf strong').getByText(title).click();
    await ready();
  }
  const tap = (x, y) => page.touchscreen.tap(x, y);
  const cdp = await page.context().newCDPSession(page);
  async function swipe(from, to, vertical = false) {
    const send = (type, pos) =>
      cdp.send('Input.dispatchTouchEvent', {
        type,
        touchPoints: pos == null ? [] : [vertical ? { x: 185, y: pos } : { x: pos, y: 420 }],
      });
    await send('touchStart', from);
    for (let i = 1; i <= 8; i++) await send('touchMove', from + ((to - from) * i) / 8);
    await send('touchEnd');
    await page.waitForTimeout(310);
  }
  const click = (selector) => page.locator(selector).click();
  const wait = (selector) => page.locator(selector).waitFor();
  // Replay the real offline outbox into an independent device namespace.
  const bundle = await build({
    configFile: false,
    logLevel: 'silent',
    build: {
      write: false,
      lib: { entry: resolve(import.meta.dirname, '../src/offline/store.ts'), formats: ['es'] },
    },
  });
  await page.goto(origin + '/?local=1');
  const sync = await page.evaluate(async (code) => {
    const { OfflineStore } = await import(URL.createObjectURL(new Blob([code], { type: 'text/javascript' })));
    const a = await OfflineStore.open({ account: 'test', namespace: 'first' });
    const b = await OfflineStore.open({ account: 'test', namespace: 'second' });
    const loc = { canonical: 'p:3', fraction: 0.6 };
    await a.addBookmark('test-book', loc, 'Fourth');
    await a.addBookmark('test-book', { canonical: 'p:0', fraction: 0 }, 'First');
    await a.addBookmark('test-book', loc, 'Fourth');
    let cursor = 0;
    async function transfer() {
      const { mutations } = await a.createSyncRequest();
      const rows = await a.snapshot();
      const changes = mutations.map(({ entity, editionId, key }) => ({
        entity,
        editionId,
        key,
        state: rows[entity + ':' + key],
        seq: ++cursor,
      }));
      await b.applySyncResponse({ cursor, changes, acked: [] });
      await a.applySyncResponse({ cursor, changes, acked: mutations.map((m) => m.mutationId) });
    }
    await transfer();
    const list = await b.listBookmarks('test-book');
    for (const id of list[1].ids) await a.deleteHighlight(id);
    await transfer();
    return [
      list.map((mark) => mark.name),
      (await b.listBookmarks('test-book')).map((mark) => mark.name),
      await b.listHighlights('test-book'),
    ];
  }, bundle[0].output[0].code);
  assert.deepEqual(sync, [['First', 'Fourth'], ['First'], []]);
  console.log('PASS bookmark ordering, deduplication, offline replay and removal across stores');
  await open('Low Orbit');
  await click('.views button[value=page]');
  await page.locator('.scrub input').press('End');
  await wait('#stage[data-page="1"]');
  assert.equal(await page.locator('.fin').count(), 0);
  await click('.turns button');
  await wait('#stage[data-page="0"]');
  await tap(195, 420);
  await wait('body.controls');
  await click('.hud .title');
  await page.locator('.toc button').last().click();
  await wait('#stage[data-page="1"]');
  assert.equal(await page.locator('.fin').count(), 0);
  await click('.turns button');
  await wait('#stage[data-page="0"]');
  await tap(195, 420);
  await swipe(370, 85);
  await wait('#stage[data-page="0"]');
  await swipe(305, 65);
  await wait('#stage[data-page="1"]');
  await wait('body:not(.controls)');
  await swipe(75, 305);
  await wait('#stage[data-page="0"]');
  await tap(195, 420);
  await click('.views button[value=panels]');
  const [first, last] = comic.geometry.map((page) => page.boxes.length);
  for (let i = 0; i < first; i++) await tap(310, 400);
  await wait('#stage[data-page="1"][data-panel="0"]');
  assert.equal(await page.locator('.fin').count(), 0);
  for (let i = 1; i < last; i++) await tap(310, 400);
  await wait('#continue');
  assert.equal(await page.locator('#continue').textContent(), 'Continue to Harbour Cat');
  await click('#continue');
  await wait('.hud .title strong:text("Harbour Cat")');
  await ready();
  await click('.aa');
  await click('#shift');
  await wait('#shift[aria-checked=true]');
  await click('.panel header button');
  await swipe(20, 310);
  await wait('#stage[data-page="0"]');
  await swipe(70, 305);
  await wait('.fin');
  await click('#library');
  await wait('.shelf');
  await open('Moonlit Laundry');
  await swipe(600, 380, true);
  await wait('body:not(.controls)');
  await page.waitForFunction(() => document.querySelector('.strip').scrollTop > 0);
  // End the native fling before starting a new wheel gesture.
  await tap(185, 410);
  await page.mouse.move(195, 430);
  await page.mouse.wheel(0, 6000);
  await wait('.fin');
  await click('#library');
  await wait('.shelf');
  console.log('PASS scrub exclusion, next edition, RTL, spread switch and strip end');

  const pdf = await PDFDocument.load(readFileSync(resolve(app, 'dist/assets/demo/walden.pdf')));
  const ctx = pdf.context;
  const outline = ctx.obj({ Type: 'Outlines', Count: 1 });
  const root = ctx.register(outline);
  const item = ctx.register(
    ctx.obj({
      Title: PDFHexString.fromText('The ridge'),
      Parent: root,
      Dest: [pdf.getPage(2).ref, 'Fit'],
    }),
  );
  outline.set(PDFName.of('First'), item);
  outline.set(PDFName.of('Last'), item);
  pdf.catalog.set(PDFName.of('Outlines'), root);
  async function upload(file) {
    await page.goto(origin + '/?local=1');
    await page
      .locator('input[type=file]')
      .first()
      .setInputFiles({
        name: 'Outline.pdf',
        mimeType: 'application/pdf',
        buffer: Buffer.from(await file.save()),
      });
    await ready();
  }
  await upload(pdf);
  await click('.hud .title');
  assert.equal(await page.locator('.toc button').count(), 1);
  await page.getByText('The ridge', { exact: true }).click();
  await wait('#stage[data-page="2"]');
  await click('.turns button');
  await wait('#stage[data-page="0"]');
  await click('#find');
  await page.locator('.panel input').fill('last light');
  await click('.toc mark');
  await wait('#stage[data-fraction="1"]');
  assert.equal(await page.locator('.fin').count(), 0);
  await click('.turns button');
  await wait('#stage[data-page="0"]');
  const width = () => page.locator('.pdf-pages').evaluate((el) => el.offsetWidth);
  const base = await width();
  await tap(186, 400);
  await tap(186, 400);
  await page.waitForFunction((w) => document.querySelector('.pdf-pages').offsetWidth === w * 2, base);
  const send = (type, dx) =>
    cdp.send('Input.dispatchTouchEvent', {
      type,
      touchPoints: dx
        ? [
            { x: 190 - dx, y: 410 },
            { x: 190 + dx, y: 410 },
          ]
        : [],
    });
  await send('touchStart', 120);
  await send('touchMove', 95);
  await send('touchMove', 60);
  await send('touchEnd');
  await page.waitForFunction((w) => document.querySelector('.pdf-pages').offsetWidth === w, base);
  await page.locator('#pdf').evaluate((el) => (el.scrollTop = 0));
  await swipe(600, 430, true);
  await page.waitForFunction(() => document.querySelector('#pdf').scrollTop > 0);
  await wait('body:not(.controls)');
  const scan = await PDFDocument.create();
  scan.addPage([400, 800]).drawRectangle({ x: 20, y: 20, width: 120, height: 100 });
  await upload(scan);
  await click('#find');
  await page.locator('.panel input').fill('hello');
  await page.getByText('This PDF has no searchable text').waitFor();
  assert.deepEqual(errors, []);
  console.log('PASS PDF outline, searchable text, return, double tap, pinch and scans');
} finally {
  await browser.close();
  await host.close();
}
