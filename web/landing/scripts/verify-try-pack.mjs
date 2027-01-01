/** Opens the built demo in the real reader, in Chromium and WebKit, and reads from all five books. */
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { chromium, webkit } from 'playwright';
import sharp from 'sharp';
import { serve } from './serve.mjs';

const root = resolve(import.meta.dirname, '..');
const folder = join(root, 'dist-try');
if (!existsSync(join(folder, 'index.html'))) throw new Error('Run `npm run try-pack` first, after building web/app');
const screens = process.env.SCREENS ?? join(root, '.try-pack/screens');
mkdirSync(screens, { recursive: true });
const books = JSON.parse(readFileSync(join(folder, 'assets/demo/books.json'), 'utf8'));
assert.deepEqual(books.map((book) => book.format), ['manga', 'comic', 'webtoon', 'epub', 'pdf']);

// A chapter may not run scripts, so its frame refuses the listener a scripted click tries to add. That refusal is the message.
const SANDBOX = /^Blocked script execution in '[^']*\/render-epub\/[^']*' because the document's frame is sandboxed/;

async function read(engine, type, [view, width, height]) {
  const site = await serve(folder);
  const browser = await type.launch();
  const where = `${engine} ${view}`;
  try {
    const robots = await fetch(site.url + '/robots.txt');
    assert.equal(robots.status, 200);
    assert.match(robots.headers.get('content-type'), /^text\/plain/);
    assert.equal(await robots.text(), 'User-agent: *\nAllow: /\n');
    const context = await browser.newContext({ viewport: { width, height }, hasTouch: view === 'phone' });
    const page = await context.newPage();
    page.setDefaultTimeout(45_000);
    const problems = [];
    page.on('console', (message) => message.type() === 'error' && !SANDBOX.test(message.text()) && problems.push(message.text()));
    page.on('pageerror', (error) => problems.push(error.message));
    const picture = (name) => page.screenshot({ path: join(screens, `try-${name}-${engine}-${view}.png`) });
    const wait = (selector) => page.locator(selector).first().waitFor();
    const stage = (name) => page.locator('#stage').getAttribute('data-' + name);
    /** The page is painted on a canvas, so a picture of the screen is the only proof it is there. */
    const drawn = async (name) => {
      for (let tries = 0; ; tries++) {
        const { channels } = await sharp(await page.screenshot({ clip: { x: width / 4, y: height / 4, width: width / 2, height: height / 2 } })).stats();
        if (channels[0].stdev > 12) return;
        assert(tries < 40, `${where} ${name} stayed blank`);
        await page.waitForTimeout(500);
      }
    };
    const controls = async (on) => {
      await page.locator('.reveal').evaluate((button, on) => {
        if (document.body.classList.contains('controls') !== on) button.click();
        // Focus in the same turn so the opening timer cannot hide the bar before the next click.
        if (on) document.querySelector('.demo button[aria-pressed=true]').focus({ preventScroll: true });
      }, on);
      if (on) await page.locator('.hud.top .aa').waitFor();
    };
    const choose = async (format) => {
      await controls(true);
      await page.locator('.demo button').nth(books.findIndex((book) => book.format === format)).click();
      await page.locator(`.demo button:nth-child(${books.findIndex((book) => book.format === format) + 1})[aria-pressed=true]`).waitFor({state:"attached"});
      await wait('#stage[data-ready]');
    };

    // The bare address opens the samples.
    await page.goto(site.url);
    await wait('[data-book]');
    assert.equal(new URL(page.url()).search, '?demo=1');
    for (const book of books) await page.getByText(book.title).first().waitFor({ state: 'attached' }).catch(() => assert.fail(`${where} shelf has no ${book.title}`));
    // Every book wears a real picture. A book without one gets a cloth jacket with its name on it, and none may.
    for (const book of books) {
      const name = `${where} ${book.title}`;
      await page.locator(`[data-book="${book.editionId}"] .cover img`).first().waitFor();
      await page.waitForFunction((id) => !document.querySelector(`[data-book="${id}"] .cloth`), book.editionId); // the jacket fades out under the picture
      await page.locator(`[data-book="${book.editionId}"] .cover img`).evaluateAll((images) =>
        Promise.all(images.map((image) => image.decode())));
      // A decoded image can still draw blank in WebKit. Keep the predicate synchronous
      // so Playwright samples every copy again on the next frame until it has pixels.
      const painted = await page.waitForFunction((id) => {
        const images = [...document.querySelectorAll(`[data-book="${id}"] .cover img`)];
        if (!images.length || images.some((image) => !image.complete)) return false;
        const covers = images.map((image) => {
          const { width, height } = image.getBoundingClientRect();
          const canvas = Object.assign(document.createElement('canvas'), { width: 32, height: 48 }), pen = canvas.getContext('2d');
          pen.drawImage(image, 0, 0, 32, 48);
          const light = [...pen.getImageData(0, 0, 32, 48).data].filter((_, i) => i % 4 === 1), mean = light.reduce((a, b) => a + b) / light.length;
          return { complete: image.complete, natural: image.naturalWidth, width, height, spread: Math.sqrt(light.reduce((sum, v) => sum + (v - mean) ** 2, 0) / light.length) };
        });
        return covers.every((cover) => cover.spread > 4) && covers;
      }, book.editionId, { timeout: 3000 }).catch((error) => {
        if (error.name === 'TimeoutError') assert.fail(`${name} has a blank cover`);
        throw error;
      });
      const covers = await painted.jsonValue();
      await painted.dispose();
      assert(covers.length > 0, `${name} has no cover`);
      for (const cover of covers) {
        assert(cover.complete && cover.natural > 100, `${name} has a cover ${cover.natural} px wide`);
        assert(cover.width > 40 && cover.height > 40, `${name} shows its cover at ${cover.width} by ${cover.height}`);
        assert(cover.spread > 4, `${name} has a blank cover`);
      }
    }
    await page.waitForFunction(() => navigator.serviceWorker.ready.then(() => true));
    await page.waitForFunction(() => caches.match('/manifest.webmanifest').then(Boolean)).catch(() => assert.fail(`${where} did not save the app for offline use`));
    const installed = await page.evaluate(async () => {
      const assets = await Promise.all((await caches.keys()).map(async (key) => (await caches.open(key)).keys()));
      return assets.flat().map((request) => new URL(request.url).pathname);
    });
    assert.deepEqual(installed.filter((path) => /^\/assets\/(dict|dictionaries)\//.test(path)), []);
    assert(installed.includes('/assets/demo/books.json'), 'The offline shelf needs the demo index');
    assert(!installed.includes('/assets/pdf.pack'), 'PDF resources were cached twice');
    await picture('shelf');

    // Manga: the left arrow is forwards.
    await page.locator(`[data-book="${books[0].editionId}"]`).first().evaluate((link) => link.click());
    await wait('#stage[data-ready] .paged');
    assert.equal(await stage('page'), '0');
    for (let i = 0; i < 4; i++) {
      const before = await stage('page');
      await page.keyboard.press('ArrowLeft');
      await page.waitForFunction((n) => Number(document.querySelector('#stage').dataset.page) > Number(n), before);
    }
    await drawn('manga');
    await picture('manga');

    // Little Nemo starts with a wide strip. Show the whole page before entering Guided View.
    await choose('comic');
    await wait('.paged');
    await wait('#stage[data-guided=false][data-page="0"][data-panel=null]');
    await controls(true);
    const guided = page.locator('[role=switch][aria-label="Guided view"]');
    await guided.click();
    await wait('#stage[data-guided=true][data-page="0"][data-panel="0"]');
    await wait('.shades.on');
    await controls(false);
    await page.waitForFunction(() => {
      const bar = document.querySelector('.demo');
      if (!bar) return true;
      const r = bar.getBoundingClientRect();
      return r.bottom <= 1 || getComputedStyle(bar).opacity === '0';
    });
    await drawn('comic first panel');
    await picture('comic-first');
    // The whole page is one press away, and so is the way back.
    await controls(true);
    assert.match(await page.locator('.scrub-label span').first().textContent(), /^Page 1 of \d+ · Panel 1 of \d+$/, where);
    await guided.click();
    await wait('#stage[data-guided=false][data-panel=null]');
    assert.match(await page.locator('.scrub-label span').first().textContent(), /^Page 1 of \d+$/, where);
    await drawn('comic whole page');
    await guided.click();
    await wait('#stage[data-guided=true][data-panel="0"]');
    await page.evaluate(() => document.activeElement?.blur()); // arrow keys belong to a focused button
    await controls(false);
    const panels = [];
    for (let i = 0; i < 3; i++) {
      await page.keyboard.press('ArrowRight');
      await page.waitForTimeout(500);
      panels.push(`${await stage('page')}:${await stage('panel')}`);
    }
    assert.deepEqual(panels, ['0:1', '0:2', '0:3'], `${where} panels: ${panels}`);
    await drawn('comic');
    await picture('comic');

    // Webtoon: one strip, longer than the screen, with nothing between its parts.
    await choose('webtoon');
    await wait('.strip canvas');
    await page.waitForFunction(() => document.querySelector('.strip').scrollHeight > document.querySelector('.strip').clientHeight * 2).catch(() => {}); // measured and named below
    const strip = await page.locator('.strip').evaluate((el) => ({ long: el.scrollHeight, screen: el.clientHeight }));
    assert(strip.long > strip.screen * 2, `${where} strip is ${strip.long} long`);
    await page.locator('.strip').evaluate((el) => el.scrollTo(0, (el.scrollHeight - el.clientHeight) * 0.92));
    await drawn('webtoon');
    await picture('webtoon');

    // Book: chapter five, and its footnote in place.
    await choose('epub');
    await wait('#stage iframe');
    await controls(true);
    await page.locator('.hud .title').click();
    const chapters = page.locator('.toc button');
    await chapters.first().waitFor();
    assert((await chapters.count()) > 24, `${where} book has ${await chapters.count()} chapters`);
    await chapters.filter({ hasText: /^(V|5)$|Chapter (V|5)$/ }).first().evaluate((button) => button.click());
    if (await page.locator('.panel:not([hidden])').count()) await page.locator('.panel [aria-label=Close]').click();
    await controls(false);
    // Chapters sit in frames of their own, a few at a time.
    let mark;
    for (let tries = 0; !mark; tries++) {
      for (const frame of page.frames()) if (await frame.locator('#noteref-1').count().catch(() => 0)) mark = frame.locator('#noteref-1');
      assert(mark || tries < 60, `${where} never opened chapter five`);
      if (!mark) await page.waitForTimeout(500);
    }
    const shown = async () => {
      const box = await mark.boundingBox();
      return box && box.x > 0 && box.x < width - 10;
    };
    await page.evaluate(() => document.activeElement?.blur()); // arrow keys belong to a focused button
    for (let i = 0; i < 14 && !(await shown()); i++) {
      await page.keyboard.press('ArrowRight');
      await page.waitForTimeout(500);
    }
    await mark.click();
    await page.frameLocator('#stage iframe').locator('#note.shown').waitFor();
    for (let tries = 0; ; tries++) {
      const notes = await Promise.all(page.frames().map((frame) => frame.locator('body').innerText({ timeout: 1000 }).catch(() => '')));
      if (notes.some((words) => words.length < 400 && words.includes('Ancient Mariner'))) break;
      assert(tries < 40, `${where} footnote never opened`);
      await page.waitForTimeout(500);
    }
    await page.waitForTimeout(400);
    await picture('book');

    // Match the visible page, since the viewer also renders neighbouring pages.
    await choose('pdf');
    const pdf = books.find((book) => book.format === 'pdf');
    assert.equal(pdf.openingPage, 12, where);
    await wait(`#stage[data-page="${pdf.openingPage - 1}"]`);
    const chapter = page.locator(`.pdf-page[aria-label="Page ${pdf.openingPage}"]`);
    await chapter.locator('.textLayer span').first().waitFor();
    await chapter.locator('.pdf-sheet canvas:not(.preview)').first().waitFor();
    const text = await chapter.locator('.textLayer').textContent();
    assert.match(text, /TO DELIVER YOU FROM THE PRELIMINARY/i, where);
    assert.match(text, /a little bit of/i, where);
    // The page paints before the outline finishes resolving chapter destinations.
    await page.locator('.scrub-label span').filter({ hasText: /^Page 12 of 292 · Chapter I$/ }).waitFor({ state: 'attached' });
    await drawn('PDF chapter one');
    await controls(true);
    await picture('pdf');

    // Without a connection the shelf still opens.
    await site.close();
    if (engine === 'chromium') await context.setOffline(true);
    assert.deepEqual(problems, [], where);
    await page.goto(site.url + '/?demo=1', { waitUntil: 'domcontentloaded' });
    await wait('[data-book]');
    await page.locator(`[data-book="${books[1].editionId}"]`).first().evaluate((link) => link.click());
    await wait('#stage[data-ready] .paged');
    await drawn('comic without a connection');
    await choose('epub');
    await page.waitForFunction(() => {
      const reader = document.querySelector('#stage iframe')?.contentWindow?.readwanRenderer;
      return reader?.current?.view.renderer.getContents().some(({doc}) => doc.body?.textContent?.trim().length > 100);
    });
    await choose('pdf');
    await wait('.textLayer span');
    await wait('.pdf-sheet canvas:not(.preview)');
    await drawn('PDF without a connection');
    console.log(`PASS ${where}: shelf with ${books.length} real covers, manga, comic (${panels.join(' ')}), webtoon, book with footnote, PDF text, offline comic, EPUB and PDF`);
  } finally {
    await browser.close();
    await site.close().catch(() => {});
  }
}

const only = process.argv[2]; // `node scripts/verify-try-pack.mjs webkit` runs one engine
const results = [];
const views = [['desktop', 1280, 820], ['phone', 390, 844]];
for (const [engine, type] of Object.entries({ chromium, webkit })) {
  if (only && engine !== only) continue;
  results.push(...await Promise.allSettled(views.map((view) => read(engine, type, view))));
}
for (const result of results) if (result.status === 'rejected') console.error('FAIL', result.reason);
process.exitCode = results.some((result) => result.status === 'rejected') ? 1 : 0;
