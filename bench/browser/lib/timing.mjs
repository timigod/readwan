import { openApp } from './host.mjs';
import { frameStats, percentile } from './stats.ts';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const TURNS = 20;
const BOUNDARIES = 5;
const GESTURE_MS = 1000;
const PATIENCE_MS = 20000;
const FRAME_LIMITS = { missedFrameRatio: 0.02, frameIntervalP95Ratio: 1.1 };
const LATENCY_LIMIT = 50;

/** Waits for everything, or with 'complete' only for what is on screen and a page turn away. */
const settle = (page, what) => page.evaluate((what) => window.__bench.settled(what), what);

function checkClock(latencies, what) {
  const odd = latencies.filter((ms) => !(ms > 0 && ms < 3000));
  if (latencies.length === 0 || odd.length) throw new Error(`${what}: ${latencies.length} samples, odd: ${odd}`);
  return latencies;
}

async function frames(page, during) {
  await page.evaluate(() => window.__bench.startFrames());
  await during();
  return page.evaluate(() => window.__bench.stopFrames());
}

async function forMs(ms, step) {
  const end = performance.now() + ms;
  for (let i = 0; performance.now() < end; i++) await step(i);
}

async function drag(page, { width, height }) {
  const x = width / 2;
  const y = height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await forMs(GESTURE_MS, async (i) => {
    await page.mouse.move(x + Math.sin(i / 12) * width * 0.3, y + Math.cos(i / 17) * height * 0.15);
    await sleep(6);
  });
  await page.mouse.up();
}

async function wheel(page, ms = GESTURE_MS, step = 36) {
  await forMs(ms, async () => {
    await page.mouse.wheel(0, step);
    await sleep(8);
  });
}

/** The least any reader must do: pan one picture across a full-viewport canvas, or scroll a plain page. */
async function addControl(page, kind) {
  await page.evaluate((kind) => {
    const el = document.createElement(kind === 'scroll' ? 'div' : 'canvas');
    el.id = 'control';
    el.style.cssText = 'position:fixed;inset:0;width:100%;height:100%;z-index:9;touch-action:none';
    const log = (window.__control = { latencies: [], stop: false });
    const presented = (e) =>
      requestAnimationFrame(() => requestAnimationFrame(() => log.latencies.push(performance.now() - e.timeStamp)));
    if (kind === 'scroll') {
      el.style.overflow = 'auto';
      el.style.background = '#fff';
      el.innerHTML = Array.from({ length: 200 }, (_, i) => `<p style="height:300px;background:hsl(${i * 40} 60% 60%)">`).join('');
      el.addEventListener('wheel', presented, { passive: true });
    } else {
      el.width = Math.round(innerWidth * devicePixelRatio);
      el.height = Math.round(innerHeight * devicePixelRatio);
      const gl = kind === 'webgl2' && el.getContext('webgl2', { alpha: false, antialias: false, depth: false });
      const ctx = !gl && el.getContext('2d', { alpha: false });
      const picture = new OffscreenCanvas(el.width * 1.2, el.height);
      const art = picture.getContext('2d');
      for (let i = 0; i < 400; i++) {
        art.fillStyle = `hsl(${i * 31} 60% 60%)`;
        art.fillRect((i * 97) % picture.width, (i * 61) % picture.height, 80, 80);
      }
      const paint = (t) => {
        if (log.stop) return;
        if (gl) {
          gl.clearColor((t % 500) / 500, 0.4, 0.4, 1);
          gl.clear(gl.COLOR_BUFFER_BIT);
        } else {
          ctx.drawImage(picture, -((t / 10) % (el.width * 0.2)), 0);
        }
        requestAnimationFrame(paint);
      };
      requestAnimationFrame(paint);
      el.addEventListener('pointermove', presented);
      el.addEventListener('pointerup', presented);
    }
    document.body.append(el);
  }, kind);
}

