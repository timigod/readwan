// Run after npm --prefix web/app run build. Uses the shipped bundle and disposable browser storage.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { preview } from 'vite';
const app = resolve(import.meta.dirname, '../../../app');
const require = createRequire(resolve(app, 'package.json'));
const { chromium, webkit } = require('playwright');
const { unzipSync, zipSync, strFromU8, strToU8 } = require('fflate');
const host = await preview({ root: app, configFile: false, preview: { host: '127.0.0.1', port: 0 } });
const origin = 'http://127.0.0.1:' + host.httpServer.address().port;
const fixture = unzipSync(readFileSync(resolve(app, 'dist/assets/demo/moby-dick.epub')));
const replace = (name, find, to) => (fixture[name] = strToU8(strFromU8(fixture[name]).replace(find, to)));
replace(
  'book.opf',
  '<manifest>',
  '<manifest><item id="plate" href="tp01.xhtml" media-type="application/xhtml+xml"/>',
);
replace('book.opf', '<spine>', '<spine><itemref idref="plate"/>');
replace('nav.xhtml', 'Cetology', 'Chapter 1');
replace('nav.xhtml', '<ol>', '<ol><li><a href="tp01.xhtml">Title Page</a></li>');
const doc = (body) =>
  strToU8(
    `<html xmlns="http://www.w3.org/1999/xhtml"><head><title>Test</title></head><body>${body}</body></html>`,
  );
