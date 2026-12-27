import { webtoonGround } from '../../../web/spikes/visual/src/fixtures/raster.ts';
import { buildManifest } from '../../../web/spikes/visual/src/fixtures/spec.ts';
import { openApp } from './host.mjs';
import { countSeamRows, meanColour, thumbprint } from './pixels.mjs';

const MIB = 2 ** 20;
const webtoon = buildManifest('webtoon').pages;
/** Waits until nothing is left to load, which is when memory use is highest. */
const settle = (page) => page.evaluate(() => window.__bench.settled());
/** Waits only until everything on screen (and a page turn away) is drawn. */
const shown = (page) => page.evaluate(() => window.__bench.settled('complete'));
const open = async (page, options) => {
  await page.evaluate((o) => window.__spike.open(o), options);
  await shown(page);
};
const probe = (page) => page.evaluate(() => ({ ...window.__readwanProbe }));

/** Closes the reader and counts what the browser, and the app's own ledger, still hold. */
async function closeAndCountLeaks(page) {
  return page.evaluate(async () => {
    await window.__spike.close();
    const p = window.__readwanProbe;
    const live = window.__bench.live();
    if (live.seen.bitmaps === 0) throw new Error('Leak check saw no images at all');
    const app = p.liveBitmaps + p.liveTextures + p.liveCanvases + p.decodesInFlight;
    return Math.max(live.bitmaps + live.textures + live.canvases, app + (p.bitmapBytes || p.residentBytes ? 1 : 0));
  });
}

async function press(page, key, times) {
  for (let i = 0; i < times; i++) {
    await page.keyboard.press(key);
    await page.waitForTimeout(30);
  }
}

const near = (a, b, tolerance) => a.every((v, i) => Math.abs(v - b[i]) <= tolerance);

/** Reads, zooms and closes on every drawing backend; all must agree on the picture and leave nothing behind. */
async function backends(ctx, viewport) {
  const { page } = ctx;
  const prints = [];
  const kinds = ctx.browserName === 'chromium' ? ['2d', 'webgl2', 'webgpu'] : ['2d', 'webgl2'];
  const { width, height } = page.viewportSize();
  for (const backend of kinds) {
    await open(page, { fixture: 'manga', page: 4, backend, enhance: false });
    ctx.check(`${backend} is really in use`, (await probe(page)).backend === backend);
    await press(page, 'ArrowLeft', 9);
    await shown(page);
    prints.push(await thumbprint(page, await page.screenshot()));
    await page.mouse.dblclick(width / 2, height / 2);
    await settle(page);
    ctx.check(`${backend} zooms on double tap`, (await page.evaluate(() => window.__spike.reader.zoom)) > 2);
    ctx.residency(viewport, await probe(page));
    // Close in the middle of decoding, which is when leaks happen.
    await page.evaluate(() => window.__spike.reader.goTo(120));
    ctx.leaks(await closeAndCountLeaks(page));
  }
  if (ctx.browserName === 'webkit') {
    // iPhones have WebGL2 but may have no WebGPU: the reader must find its way there without being told.
    await open(page, { fixture: 'manga', page: 4, backend: 'auto' });
    const expected = (await page.evaluate(() => Boolean(navigator.gpu))) ? 'webgpu' : 'webgl2';
    ctx.check(`the reader picks ${expected} by itself`, (await probe(page)).backend === expected);
    ctx.leaks(await closeAndCountLeaks(page));
  }
  for (const [i, print] of prints.entries()) {
    const off = print.filter((v, k) => Math.abs(v - prints[0][k]) > 24).length / print.length;
    ctx.check(`${kinds[i]} draws the same picture as 2d (${(off * 100).toFixed(1)}% of samples differ)`, off < 0.03);
  }
}

/** Phones drop GPU contexts in the background. Reading must go on at the same page, drawn another way. */
async function contextLoss(ctx) {
  const { page } = ctx;
  await open(page, { fixture: 'manga', page: 7, backend: 'webgl2' });
  await page.evaluate(() => {
    document.querySelector('canvas.paged').getContext('webgl2').getExtension('WEBGL_lose_context').loseContext();
  });
  await page.waitForFunction(() => window.__readwanProbe.backend !== 'webgl2', null, { timeout: 5000 });
  await shown(page);
  const at = () => page.evaluate(() => window.__spike.reader.page);
  ctx.check('losing the GPU keeps the page', (await at()) === 7);
  await press(page, 'ArrowLeft', 1);
  ctx.check('one key press still turns one page after recovery', (await at()) === 8);
  ctx.leaks(await closeAndCountLeaks(page));
}