const removeControl = (page) =>
  page.evaluate(() => {
    window.__control.stop = true;
    document.querySelector('#control').remove();
    return window.__control.latencies;
  });

async function control(page, kind, size, refreshMs) {
  await addControl(page, kind);
  const intervals = await frames(page, () => (kind === 'scroll' ? wheel(page) : drag(page, size)));
  await sleep(50);
  const latencies = checkClock(await removeControl(page), 'control input');
  return { ...frameStats(intervals, refreshMs), latencyP95: percentile(latencies, 0.95), worstFrame: Math.max(...intervals) };
}

const machineCoped = (c) =>
  c.missedFrameRatio <= FRAME_LIMITS.missedFrameRatio &&
  c.frameIntervalP95Ratio <= FRAME_LIMITS.frameIntervalP95Ratio &&
  c.latencyP95 <= LATENCY_LIMIT;

/**
 * Runs a trial between two controls. While the machine is too busy for the control to pass, waits rather than
 * starting. Goes again only if a control failed, whatever the trial itself gave. Out of time, it runs regardless and
 * the failed controls go on record.
 */
async function controlled(runControl, trial, patienceMs) {
  const deadline = performance.now() + patienceMs;
  for (;;) {
    const before = await runControl();
    const outOfTime = performance.now() > deadline;
    if (!machineCoped(before) && !outOfTime) {
      await sleep(500);
      continue;
    }
    const value = await trial();
    const controls = [before, await runControl()];
    if (controls.every(machineCoped) || outOfTime) return { value, controls };
  }
}

async function mangaTrial(page, size, refreshMs, backend) {
  await page.evaluate((backend) => window.__spike.open({ fixture: 'manga', page: 24, backend }), backend);
  await settle(page);
  await page.evaluate(() => window.__readwanProbe.resetTimings());
  // Right to left: the left third is "next". The run crosses a chapter boundary.
  for (let i = 0; i < TURNS; i++) {
    await page.mouse.click(size.width * 0.2, size.height / 2);
    await settle(page, 'complete');
  }
  const turns = await page.evaluate(() => [...window.__readwanProbe.turnLatencies]);
  await page.mouse.dblclick(size.width / 2, size.height / 2);
  await settle(page);
  if ((await page.evaluate(() => window.__spike.reader.zoom)) < 2) throw new Error('Double tap did not zoom');
  await page.evaluate(() => window.__readwanProbe.resetTimings());
  const intervals = await frames(page, () => drag(page, size));
  await sleep(60);
  const { inputs, drawMs } = await page.evaluate(() => {
    const p = window.__readwanProbe;
    return { inputs: [...p.inputLatencies], drawMs: p.drawMs / p.framesDrawn };
  });
  await page.evaluate(() => window.__spike.close());
  return {
    ...frameStats(intervals, refreshMs),
    turnP95: percentile(checkClock(turns, 'page turns'), 0.95),
    inputP95: percentile(checkClock(inputs, 'pan input'), 0.95),
    drawMs,
    backend,
  };
}