fixture['tp01.xhtml'] = doc('<img alt="Plate" style="width:100%" src="art.jpg"/>');
fixture['chapter.xhtml'] = doc(
  '<img alt="Map" width="100" height="90" src="art.jpg"/><p>Chapter one.</p>' +
    '<p>There is a long way to go before reaching the end of this chapter.</p>'.repeat(90),
);
fixture['note.xhtml'] = doc('<p>Another searchable destination</p>');
async function walk(engine) {
  const browser = await engine.launch();
  try {
    const p = await browser.newPage({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
    });
    p.setDefaultTimeout(6000);
    const errors = [];
    p.on('pageerror', (e) => errors.push(e.message));
    p.on('request', (r) => {
      if (new URL(r.url()).pathname.startsWith('/api/')) errors.push('Unexpected server request');
    });
    await p.goto(origin + '/?local=1');
    await p.evaluate(() => navigator.serviceWorker.ready.then(() => true));
    await p
      .locator('input[type=file]')
      .first()
      .setInputFiles({
        name: 'Plate.epub',
        mimeType: 'application/epub+zip',
        buffer: Buffer.from(zipSync(fixture)),
      });
    await p.locator('#stage[data-ready]').waitFor();
    const ctrl = () => p.frames().find((f) => f.url() === 'about:srcdoc');
    const location = () =>
      ctrl().evaluate(() => {
        const view = window.readwanRenderer.current.view;
        return [view.lastLocation.section.current, view.lastLocation.cfi, view.renderer.page];
      });
    const turn = async (index) =>
      ctrl().waitForFunction(
        (i) => window.readwanRenderer.current.view.lastLocation.section.current === i,
        index,
      );
    const hud = async () => {
      if (!(await p.locator('body.controls').count())) await p.touchscreen.tap(195, 445);
      await p.locator('body.controls #back').waitFor();
    };
    assert.equal((await location())[0], 1);
    assert.match(await p.locator('.scrub-label').innerText(), /Page \d+ of [2-9]\d*.*Chapter 1/);
    assert.equal(await p.locator('#back').innerText(), 'Library');
    assert.equal(await p.locator('.hud.top .title b').innerText(), 'Chapter 1');
    assert.match(await p.locator('.hud.top .title span').innerText(), /^Page \d+ of \d+$/);
    await p.locator('#mark').click();
    await p.locator('#mark[aria-pressed=true]').waitFor();
    await p.touchscreen.tap(48, 405);
    await turn(0);
    await p.touchscreen.tap(195, 216);
    await p.locator('body.controls').waitFor();
    assert.equal(await ctrl().locator('dialog[open]').count(), 0);
    await p.locator('#mark').click();
    await p.locator('#mark[aria-pressed=true]').waitFor();
    await p.locator('.hud .title').click();
    await p.locator('[data-tab=Bookmarks]').click();
    assert.equal(await p.locator('[data-go]').count(), 2);
    assert.match(await p.locator('[data-go]').first().innerText(), /p\. 1/);
    await p.locator('.panel header button').click();
    await p.locator('#back').click();
    await p.locator('.shelf a').first().click();
    await p.locator('#stage[data-ready]').waitFor();
    await p.locator('#start button').waitFor();
    await p.touchscreen.tap(50, 70);
    await p.locator('body.controls').waitFor();
    await p.locator('.hud .title').click();
    await p.locator('[data-tab=Bookmarks]').click();
    assert.equal(await p.locator('[data-go]').count(), 2);
    await p.locator('[data-delete]').first().click();
    await p.waitForFunction(() => document.querySelectorAll('[data-go]').length === 1);
    await p.locator('[data-go]').click();
    await turn(1);
    await p.locator('.turns button').click();
    await turn(0);
    await hud();
    await p.locator('#back').click();
    await p.locator('.shelf a').first().click();
    await p.locator('#stage[data-ready]').waitFor();
    await p.locator('#start button').click();
    await turn(1);
    const image = () =>
      ctrl().evaluate(() => {
        const doc = window.readwanRenderer.current.view.renderer.getContents()[0].doc;
        const r = doc.querySelector('img').getBoundingClientRect(),
          frame = doc.defaultView.frameElement.getBoundingClientRect();
        return [frame.left + r.x + r.width / 2, frame.top + r.y + r.height / 2];
      });
    await p.waitForTimeout(300);
    const [x, y] = await image();
    // A single tap on this left-aligned map still turns back. No modal.
    await p.touchscreen.tap(x, y);
    await turn(0);
    assert.equal(await ctrl().locator('dialog[open]').count(), 0);
    await p.touchscreen.tap(310, 210);
    await turn(1);
    await p.waitForTimeout(300);
    await p.touchscreen.tap(x, y);
    await p.touchscreen.tap(x, y);
    await ctrl().locator('dialog[open]').waitFor();
    await p.keyboard.press('Escape');
    await ctrl().locator('dialog').waitFor({ state: 'detached' });
    assert.equal((await location())[0], 1);
    await p.touchscreen.tap(x, y);
    await p.touchscreen.tap(x, y);
    await ctrl().getByRole('button', { name: 'Close' }).click();
    await ctrl().locator('dialog').waitFor({ state: 'detached' });
    if (engine === chromium) {
      const cdp = await p.context().newCDPSession(p);
      async function swipe(from, to) {
        const send = (type, x) =>
          cdp.send('Input.dispatchTouchEvent', { type, touchPoints: x == null ? [] : [{ x, y: 400 }] });
        await send('touchStart', from);
        for (let i = 1; i <= 6; i++) await send('touchMove', from + ((to - from) * i) / 6);
        await send('touchEnd');
        await p.waitForTimeout(380);
      }
      const mask = () =>
        ctrl().evaluate(() => {
          const doc = window.readwanRenderer.current.view.renderer.getContents()[0].doc;
          for (const name of ['screenX', 'screenY'])
            Object.defineProperty(doc.defaultView.Touch.prototype, name, { get: () => 0 });
          return doc.location.pathname;
        });
      assert.match(await mask(), /^\/render-epub\//);
      const before = await location();
      await swipe(85, 310);
      await turn(0);
      await mask();
      await swipe(315, 85);
      await turn(1);
      await mask();
      assert.deepEqual(await location(), before);
      await swipe(20, 290);
      assert.deepEqual(await location(), before);
      await swipe(370, 80);
      assert.deepEqual(await location(), before);
      await swipe(310, 100);
      const after = await location();
      assert.notEqual(after[1], before[1]);
      assert.equal(after[2], before[2] + 1);
      await p.mouse.move(220, 470);
      await p.mouse.wheel(120, 0);
      await p.mouse.wheel(120, 0);
      await p.waitForTimeout(400);
      assert.equal((await location())[2], after[2] + 1);
    }
    await hud();
    await p.locator('#find').click();
    await p.locator('.panel input').fill('searchable');
    await p.locator('.toc mark').click();
    await turn(2);
    assert.equal(await p.locator('.fin').count(), 0);
    await p.locator('.turns button').click();
    await turn(1);
    await hud();
    await p.locator('.aa').click();
    await p.locator('#scroll').click();
    await ctrl().waitForFunction(() => window.readwanRenderer.current.view.renderer.scrolled);
    await p.getByText('Relaxed', { exact: true }).click();
    await p.getByText('Justified', { exact: true }).click();
    await p.getByText('Wide', { exact: true }).click();
    await ctrl().waitForFunction(() => {
      const renderer = window.readwanRenderer.current.view.renderer;
      const doc = renderer.getContents()[0].doc;
      const style = doc.defaultView.getComputedStyle(doc.querySelector('p'));
      return (
        renderer.getAttribute('gap') === '12%' &&
        style.textAlign === 'justify' &&
        parseFloat(style.lineHeight) > 32
      );
    });
    await p.locator('.panel header button').click();
    if (engine === chromium) {
      await p.mouse.move(170, 400);
      await p.mouse.wheel(0, 600);
      await ctrl().waitForFunction(() => window.readwanRenderer.current.view.renderer.start > 400);
      await p.mouse.wheel(0, 40000);
      await ctrl().waitForFunction(() => {
        const r = window.readwanRenderer.current.view.renderer;
        return r.viewSize - r.end < 3;
      });
      await p.waitForTimeout(400);
      await p.mouse.wheel(0, 260);
      await turn(2);
      await p.locator('.fin').waitFor();
    } else {
      await p.touchscreen.tap(302, 430);
      await ctrl().waitForFunction(() => window.readwanRenderer.current.view.renderer.start > 400);
    }
    if (engine === chromium) {
      await p.evaluate(() => localStorage.removeItem('flow'));
      await hud();
      await p.locator('#back').click();
      await p.locator('.shelf').waitFor();
      const copy = { ...fixture };
      copy['book.opf'] = strToU8(
        strFromU8(copy['book.opf'])
          .replace(
            '<manifest>',
            '<manifest><item id="rights" href="rights.xhtml" media-type="application/xhtml+xml"/>',
          )
          .replace('<itemref idref="plate"/>', '<itemref idref="plate"/><itemref idref="rights"/>'),
      );
      copy['rights.xhtml'] = doc('<p>Copyright 2026. ' + 'All rights reserved. '.repeat(20) + '</p>');
      copy['nav.xhtml'] = strToU8(strFromU8(copy['nav.xhtml']).replace('Chapter 1', 'The Crossing'));
      await p
        .locator('input[type=file]')
        .first()
        .setInputFiles({
          name: 'Crossing.epub',
          mimeType: 'application/epub+zip',
          buffer: Buffer.from(zipSync(copy)),
        });
      await p.locator('#stage[data-ready]').waitFor();
      await turn(2);
      assert.equal(await p.locator('.hud.top .title b').innerText(), 'The Crossing');
      await p.locator('body.controls').waitFor({ state: 'detached' });
      assert.equal(await p.locator('.hud.top .title span').textContent(), 'Contents');
      const cdp = await p.context().newCDPSession(p);
      const send = (type, x) =>
        cdp.send('Input.dispatchTouchEvent', {
          type,
          touchPoints: x ? [{ x, y: 410 }] : [],
        });
      const offset = () => ctrl().evaluate(() => window.readwanRenderer.current.view.renderer.start);
      for (const [x, dx, section] of [
        [75, 1, 0],
        [315, -1, 2],
      ]) {
        const start = await offset();
        await send('touchStart', x);
        for (let step = 1; step <= 5; step++) await send('touchMove', x + dx * 32 * step);
        await ctrl().evaluate(
          () =>
            new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true)))),
        );
        const end = await offset();
        assert.ok(
          Math.abs(end - start + dx * 160) < 2,
          'the page tracks the finger ' + JSON.stringify({ start, end, dx }),
        );
        await send('touchEnd');
        await turn(section);
      }
      console.log('PASS unnamed prose, timed intro, drag distance and direct return across copyright');
    }
    assert.deepEqual(errors, []);
    console.log(engine.name(), 'PASS plate, HUD, double tap, bookmarks, search, return and appearance');
  } finally {
    await browser.close();
  }
}
try {
  for (const engine of [chromium, webkit]) await walk(engine);
} finally {
  await host.close();
}