async function nightInk(ctx) {
  const { page } = ctx;
  const mean = async (pageIndex, theme) => {
    await open(page, { fixture: 'manga', page: pageIndex, theme, enhance: false });
    return meanColour(page, await page.screenshot());
  };
  const [greyDay, greyNight] = [await mean(5, 'paper'), await mean(5, 'oled-dark')];
  const [colourDay, colourNight] = [await mean(0, 'paper'), await mean(0, 'oled-dark')];
  ctx.check('black and white pages invert at night', near(greyNight, greyDay.map((v) => 255 - v), 6));
  ctx.check('colour pages only dim at night', near(colourNight, colourDay.map((v) => v * 0.72), 6));
  ctx.leaks(await closeAndCountLeaks(page));
}

async function guided(ctx, viewport) {
  const { page } = ctx;
  const comic = buildManifest('comic').pages;
  await open(page, { fixture: 'comic', engine: 'guided', page: 4 });
  const seen = [];
  for (let i = 0; i < 30 && (seen.at(-1)?.page ?? 0) < 8; i++) {
    seen.push(await page.evaluate(() => ({ page: window.__spike.reader.page, panel: window.__spike.reader.panel })));
    await press(page, 'ArrowRight', 1);
  }
  const expected = [4, 5].flatMap((p) => comic[p].panels.boxes.map((_, panel) => ({ page: p, panel })));
  expected.push({ page: 6, panel: null }, { page: 7, panel: 0 });
  ctx.check(
    'Guided View steps every panel in order, and shows an unsure page whole',
    JSON.stringify(seen.slice(0, expected.length)) === JSON.stringify(expected),
  );
  await settle(page);
  ctx.residency(viewport, await probe(page));

  // One frame after moving to another panel: gliding normally, already there with reduced motion.
  const arrivesAtOnce = async (reducedMotion) => {
    await page.emulateMedia({ reducedMotion });
    await open(page, { fixture: 'comic', engine: 'guided', page: 1 });
    return page.evaluate(async () => {
      dispatchEvent(new KeyboardEvent('keydown', { code: 'ArrowRight' }));
      await new Promise(requestAnimationFrame);
      return window.__spike.reader.complete;
    });
  };
  ctx.check('panels glide', !(await arrivesAtOnce('no-preference')));
  ctx.check('panels cut when reduced motion is on', await arrivesAtOnce('reduce'));
  ctx.leaks(await closeAndCountLeaks(page));
}

const scrollToSlice = (page, slice, offsetCss) =>
  page.evaluate(
    ([slice, offset]) => {
      const { scroller, layout } = window.__spike.reader;
      scroller.scrollTop = layout.boundaries[slice] / devicePixelRatio - offset;
    },
    [slice, offsetCss],
  );

async function seamsAt(page, slices) {
  let seams = 0;
  const { width, height } = page.viewportSize();
  const dpr = await page.evaluate(() => devicePixelRatio);
  const fullPhysicalRows = Math.floor(height * dpr);
  const clip = { x: Math.round(width * 0.45), y: 0, width: 40, height };
  const over = async (colour) => {
    await page.evaluate((c) => (window.__spike.reader.scroller.style.background = c), colour);
    return page.screenshot({ clip });
  };
  for (const [i, slice] of slices.entries()) {
    // Vary where on the screen, and where between pixels, the join lands.
    await scrollToSlice(page, slice, height * (0.3 + 0.05 * i) + i * 0.37);
    await shown(page);
    seams += await countSeamRows(page, await over('#f0f'), await over('#0f0'), fullPhysicalRows);
  }
  return seams;
}

const JOINS = [1, 9, 47, 203, 561, 771];

async function seams(ctx) {
  const { page } = ctx;
  const strip = { fixture: 'webtoon', engine: 'strip', background: '#f0f' };
  await open(page, strip);
  ctx.seams(await seamsAt(page, JOINS));
  ctx.leaks(await closeAndCountLeaks(page));
  await open(page, { ...strip, snap: false });
  ctx.check('the seam detector sees seams when they are there', (await seamsAt(page, JOINS.slice(0, 3))) > 0);
  ctx.leaks(await closeAndCountLeaks(page));
}

