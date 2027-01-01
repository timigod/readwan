// Exercise the built app, including the real detector, PDF.js worker and vector tiles.
import assert from 'node:assert/strict';
import { PDFDocument, rgb } from 'pdf-lib';
import { chromium, webkit } from 'playwright';
import { answer, book, host, library } from '../e2e/stand-in.mjs';

async function comic() {
  const doc = await PDFDocument.create();
  const ink = rgb(0.02, 0.04, 0.09);
  for (const layout of ['cover', 'panels', 'panels', 'splash']) {
    const page = doc.addPage([600, 900]);
    if (layout !== 'panels') {
      page.drawRectangle({ width: 600, height: 900, color: ink });
      page.drawText(layout, { x: 80, y: 450, size: 42, color: rgb(1, 1, 1) });
      continue;
    }
    for (const [i, [x, y, width]] of [
      [24, 462, 264],
      [312, 462, 264],
      [24, 24, 552],
    ].entries()) {
      page.drawRectangle({
        x,
        y,
        width,
        height: 414,
        borderWidth: 5,
        borderColor: ink,
        color: rgb(0.18, 0.35, 0.45 + i / 6),
      });
      page.drawCircle({ x: x + 130, y: y + 105, size: 74, color: ink });
      page.drawEllipse({
        x: x + 130,
        y: y + 310,
        xScale: 98,
        yScale: 55,
        color: rgb(1, 1, 1),
        borderColor: ink,
        borderWidth: 3,
      });
      page.drawText(['Can you see it?', 'There!', 'A new moon.'][i], {
        x: x + 62,
        y: y + 305,
        size: 17,
        color: ink,
      });
    }
  }
  return Buffer.from(await doc.save());
}

async function openPdf(p) {
  const item = book('moon', 'Moon', 'pdf', {
    pageCount: 4,
    byteLength: file.length,
  });
  await answer(p.context(), library({ books: [item] }));
  await p.route('**/editions/moon/file', (route) =>
    route.fulfill({
      headers: { 'Content-Length': String(file.length) },
      contentType: 'application/pdf',
      body: file,
    }),
  );
  await p.goto(site.origin + '/#library');
  await p.locator('.shelf strong').getByText('Moon', { exact: true }).first().click();
}

async function defaults(browser, viewport, format) {
  const phone = viewport.width === 393;
  const p = await browser.newPage({ viewport, serviceWorkers: 'block' });
  p.setDefaultTimeout(60000);
  try {
    if (format === 'pdf') await openPdf(p);
    else {
      // Keep the sample CBZ and let the manifest identify its first page as a cover.
      await p.route('**/demo/books.json', async (route) => {
        const books = await (await route.fetch()).json();
        delete books.find((b) => b.format === 'comic').geometry[0].boxes;
        await route.fulfill({ json: books });
      });
      await p.goto(site.origin + '/?demo=1#library');
      await p.locator('.shelf strong').getByText('Low Orbit').first().click();
    }
    await p.locator('#stage[data-ready][data-page="0"][data-panel=null]').waitFor();
    await p.locator('.views:not([hidden])').waitFor({ state: 'attached' });
    await p.keyboard.press('ArrowRight');
    const stage = p.locator('#stage[data-page="1"]');
    await stage.waitFor();
    await p.getByText('Guided view', { exact: true }).waitFor({ state: 'attached' });
    assert.equal(await stage.getAttribute('data-panel'), phone ? '0' : 'null');
    assert.equal(await p.locator('#guided').getAttribute('aria-checked'), String(phone));
    if (!(await p.locator('body.controls').count())) await p.mouse.click(viewport.width / 2, viewport.height / 2);
    await p.locator('#guided').click();
    await p.locator(`#stage[data-panel="${phone ? 'null' : '0'}"]`).waitFor();
    await p.reload();
    await p.locator(`#stage[data-ready][data-page="1"][data-panel="${phone ? 'null' : '0'}"]`).waitFor();
    await p.locator('.views:not([hidden])').waitFor({ state: 'attached' });
    assert.equal(await p.locator('#guided').getAttribute('aria-checked'), String(!phone));
    console.log('PASS', browser.browserType().name(), format, viewport, 'cover, panel page and saved choice');
  } finally {
    await p.close();
  }
}