async function stripTrial(page, engine, refreshMs, backend) {
  await page.evaluate((o) => window.__spike.open({ fixture: 'webtoon', ...o }), { engine, backend });
  await settle(page);
  await page.mouse.move(100, 200);
  await page.evaluate(() => window.__readwanProbe.resetTimings());
  const intervals = await frames(page, () => wheel(page));
  await sleep(60);
  const scroll = await page.evaluate(() => {
    const p = window.__readwanProbe;
    return {
      inputs: [...p.inputLatencies],
      drawMs: p.drawMs / p.framesDrawn,
      blankFrameRatio: p.framesWithBlanks / p.framesDrawn,
      peakMiB: p.peakTotalBytes / 2 ** 20,
      backend: p.backend,
    };
  });
  const stalls = [];
  for (let chapter = 1; chapter <= BOUNDARIES; chapter++) {
    await page.evaluate(async (chapter) => {
      const { reader } = window.__spike;
      const { pages } = await (await fetch('/fixtures/webtoon.json')).json();
      const slice = pages.findIndex((p) => p.chapter === chapter);
      const top = reader.layout.boundaries[slice] / devicePixelRatio - innerHeight * 1.15;
      (reader.scroller ?? reader).scrollTop = top;
    }, chapter * 3);
    await settle(page);
    await page.evaluate(() => window.__readwanProbe.resetTimings());
    const crossing = await frames(page, () => wheel(page, 220, 60));
    const blanks = await page.evaluate(() => window.__readwanProbe.framesWithBlanks);
    // A frame that shows the boundary without its art is as much a stall as a late one.
    stalls.push(Math.max(...crossing) + blanks * refreshMs);
  }
  // A fling far faster than reading, to see which engine outruns its decoder.
  await page.evaluate(() => window.__readwanProbe.resetTimings());
  await wheel(page, 700, 400);
  const flingBlanks = await page.evaluate(() => window.__readwanProbe.framesWithBlanks / window.__readwanProbe.framesDrawn);
  await page.evaluate(() => window.__spike.close());
  return {
    ...frameStats(intervals, refreshMs),
    ...scroll,
    inputs: undefined,
    inputP95: percentile(checkClock(scroll.inputs, 'scroll input'), 0.95),
    boundaryP95: percentile(stalls, 0.95),
    flingBlankFrameRatio: flingBlanks,
  };
}

/** Times one browser at one viewport. Runs at 1x pixel density: without a GPU, more only times the emulator. */
export async function timeCell(browser, browserName, url, viewport) {
  const started = performance.now();
  const { page, problems } = await openApp(browser, url, viewport, { dpr: 1, hasTouch: false });
  const size = page.viewportSize();
  const cell = `${browserName} ${viewport}`;
  await page.bringToFront();
  const refreshMs = percentile(await frames(page, () => sleep(700)), 0.5);

  // WebKit on Linux draws WebGL in software but calls it "Apple GPU", so the reader cannot know to avoid it.
  const choice = browserName === 'webkit' && process.platform === 'linux' ? '2d' : 'auto';
  await page.evaluate((backend) => window.__spike.open({ fixture: 'manga', backend }), choice);
  const backend = await page.evaluate(() => window.__readwanProbe.backend);
  await page.evaluate(() => window.__spike.close());

  const manga = await controlled(
    () => control(page, backend, size, refreshMs),
    () => mangaTrial(page, size, refreshMs, backend),
    PATIENCE_MS,
  );
  const strip = await controlled(
    () => control(page, 'scroll', size, refreshMs),
    () => stripTrial(page, 'strip', refreshMs, backend),
    PATIENCE_MS,
  );
  const canvas = await controlled(
    () => control(page, backend, size, refreshMs),
    () => stripTrial(page, 'strip-canvas', refreshMs, backend),
    PATIENCE_MS / 2,
  );
  await page.context().close();
  if (problems.length) throw new Error(`${cell}: ${problems.join('; ')}`);

  const trials = [];
  const add = (metric, where, run, value, pick) =>
    trials.push({ metric: `browser.${metric}`, cell: `${cell} ${where}`, value: run.value[value], controls: run.controls.map((c) => c[pick]) });
  for (const [where, run] of [
    ['manga', manga],
    ['webtoon', strip],
  ]) {
    add('missedFrameRatio', where, run, 'missedFrameRatio', 'missedFrameRatio');
    add('frameIntervalP95Ratio', where, run, 'frameIntervalP95Ratio', 'frameIntervalP95Ratio');
    add('inputToVisibleP95Ms', where, run, 'inputP95', 'latencyP95');
  }
  add('cachedPageTurnP95Ms', 'manga', manga, 'turnP95', 'latencyP95');
  add('cachedChapterBoundaryP95Ms', 'webtoon', strip, 'boundaryP95', 'worstFrame');
  return { cell, seconds: (performance.now() - started) / 1000, refreshMs, trials, manga, strip, canvas };
}