async function strip(ctx, viewport) {
  const { page } = ctx;
  await page.evaluate(() => {
    window.__shift = 0;
    if (PerformanceObserver.supportedEntryTypes.includes('layout-shift')) {
      new PerformanceObserver((list) => list.getEntries().forEach((e) => (window.__shift += e.value))).observe({ type: 'layout-shift' });
    }
  });
  await open(page, { fixture: 'webtoon', engine: 'strip' });
  const fullHeight = () => page.evaluate(() => window.__spike.reader.scroller.scrollHeight);
  const before = await fullHeight();
  for (const chapter of [3, 21]) {
    const slice = webtoon.findIndex((p) => p.chapter === chapter) + 5;
    await scrollToSlice(page, slice, 0);
    await shown(page);
    await page.waitForTimeout(400);
    const { leftPx, anchor } = await page.evaluate(() => {
      const { layout, anchor } = window.__spike.reader;
      return { leftPx: layout.leftPx, anchor };
    });
    if (leftPx === 0) continue;
    const { height } = page.viewportSize();
    const beside = await page.screenshot({ clip: { x: 0, y: 0, width: 40, height } });
    const colour = (await meanColour(page, beside)).map(Math.round);
    const { chapterTop, h } = webtoon[anchor.index];
    const wanted = webtoonGround(chapter, chapterTop + h / 2);
    ctx.check(`side colour matches chapter ${chapter} (${colour} for ${wanted})`, near(colour, wanted, 6));
  }
  await settle(page);
  ctx.check('nothing moves as images load', before === (await fullHeight()) && (await page.evaluate(() => window.__shift)) === 0);
  ctx.residency(viewport, await probe(page));

  const place = () => page.evaluate(() => window.__spike.reader.anchor);
  const was = await place();
  const { width, height } = page.viewportSize();
  await page.setViewportSize({ width: height, height: width });
  await page.waitForTimeout(150);
  await settle(page);
  const now = await place();
  ctx.check('rotating keeps the place', now.index === was.index && Math.abs(now.fraction - was.fraction) < 0.01);
  ctx.residency(viewport, await probe(page));
  await page.setViewportSize({ width, height });
  ctx.leaks(await closeAndCountLeaks(page));
}

/** Touch rules that need a real browser: gutters, side taps, stopping a fling. */
async function touch(ctx) {
  const { page } = ctx;
  const { width, height } = page.viewportSize();
  const at = () => page.evaluate(() => window.__spike.reader.page);
  const toggles = () => page.evaluate(() => window.__spike.chromeToggles);
  await open(page, { fixture: 'manga', page: 4 });
  await page.touchscreen.tap(8, height / 2);
  ctx.check('a tap in the edge gutter does nothing', (await at()) === 4);
  await page.touchscreen.tap(width * 0.2, height / 2);
  ctx.check('a left tap goes forward in right-to-left manga', (await at()) === 5);
  await page.mouse.move(width * 0.3, height / 2);
  await page.mouse.down();
  await page.mouse.move(width * 0.75, height / 2, { steps: 6 });
  await page.mouse.up();
  ctx.check('a rightward swipe goes forward in right-to-left manga', (await at()) === 6);
  await page.touchscreen.tap(width / 2, height / 2);
  await page.waitForFunction(() => window.__spike.chromeToggles > 0, null, { timeout: 5000 }).catch(() => {});
  ctx.check('a single centre tap toggles the menu', (await toggles()) === 1);

  if (ctx.browserName === 'chromium') {
    // Only Chromium can be sent real two-finger touches.
    const cdp = await page.context().newCDPSession(page);
    const send = (type, gap) =>
      cdp.send('Input.dispatchTouchEvent', {
        type,
        touchPoints: gap ? [-gap, gap].map((dx, id) => ({ id, x: width / 2 + dx, y: height / 2 })) : [],
      });
    await send('touchStart', 30);
    for (let gap = 40; gap <= 90; gap += 10) await send('touchMove', gap);
    await send('touchEnd');
    const zoom = await page.evaluate(() => window.__spike.reader.zoom);
    ctx.check(`spreading two fingers to 3x their gap zooms 3x (${zoom.toFixed(2)})`, Math.abs(zoom - 3) < 0.05);
  }

  await open(page, { fixture: 'webtoon', engine: 'strip' });
  const base = await toggles();
  // Keeps moving until told to stop, so a slow machine cannot finish the scroll before the tap lands.
  await page.evaluate(() => {
    const { scroller } = window.__spike.reader;
    window.__fling = true;
    // Scripted scrolling ends after every step; a real fling only ends once.
    addEventListener('scrollend', (e) => window.__fling && e.stopPropagation(), { capture: true });
    const step = () => {
      scroller.scrollTop += 30;
      if (window.__fling) requestAnimationFrame(step);
    };
    step();
  });
  await page.waitForTimeout(150);
  await page.touchscreen.tap(width / 2, height / 3);
  ctx.check('a tap during a fling does not open the menu', (await toggles()) === base);
  await page.evaluate(() => (window.__fling = false));
  await page.waitForTimeout(1200);
  // Up to three goes: on a busy machine the press itself can last too long to count as a tap.
  for (let i = 0; i < 3 && (await toggles()) === base; i++) await page.touchscreen.tap(width / 2, height / 3);
  ctx.check('a tap once still does', (await toggles()) === base + 1);
  ctx.leaks(await closeAndCountLeaks(page));
}