const file = await comic();
const site = await host();
try {
  for (const engine of [chromium, webkit]) {
    const browser = await engine.launch();
    try {
      for (const [width, height] of [[393, 852], [820, 1180], [1440, 900]]) {
        await defaults(browser, { width, height }, 'comic');
        await defaults(browser, { width, height }, 'pdf');
      }
      const p = await browser.newPage({
        viewport: { width: 393, height: 852 },
        hasTouch: true,
        isMobile: true,
        deviceScaleFactor: 3,
        serviceWorkers: 'block',
      });
      p.setDefaultTimeout(60000);
      await openPdf(p);
      const key = (code) => p.keyboard.press(code);
      const tap = () => p.touchscreen.tap(336, 380);
      const toggle = async () => {
        if (!(await p.locator('body.controls').count())) await p.touchscreen.tap(196, 426);
        await p.locator('#guided').tap();
      };
      const check = async (page, panel) => {
        await p.locator(`#stage[data-page="${page - 1}"][data-panel="${panel ? panel - 1 : null}"]`).waitFor();
        assert.equal(await p.locator('.shades.on').count(), Number(!!panel));
        if (panel)
          assert.match(
            await p.locator('.scrub-label').textContent(),
            new RegExp(`Page ${page} of 4 · Panel ${panel} of 3`),
          );
      };
      await p.locator('#stage[data-ready] #pdf').waitFor();
      // The next preview alone must make the switch available on the cover.
      await p.locator('.views:not([hidden])').waitFor({ state: 'attached' });
      // The cover stays whole. Stepping onto the panels needs no switch.
      await p.locator('body.controls').waitFor({ state: 'hidden' });
      await check(1, null);
      await tap();
      await check(2, 1);
      const sheet = p.locator('.pdf-page').nth(1);
      await sheet.locator('.textLayer').getByText('Can you see it?').waitFor();
      await p.waitForFunction(() => {
        const page = document.querySelectorAll('.pdf-page')[1];
        return (
          page.getBoundingClientRect().width > innerWidth * 1.9 &&
          [...page.querySelectorAll('canvas:not(.preview)')].some(
            (c) => Math.abs(c.width / c.getBoundingClientRect().width - devicePixelRatio) < 0.02,
          )
        );
      });
      await tap();
      await check(2, 2);
      await key('Space');
      await check(2, 3);
      await key('ArrowRight');
      await check(3, 1);
      await key('ArrowLeft');
      await check(2, 3);
      await p.mouse.move(320, 420);
      await p.mouse.down();
      await p.mouse.move(70, 420, { steps: 5 });
      await p.mouse.up();
      await check(3, 1);
      await toggle();
      await check(3, null);
      await toggle();
      await check(3, 1);
      await p.mouse.dblclick(196, 410);
      await check(3, null);
      await toggle();
      await check(3, 1);
      if (engine === chromium) {
        const session = await p.context().newCDPSession(p);
        for (const [type, points] of [
          ['touchStart', [140, 250]],
          ['touchMove', [90, 300]],
          ['touchEnd', []],
        ]) {
          await session.send('Input.dispatchTouchEvent', {
            type,
            touchPoints: points.map((x) => ({ x, y: 400 })),
          });
        }
        await check(3, null);
        await toggle();
        await check(3, 1);
      }
      for (let i = 0; i < 3; i++) await tap();
      await check(4, null);
      assert.equal(await p.locator('#guided').getAttribute('aria-checked'), 'true');
      await toggle();
      await key('ArrowLeft');
      await check(3, null);
      console.log('PASS', engine.name(), 'PDF cover, vector text, sharp tiles, panel steps, exits and splash');
    } finally {
      await browser.close();
    }
  }
} finally {
  await site.close();
}
