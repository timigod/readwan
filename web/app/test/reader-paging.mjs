// Run against the built app. Exercise both HTTP range responses and a server that ignores Range.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { chromium, webkit } from 'playwright';
import { PDFDocument } from 'pdf-lib';
import sharp from 'sharp';
import { host, library, answer, book } from '../e2e/stand-in.mjs';

const site = await host();
const pdf = await PDFDocument.create();
for (let i = 0; i < 8; i++) {
  const page = pdf.addPage(i % 2 ? [680, 420] : [410, 680]);
  page.drawText(i === 5 ? 'A lighthouse' : 'An island', { x: 50, y: 260, size: 36 });
}
const file = Buffer.from(await pdf.save());
const epub = readFileSync('dist/assets/demo/moby-dick.epub');
const art = sharp('dist/assets/demo/low-orbit.jpg').resize(1988, 3057, { fit: 'fill' });
const full = await art.jpeg().toBuffer();
const fit = await sharp(full).resize(1200).jpeg().toBuffer();
const pages = Array.from({ length: 8 }, (_, index) => ({ index, width: 1988, height: 3057 }));
const controls = (p, shown) =>
  p.waitForFunction((wanted) => document.body.matches('.controls') === wanted, shown);
// Stay in the middle third, clear of the live highlight in the center of page 6.
const center = (p) => p.touchscreen.tap(196, 320);
const go = (p, n) => p.locator('#stage[data-page="' + n + '"]').waitFor();
// Keep a large unused stream between the page contents and the cross-reference table.
// A resumed open must reach the saved page without reading the middle of the file.
async function resumeRange(browser) {
  const doc = await PDFDocument.load(file);
  doc.context.register(doc.context.stream(new Uint8Array(4 << 20)));
  const body = Buffer.from(await doc.save({ useObjectStreams: false }));
  const item = book('remote', 'Island', 'pdf', {
    pageCount: 8,
    byteLength: body.length,
    progress: {
      resumeLocator: { canonical: 'p:5', fraction: 5 / 7 },
      completed: false,
      updatedAt: Date.now(),
    },
  });
  const p = await browser.newPage({ viewport: { width: 393, height: 852 }, serviceWorkers: 'block' });
  let transferred = 0;
  try {
    await answer(p.context(), library({ books: [item] }));
    await p.route('**/editions/remote/file', (route) => {
      const range = route
        .request()
        .headers()
        .range?.match(/^bytes=(\d+)-(\d+)$/);
      if (!range) return route.fulfill({ status: 416 });
      const bytes = body.subarray(+range[1], +range[2] + 1);
      transferred += bytes.length;
      return route.fulfill({
        status: 206,
        contentType: 'application/pdf',
        headers: { 'Content-Range': 'bytes ' + range[1] + '-' + range[2] + '/' + body.length },
        body: bytes,
      });
    });
    await p.goto(site.origin + '/#library');
    await p.locator('.shelf strong').getByText('Island').first().click();
    await p.locator('#stage[data-ready][data-page="5"] .pdf-page').nth(5).locator('canvas.preview').waitFor();
    assert.equal(await p.locator('.pdf-page').first().locator('canvas').count(), 0);
    assert(transferred > 0 && transferred < 2 << 20);
    console.log('PASS', browser.browserType().name(), '206 resume on page 6', transferred, 'of', body.length);
  } finally {
    await p.context().close();
  }
}