/** Heap kept after repeating the same reading session. Chromium only: WebKit does not report its heap. */
async function memory(ctx) {
  const { page } = ctx;
  const cdp = await page.context().newCDPSession(page);
  const session = async () => {
    await open(page, { fixture: 'manga', page: 10, backend: '2d' });
    await press(page, 'ArrowLeft', 6);
    await open(page, { fixture: 'webtoon', engine: 'strip', page: 30 });
    for (const slice of [40, 90, 200]) {
      await scrollToSlice(page, slice, 0);
      await settle(page);
    }
    ctx.leaks(await closeAndCountLeaks(page));
    await page.evaluate(() => {
      window.__bench.forget();
      window.__readwanProbe.resetTimings();
    });
  };
  const heap = async () => {
    await cdp.send('HeapProfiler.collectGarbage');
    await cdp.send('HeapProfiler.collectGarbage');
    const { usedSize, embedderHeapUsedSize = 0, backingStorageSize = 0 } = await cdp.send('Runtime.getHeapUsage');
    return usedSize + embedderHeapUsedSize + backingStorageSize;
  };
  for (let i = 0; i < 3; i++) await session();
  const warm = await heap();
  for (let i = 0; i < 6; i++) await session();
  const end = await heap();
  ctx.add('browser.retainedMemoryGrowthRatio', Math.max(0, (end - warm) / warm));
  ctx.note(`heap ${(warm / MIB).toFixed(2)} MiB after warm-up, ${(end / MIB).toFixed(2)} MiB after 6 more sessions`);
}

/**
 * Every job for one browser. Only jobs marked emulateGpu need the slow software GPU. `context` overrides let the seam check cover fractional pixel densities.
 */
export function integrityJobs(browserName) {
  const jobs = [
    { name: 'touch', viewport: 'phone', run: touch },
    { name: 'night-ink', viewport: 'phone', run: nightInk },
    { name: 'context loss', viewport: 'phone', run: contextLoss, emulateGpu: true },
    ...['phone', 'ipad', 'desktop'].flatMap((viewport) => [
      { name: 'backends', viewport, run: backends, emulateGpu: true },
      { name: 'guided', viewport, run: guided, emulateGpu: true },
      { name: 'strip', viewport, run: strip },
      { name: 'seams', viewport, run: seams },
    ]),
    { name: 'seams at 2.625x', viewport: 'phone', context: { dpr: 2.625 }, run: seams },
    { name: 'seams at 1.5x', viewport: 'desktop', context: { dpr: 1.5 }, run: seams },
  ];
  if (browserName === 'chromium') jobs.push({ name: 'memory', viewport: 'phone', run: memory });
  return jobs;
}

export async function runIntegrityJob(browser, browserName, url, job) {
  const cell = `${browserName} ${job.viewport} ${job.name}`;
  const started = performance.now();
  const trials = [];
  const checks = [];
  const notes = [];
  const add = (metric, value) => trials.push({ metric, cell, value, controls: [] });
  const { page, problems } = await openApp(browser, url, job.viewport, job.context);
  const ctx = {
    page,
    browserName,
    add,
    check: (what, passed) => checks.push({ cell, what, passed: Boolean(passed) }),
    note: (text) => notes.push(`${cell}: ${text}`),
    leaks: (count) => add('browser.leakedImageResources', count),
    seams: (count) => add('browser.webtoonHairlineSeams', count),
    residency: (viewport, p) => {
      if (viewport === 'desktop') return;
      add('browser.mobileImageResidencyMiB', p.peakTotalBytes / MIB);
      ctx.check(
        `stays in budget (images ${(p.peakResidentBytes / MIB).toFixed(1)}, decoding ${(p.peakBitmapBytes / MIB).toFixed(1)} MiB, ${p.peakDecodesInFlight} decode at once)`,
        p.peakResidentBytes <= 64 * MIB && p.peakBitmapBytes <= 32 * MIB && p.peakDecodesInFlight <= 1,
      );
    },
  };
  try {
    await job.run(ctx, job.viewport);
    ctx.check(`no page errors ${problems.join('; ')}`, problems.length === 0);
  } catch (error) {
    ctx.check(`finished: ${String(error).split('\n')[0]} ${problems.join('; ')}`, false);
  }
  await page.context().close();
  return { cell, seconds: (performance.now() - started) / 1000, trials, checks, notes };
}
