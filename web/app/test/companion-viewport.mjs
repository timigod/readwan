// After npm run build and cargo build -p readwan-server, run node test/companion-viewport.mjs.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { webkit } from 'playwright';
import { fill, serve, stop } from '../e2e/harness.mjs';
import { MODELS, upstream } from '../e2e/upstream.mjs';

const root = mkdtempSync(join(tmpdir(), 'rw-viewport-'));
const library = join(root, 'library');
const data = join(root, 'data');
const provider = await upstream();
let browser, server;
try {
  await fill(library, data);
  server = await serve(['--bind', '127.0.0.1:0', '--library-dir', library, '--data-dir', data], {
    READWAN_ASK_PROVIDER: 'responses_api',
    READWAN_ASK_MODEL: MODELS[0].id,
    READWAN_ASK_URL: provider.url + '/v1',
  });
  const { items } = await (await fetch(server.url + '/api/library')).json();
  const comic = items.find((item) => item.format === 'comic');
  browser = await webkit.launch();
  const page = await browser.newPage({
    isMobile: true,
    hasTouch: true,
    viewport: { width: 402, height: 874 },
  });
  await page.goto(server.url + '/#read/' + comic.editionId);
  await page.locator('#stage[data-ready]').waitFor();
  await page.mouse.move(200, 340);
  await page.mouse.down();
  await page.locator('#pop [data-ask]').first().waitFor();
  await page.mouse.up();
  await page.getByText('Explain panel', { exact: true }).click();
  await page.locator('.slip .cite, .slip .turn:not(:has(.live)) .a').first().waitFor();
  const input = page.locator('.write textarea');
  // Mobile WebKit in Playwright has no system keyboard. Shrink and pan the
  // visual viewport independently of the layout viewport, as Mobile Safari does.
  async function resize(width, height, visible = height, offset = 0) {
    await page.setViewportSize({ width, height });
    await page.evaluate(
      async ([height, offsetTop]) => {
        Object.defineProperties(visualViewport, {
          height: { configurable: true, value: height },
          offsetTop: { configurable: true, value: offsetTop },
        });
        visualViewport.dispatchEvent(new Event('resize'));
        visualViewport.dispatchEvent(new Event('scroll'));
        await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      },
      [visible, offset],
    );
  }
  for (const [width, height] of [
    [874, 402],
    [844, 390],
    [874, 319],
    [844, 307],
    [820, 1180],
  ]) {
    await resize(width, height);
    const talk = page.locator('.talk');
    const bounds = await talk.boundingBox();
    assert(bounds.height >= 100, JSON.stringify({ width, height, bounds }));
    await talk.evaluate((el) => (el.scrollTop = 0));
    await page.locator('.turn .q').first().waitFor();
    assert(
      await talk.evaluate(
        (el) => el.querySelector('.a').getBoundingClientRect().top < el.getBoundingClientRect().bottom,
      ),
    );
    await talk.evaluate((el) => (el.scrollTop = el.scrollHeight));
    assert(await talk.evaluate((el) => el.scrollTop + el.clientHeight >= el.scrollHeight - 1));
  }
  await input.fill('What?');
  for (const args of [
    [402, 678, 422],
    [874, 319, 56],
    [402, 678, 56],
    [844, 307, 44],
    [874, 319, 130],
    [402, 678, 410, 42],
    [844, 307, 105],
    [390, 844, 418],
    [820, 1180, 733],
    [1180, 820, 415],
    [820, 1180, 680, 40],
  ]) {
    await resize(...args);
    assert.equal(await input.inputValue(), 'What?');
    assert(
      await input.evaluate(
        (el) => el === document.activeElement && parseFloat(getComputedStyle(el).fontSize) >= 16,
      ),
    );
    for (const control of await page.locator('.write textarea, .send button, .slip [data-do=close]').all()) {
      const rect = await control.boundingBox();
      const top = args[3] ?? 0;
      assert(
        rect.height >= 44 && rect.y >= top && rect.y + rect.height <= top + args[2] + 1,
        JSON.stringify({ args, rect }),
      );
    }
  }
  // Reproduce the window offset left by the keyboard, including a late
  // scroll after the close. Reading position belongs to the stage.
  await page.evaluate(() => {
    document.documentElement.style.height = '200vh';
    window.scrollTo(0, 42);
  });
  assert.equal(await page.evaluate(() => scrollY), 42);
  await page.locator('.slip [data-do=close]').tap();
  await page.waitForFunction(() => scrollY === 0 && !document.querySelector('.slip:focus-within'));
  await resize(390, 844);
  await page.evaluate(() => window.scrollTo(0, 42));
  await page.waitForFunction(() => scrollY === 0);
  await page.evaluate(() => document.documentElement.style.removeProperty('height'));
  await page.locator('.reveal').evaluate((el) => el.click());
  await page.locator('.controls #back').waitFor();
  await page.locator('#back').tap();
  await page.locator('.shelf').first().waitFor();
  console.log('PASS: panel answers, keyboard rotation, draft, actions and return to library');
} finally {
  await browser?.close();
  if (server) await stop(server.child);
  provider.close();
  rmSync(root, { recursive: true, force: true });
}