async function walk(browser, format) {
  const p = await browser.newPage({
    viewport: { width: 393, height: 852 },
    deviceScaleFactor: 3,
    hasTouch: true,
    isMobile: true,
    serviceWorkers: 'block',
  });
  p.setDefaultTimeout(60000);
  const name = browser.browserType().name() + '-' + format;
  const requests = [];
  const images = [];
  try {
    const item = book('test', 'Island', format, { pageCount: format === 'epub' ? 0 : 8 });
    await answer(p.context(), library({ books: [item] }));
    await p.route('**/editions/test/file', (route) => {
      const r = route.request();
      requests.push([r.method(), r.headers().range]);
      const body = format === 'epub' ? epub : file;
      return route.fulfill({
        body: r.method() === 'HEAD' ? undefined : body,
        headers: { 'Content-Length': String(body.length) },
        contentType: format === 'pdf' ? 'application/pdf' : 'application/epub+zip',
      });
    });
    await p.route('**/editions/test/manifest', (route) =>
      route.fulfill({ json: { ...item, chapters: [{ pages }] } }),
    );
    await p.route('**/editions/test/pages/**', (route) => {
      const url = new URL(route.request().url());
      images.push(url);
      return route.fulfill({ body: url.search ? fit : full, contentType: 'image/jpeg' });
    });
    await p.goto(site.origin + '/#library');
    const tile = p.locator('.shelf strong').getByText('Island').first();
    await tile.tap();
    await p.locator('#stage[data-ready]').waitFor();
    await controls(p, false);
    if (format === 'pdf') {
      assert.deepEqual(requests, [
        ['HEAD', undefined],
        ['GET', 'bytes=0-' + (file.length - 1)],
      ]);
      for (const [key, at] of [
        ['ArrowRight', 1],
        ['Space', 2],
        ['ArrowLeft', 1],
      ]) {
        await p.keyboard.press(key);
        await go(p, at);
        await p.locator('.pdf-page').nth(at).locator('canvas.preview').waitFor();
        await p.waitForFunction(
          (i) =>
            Math.abs(
              document.querySelectorAll('.pdf-page')[i].getBoundingClientRect().top * 2 +
                document.querySelectorAll('.pdf-page')[i].getBoundingClientRect().height -
                innerHeight,
            ) < 1,
          at,
        );
      }
      await center(p);
      await p.locator('#find').tap();
      await p.getByRole('searchbox').fill('lighthouse');
      await p.locator('.hit').tap();
      await go(p, 5);
      await p.locator('.pdf-page').nth(5).locator('.textLayer span').first().waitFor();
      await p.waitForFunction(() => !CSS.highlights || CSS.highlights.has('readwan-match'));
      assert.equal(
        await p
          .locator('.pdf-page')
          .nth(5)
          .locator('.textLayer')
          .evaluate((el) => {
            getSelection().selectAllChildren(el);
            return getSelection().toString().trim();
          }),
        'A lighthouse',
      );
      await p.locator('#pop .ink').first().tap();
      await p.locator('.pdf-page').nth(5).locator('.pdf-mark').first().waitFor();
      await p.keyboard.press('ArrowLeft');
      await go(p, 4);
      await p.locator('.pdf-page').nth(4).locator('canvas.preview').waitFor();
      await p.waitForTimeout(450);
      const pinch = async (factor) =>
        p.locator('#pdf').evaluate((el, factor) => {
          const fire = (type, span) => {
            const e = new Event(type, { bubbles: true, cancelable: true });
            Object.defineProperty(e, 'touches', {
              value: span
                ? [
                    { clientX: 196 - span, clientY: 426 },
                    { clientX: 196 + span, clientY: 426 },
                  ]
                : [],
            });
            el.dispatchEvent(e);
          };
          fire('touchstart', 70);
          fire('touchmove', 70 * factor);
          fire('touchend', 0);
        }, factor);
      const pageWidth = () =>
        p
          .locator('.pdf-page')
          .nth(4)
          .evaluate((el) => el.getBoundingClientRect().width);
      const width = await pageWidth();
      await pinch(2);
      assert(Math.abs((await pageWidth()) - 2 * width) < 1);
      await pinch(0.5);
      assert(Math.abs((await pageWidth()) - width) < 1);
      await go(p, 4);
      await p.locator('#pdf').evaluate((el) => {
        el.scrollTop += el.clientHeight * 0.7;
      });
      await p.waitForFunction(() => {
        const el = document.querySelector('#pdf');
        return el.scrollTop === el.clientHeight * 5;
      });
      await go(p, 5);
      await center(p);
      await p.locator('.aa').tap();
      await p.locator('#crop').tap();
      await p.waitForFunction(() => document.querySelector('#crop')?.ariaChecked === 'true');
      await p.keyboard.press('Escape');
      if (await p.locator('body.controls').count()) await center(p);
      await p.locator('.pdf-page').nth(5).locator('.pdf-mark').first().waitFor();
      // The wide, cropped sheet has blank space above it at fit. Zooming
      // from there must not move the saved location onto the previous page.
      await p.waitForTimeout(450);
      await p.locator('#pdf').evaluate((el) => {
        for (let i = 0; i < 2; i++)
          el.dispatchEvent(new MouseEvent('click', { clientX: 196, clientY: 320, bubbles: true }));
      });
      await p.locator('#pdf:not(.fitted)').waitFor();
      await p.waitForTimeout(450);
      await go(p, 5);
      await p.keyboard.press('Escape');
      await p.locator('#pdf.fitted').waitFor();
      await go(p, 5);
      assert.equal(requests.length, 2);
    } else {
      await p.locator('.scrub input').evaluate((input) => {
        input.value = 650;
        input.dispatchEvent(new Event('change'));
      });
      if (format === 'epub')
        await p.waitForFunction(() => parseInt(document.querySelector('.folio').textContent) >= 5);
      else if (format === 'webtoon')
        await p.waitForFunction(() => +document.querySelector('#stage').dataset.fraction > 0.5);
      else await go(p, 5);
      if (format !== 'epub') {
        const requested = (url) => /\/pages\/[45]$/.test(url.pathname);
        const url = images.find(requested) ?? new URL((await p.waitForRequest((r) => requested(new URL(r.url())))).url());
        assert.equal(url.searchParams.get('w'), '1179');
      }
    }
    await controls(p, false);
    await p.waitForTimeout(500);
    if (format === 'comic') {
      const original = p.waitForRequest((r) => r.url().endsWith('/pages/5'));
      await p.locator('canvas.paged').evaluate((el) => {
        const tap = () => {
          for (const type of ['pointerdown', 'pointerup'])
            el.dispatchEvent(
              new PointerEvent(type, {
                bubbles: true,
                pointerId: 3,
                clientX: 196,
                clientY: 426,
                isPrimary: true,
                pointerType: 'touch',
                button: 0,
                buttons: type === 'pointerdown' ? 1 : 0,
              }),
            );
        };
        const capture = el.setPointerCapture;
        el.setPointerCapture = () => {};
        try {
          tap();
          tap();
        } finally {
          el.setPointerCapture = capture;
        }
      });
      await original;
      await p.keyboard.press('Escape');
      await controls(p, false);
    }
    const spot = () => p.locator('.scrub-label span').first().textContent();
    const before = await spot();
    await p.touchscreen.tap(25, 88);
    await controls(p, true);
    const back = p.locator('#back');
    await back.waitFor();
    assert(await back.evaluate((button) => {
      const box = button.getBoundingClientRect();
      return button.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
    }), 'Library should be on screen and tappable as soon as controls appear');
    await p.waitForTimeout(400);
    assert.equal(await spot(), before);
    const box = await back.boundingBox();
    assert(box.y >= 0 && box.width >= 44 && box.height >= 44);
    assert(await back.locator('span').isVisible());
    if (process.env.READWAN_SCREENS)
      await p.screenshot({ path: process.env.READWAN_SCREENS + '/' + name + '-exit.png', scale: 'css' });
    await center(p);
    await controls(p, false);
    await p.waitForTimeout(450);
    await center(p);
    await controls(p, true);
    assert.equal(await spot(), before);
    // Exercise a separate tap, outside the center double-tap zoom interval.
    await p.waitForTimeout(450);
    await center(p);
    await controls(p, false);
    await p.waitForTimeout(450);
    await p.touchscreen.tap(30, 103);
    await controls(p, true);
    assert.equal(await spot(), before);
    await back.tap();
    await tile.waitFor();
    console.log('PASS', name, before, box);
  } catch (e) {
    if (process.env.READWAN_SCREENS)
      await p.screenshot({ path: process.env.READWAN_SCREENS + '/' + name + '-failure.png', scale: 'css' });
    console.error(
      'FAIL',
      name,
      e,
      await p
        .locator('body')
        .innerText()
        .then((s) => s.slice(0, 200)),
      requests,
      images.map((u) => u.search),
    );
    process.exitCode = 1;
  } finally {
    await p.context().close();
  }
}
try {
  for (const engine of [chromium, webkit]) {
    if (process.argv[2] && engine.name() !== process.argv[2]) continue;
    const browser = await engine.launch();
    try {
      if (!process.argv[3] || process.argv[3] === 'pdf') await resumeRange(browser);
      for (const format of ['comic', 'epub', 'pdf', 'manga', 'webtoon'])
        if (!process.argv[3] || format === process.argv[3]) await walk(browser, format);
    } finally {
      await browser.close();
    }
  }
} finally {
  await site.close();
}
