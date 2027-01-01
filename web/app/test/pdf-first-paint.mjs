// Run with a large, linearized PDF whose first page has ink and fits in 256 KiB.
// The benchmark uses 245 pages saved with qpdf --linearize --stream-data=uncompress.
// Page 1 has a filled rectangle. The rest have 1024 x 1024 grayscale image streams.
import assert from 'node:assert/strict';
import { open } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium, webkit } from 'playwright';
import { answer, book, host, library } from '../e2e/stand-in.mjs';

const file = await open(process.argv[2]);
const { size } = await file.stat();
const header = Buffer.alloc(1024);
await file.read(header, 0, header.length, 0);
assert.match(header.toString('latin1'), /\/Linearized\s+1/);
const site = await host();
try {
  for (const engine of [chromium, webkit]) {
    const browser = await engine.launch();
    try {
      const page = await browser.newPage({ viewport: { width: 393, height: 852 }, serviceWorkers: 'block' });
      const errors = [];
      page.on('pageerror', (error) => errors.push(error.message));
      const item = book('scan', 'Scan', 'pdf', { byteLength: size });
      await answer(page.context(), library({ books: [item] }));
      await page.addInitScript(() => {
        const original = Worker.prototype.postMessage;
        const trace = window.trace = { ranges: [], background: [] };
        const painted = () => trace.ms !== undefined;
        Worker.prototype.postMessage = function (message, ...args) {
          if (['GetOutline', 'GetTextContent'].includes(message?.action)) {
            trace.background.push([message.action, painted()]);
          }
          return original.call(this, message, ...args);
        };
        const fetch = window.fetch;
        window.fetch = function (url, init) {
          if (String(url).endsWith('/scan/file')) trace.ranges.push([init.headers.Range, painted()]);
          return fetch.call(this, url, init);
        };
        document.addEventListener('click', () => trace.start = performance.now(), { capture: true, once: true });
        const observer = new MutationObserver(() => {
          const canvas = document.querySelector('.opening-preview, .pdf-page:first-child canvas.preview');
          if (!canvas || document.querySelector('.busy')) return;
          observer.disconnect();
          const sample = document.createElement('canvas');
          sample.width = sample.height = 32;
          const context = sample.getContext('2d');
          context.drawImage(canvas, 0, 0, 32, 32);
          trace.ink = context.getImageData(0, 0, 32, 32).data.some((v, i) => i % 4 !== 3 && v < 230);
          requestAnimationFrame(() => {
            trace.ms = Math.round(performance.now() - trace.start);
            trace.earlyTurn = !document.querySelector('#stage[data-ready]');
            document.dispatchEvent(new KeyboardEvent('keydown', {
              code: 'ArrowRight', key: 'ArrowRight', bubbles: true, cancelable: true,
            }));
          });
        });
        observer.observe(document, { childList: true, subtree: true });
      });
      await page.route('**/editions/scan/file', async (route) => {
        const [, from, to] = /^bytes=(\d+)-(\d+)$/.exec(route.request().headers().range);
        const body = Buffer.alloc(+to - +from + 1);
        await file.read(body, 0, body.length, +from);
        await delay(50 + body.length * 8000 / 15_000_000);
        await route.fulfill({ status: 206, contentType: 'application/pdf', body,
          headers: { 'Content-Range': `bytes ${from}-${to}/${size}` } });
      });
      await page.goto(site.origin + '/#library');
      await page.locator('.shelf strong').getByText('Scan').first().click();
      await page.waitForFunction(() => ['GetOutline', 'GetTextContent'].every(
        (action) => window.trace.background.some(([sent]) => sent === action),
      ), undefined, { timeout: 120000 });
      await page.locator('#stage[data-ready][data-page="1"] .pdf-page:nth-child(2) canvas.preview').waitFor();
      assert.equal(await page.locator('.opening-preview').count(), 0);
      assert.deepEqual(errors, []);
      const trace = await page.evaluate(() => window.trace);
      const early = trace.ranges.filter(([, painted]) => !painted);
      console.log(engine.name(), size, trace.ms, 'ms', early.length, 'initial ranges', trace.background);
      assert(trace.ink && trace.earlyTurn);
      assert.deepEqual(early, [['bytes=0-262143', false]]);
      assert(trace.background.every(([, painted]) => painted));
      assert.equal(trace.ranges.filter(([range]) => range.startsWith('bytes=0-')).length, 1);
    } finally {
      await browser.close();
    }
  }
} finally {
  await file.close();
  await site.close();
}
