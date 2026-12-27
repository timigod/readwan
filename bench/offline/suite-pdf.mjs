// The tiled PDF viewer: sharp, aligned, bounded while in use, and empty afterwards.
import { Checks } from './check.mjs';
import { downloadBook, openApp, openBook, openBrowser, rendererFrame, startServers } from './harness.mjs';

const MIB = 1024 * 1024;
const PAGES = 12;
/** Previews are not counted against the tile budget; at most a few pages have one. */
const MAX_CANVAS_BYTES = 72 * MIB;

const settle = async (renderer, seconds = 20) => {
  // the viewer waits for zooming to stop before it draws sharp tiles
  await renderer.waitForTimeout(200);
  await renderer.waitForFunction(() => globalThis.readwanRenderer.viewer.isSettled, undefined, { timeout: seconds * 1000, polling: 50 });
};

const goTo = (renderer, number, offset = 0) =>
  renderer.evaluate(([n, o]) => globalThis.readwanRenderer.viewer.goTo(n, o), [number, offset]);

/** Every visible part of a page is covered by a tile at the resolution of the screen. */
const findSoftParts = (renderer) => renderer.evaluate(() => {
  const view = document.getElementById('pdf').getBoundingClientRect();
  const soft = [];
  let tiles = 0;
  for (const page of document.querySelectorAll('.pdf-page')) {
    const box = page.getBoundingClientRect();
    const seen = {
      left: Math.max(box.left, view.left), right: Math.min(box.right, view.right),
      top: Math.max(box.top, view.top), bottom: Math.min(box.bottom, view.bottom),
    };
    if (seen.right - seen.left < 2 || seen.bottom - seen.top < 2) continue;
    const canvases = [...page.querySelectorAll('canvas:not(.preview)')].map((canvas) => ({ canvas, rect: canvas.getBoundingClientRect() }));
    for (let x = 0; x < 8; x += 1) {
      for (let y = 0; y < 8; y += 1) {
        const px = seen.left + 1 + ((seen.right - seen.left - 2) * x) / 7;
        const py = seen.top + 1 + ((seen.bottom - seen.top - 2) * y) / 7;
        const covering = canvases.find(({ rect }) => px >= rect.left - 0.5 && px <= rect.right + 0.5 && py >= rect.top - 0.5 && py <= rect.bottom + 0.5);
        const density = covering ? covering.canvas.width / covering.rect.width / Math.min(devicePixelRatio, 3) : 0;
        if (Math.abs(density - 1) > 0.02) soft.push({ page: page.getAttribute('aria-label'), density });
      }
    }
    for (const { canvas } of canvases) {
      tiles += 1;
      if (canvas.width > 1024 || canvas.height > 1024) soft.push({ page: 'tile too large', density: canvas.width });
    }
  }
  return { soft: soft.slice(0, 3), tiles };
});

/** How far the words you can select are from the words you can see, in CSS pixels. */
const measureText = (renderer) => renderer.evaluate(() => {
  const view = document.getElementById('pdf').getBoundingClientRect();
  const offsets = [];
  for (const page of document.querySelectorAll('.pdf-page')) {
    const canvases = [...page.querySelectorAll('canvas:not(.preview)')].map((canvas) => ({ canvas, rect: canvas.getBoundingClientRect() }));
    for (const span of page.querySelectorAll('.textLayer span[role=presentation]')) {
      if (!span.textContent.trim()) continue;
      const rect = span.getBoundingClientRect();
      const PAD = 8;
      if (rect.width < 20 || rect.left < view.left + PAD || rect.right > view.right - PAD || rect.top < view.top + 2 || rect.bottom > view.bottom - 2) continue;
      const under = canvases.find(({ rect: c }) => rect.left - PAD >= c.left && rect.right + PAD <= c.right && rect.top >= c.top && rect.bottom <= c.bottom);
      if (!under) continue; // crosses two tiles
      const ratio = under.canvas.width / under.rect.width;
      const x = Math.round((rect.left - PAD - under.rect.left) * ratio);
      const y = Math.round((rect.top - under.rect.top) * ratio);
      const w = Math.round((rect.width + PAD * 2) * ratio);
      const h = Math.round(rect.height * ratio);
      const { data } = under.canvas.getContext('2d').getImageData(x, y, w, h);
      let first = Infinity;
      let last = -1;
      for (let i = 0; i < data.length; i += 4) {
        if (data[i] + data[i + 1] + data[i + 2] > 450) continue;
        const column = (i / 4) % w;
        first = Math.min(first, column);
        last = Math.max(last, column);
      }
      offsets.push(last === -1 ? Infinity : Math.max(Math.abs(first / ratio - PAD), Math.abs((last + 1) / ratio - PAD - rect.width)));
    }
  }
  return { lines: offsets.length, worst: Math.max(...offsets) };
});

export async function runPdf(name, { library }) {
  const checks = new Checks('pdf', name);
  const servers = await startServers({ library });
  const browser = await openBrowser(name, { viewport: { width: 820, height: 1000 }, deviceScaleFactor: 2 });
  const totals = {};
  try {
    const page = await openApp(browser, servers);
    const renderer = rendererFrame(page, 'pdf');
    const stats = () => renderer.evaluate(() => globalThis.readwanRenderer.viewer.stats);
    await downloadBook(page, 'mixed');

    await checks.within(80, 'reading', async () => {
      await openBook(page, 'mixed');
      await settle(renderer);
      checks.equal('it opens at the first page', await renderer.evaluate(() => globalThis.readwanRenderer.viewer.getPosition()), { page: 1, offset: 0 });
      checks.equal('it has every page', await renderer.evaluate(() => document.querySelectorAll('.pdf-page').length), PAGES);
      for (const [number, kind] of [[1, 'vector'], [2, 'two-column'], [3, 'scanned']]) {
        await goTo(renderer, number);
        await settle(renderer);
        const { soft, tiles } = await findSoftParts(renderer);
        checks.equal(`${kind} page: sharp everywhere`, soft, []);
        checks.expect(`${kind} page: made of tiles`, tiles >= 2, `${tiles} tiles`);
      }

      await goTo(renderer, 2);
      await settle(renderer);
      const { lines, worst } = await measureText(renderer);
      totals.textLines = lines;
      totals.textOffsetPx = Math.round(worst * 100) / 100;
      checks.expect('the selectable words are where the printed words are', lines >= 20 && worst <= 3, JSON.stringify({ lines, worst }));
      checks.expect('the words can be selected', (await renderer.evaluate(() => {
        const span = [...document.querySelectorAll('.textLayer span')].find((s) => s.textContent.includes('two columns'));
        getSelection().selectAllChildren(span);
        const text = getSelection().toString();
        getSelection().removeAllRanges();
        return text;
      })) === 'Page 2: two columns', 'heading not selected');
    });

    await checks.within(60, 'zooming', async () => {
      await goTo(renderer, 1, 0.2);
      await settle(renderer);
      const before = await stats();
      const during = await renderer.evaluate(async () => {
        const { viewer } = globalThis.readwanRenderer;
        const samples = [];
        for (let i = 1; i <= 24; i += 1) {
          viewer.setZoom(1 + i / 8);
          await new Promise((resolve) => requestAnimationFrame(resolve));
          // the preview, stretched, stands in until the sharp tiles are there
          const visible = [...document.querySelectorAll('.pdf-page')].filter((p) => {
            const { top, bottom } = p.getBoundingClientRect();
            return bottom > 0 && top < innerHeight;
          });
          samples.push(visible.every((p) => p.querySelector('canvas.preview')));
          // now and then a pause long enough for sharp drawing to begin
          if (i % 6 === 0) {
            const giveUpAt = performance.now() + 2_000;
            while (viewer.stats.runningTasks === 0 && performance.now() < giveUpAt) await new Promise((resolve) => setTimeout(resolve, 1));
          }
        }
        return samples;
      });
      await settle(renderer);
      const after = await stats();
      totals.cancelledTasks = after.cancelledTasks - before.cancelledTasks;
      checks.expect('a page is always visible while zooming', during.every(Boolean), JSON.stringify(during));
      checks.expect('drawing for an old zoom is cancelled', totals.cancelledTasks > 0, JSON.stringify(after));
      checks.equal('sharp again after zooming', (await findSoftParts(renderer)).soft, []);
      const { lines, worst } = await measureText(renderer);
      checks.expect('words still line up when zoomed in', lines === 0 || worst <= 4, JSON.stringify({ lines, worst }));
      await renderer.evaluate(() => globalThis.readwanRenderer.viewer.setZoom(1));
      await settle(renderer);
    });

    await checks.within(60, 'cropping', async () => {
      await goTo(renderer, 3);
      await settle(renderer);
      const measure = () => renderer.evaluate(() => {
        const element = document.querySelector('.pdf-page[aria-label="Page 3"]');
        const sheet = element.querySelector('.pdf-sheet');
        return { shown: element.offsetWidth, whole: sheet.offsetWidth, ratio: element.offsetWidth / sheet.offsetWidth };
      });
      const whole = await measure();
      await renderer.evaluate(() => globalThis.readwanRenderer.viewer.setCropping(true));
      await settle(renderer);
      await goTo(renderer, 3);
      await settle(renderer);
      const cropped = await measure();
      checks.expect('the margins of a scan are cropped', whole.ratio > 0.99 && cropped.ratio < 0.75 && cropped.ratio > 0.55, JSON.stringify({ whole, cropped }));
      checks.equal('sharp when cropped', (await findSoftParts(renderer)).soft, []);
      await renderer.evaluate(() => globalThis.readwanRenderer.viewer.setCropping(false));
      await settle(renderer);
      checks.equal('and the whole page comes back', (await measure()).ratio, whole.ratio);
    });

    await checks.within(60, 'long read', async () => {
      for (let n = 1; n <= PAGES; n += 1) {
        await goTo(renderer, n, 0.3);
        await renderer.waitForTimeout(60);
      }
      await settle(renderer);
      const now = await stats();
      totals.peakCanvasMiB = Math.round((now.peakCanvasBytes / MIB) * 10) / 10;
      totals.loadedPages = now.loadedPages;
      checks.expect('memory stays bounded', now.peakCanvasBytes <= MAX_CANVAS_BYTES, `${totals.peakCanvasMiB} MiB`);
      checks.expect('only nearby pages are kept', now.loadedPages <= 5 && now.textLayers <= 3, JSON.stringify(now));
    });

    await checks.within(60, 'closing', async () => {
      // five times, twice of them while pages are still being drawn
      totals.leaked = 0;
      for (let i = 0; i < 5; i += 1) {
        if (i > 0) await openBook(page, 'mixed');
        if (i % 2 === 0) await settle(renderer);
        else await goTo(renderer, PAGES - i);
        await page.evaluate(() => globalThis.readwan.closeBook());
        const left = await renderer.evaluate(() => {
          const { canvases, canvasBytes, runningTasks, loadedPages, textLayers } = globalThis.readwanRenderer.statsAfterClose;
          return { canvases, canvasBytes, runningTasks, loadedPages, textLayers, inPage: document.querySelectorAll('canvas, .textLayer, .pdf-page').length };
        });
        totals.leaked += left.canvases + left.runningTasks + left.loadedPages + left.textLayers + left.inPage;
        checks.equal(`closing ${i + 1}: nothing is left`, left, { canvases: 0, canvasBytes: 0, runningTasks: 0, loadedPages: 0, textLayers: 0, inPage: 0 });
      }
      const getWorkers = () => page.workers().map((w) => w.url()).filter((url) => /pdf\.worker/.test(url));
      for (let i = 0; i < 40 && getWorkers().length; i += 1) await page.waitForTimeout(100);
      checks.equal('no PDF worker is left running', getWorkers(), []);
    });
    checks.equal('no unhandled errors', page.problems.filter((p) => !/ResizeObserver/.test(p)), []);
  } catch (error) {
    checks.expect('suite finished', false, error.stack);
  } finally {
    await browser.close();
    await servers.close();
  }
  return { checks: checks.results, totals };
}
