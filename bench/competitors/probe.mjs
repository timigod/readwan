/**
 * Measures a web reader from the outside: screen captures, the browser's own layout-shift entries, and process memory
 * from the operating system. Nothing here knows which reader it is looking at.
 */
import fs from 'node:fs';
import os from 'node:os';
import jpeg from 'jpeg-js';
import { blankTileShare, countWhiteFlashes, cumulativeLayoutShift, firstVisibleMs, isNewPicture } from './lib/metrics.ts';

export const PROFILES = {
  /** Shows the harness works. Too short to publish. */
  smoke: { repeats: 1, pageTurns: 20, chapterTurns: 12 },
  full: { repeats: 5, pageTurns: 199, chapterTurns: 100 },
};
const CAPTURE_WIDTH = 400;
/** Tiles across the screen: at every viewport one tile spans a whole period of the webtoon fixture's detail. */
const TILES_ACROSS = 8;
const FLING_PX = 5000;
const FLING_PX_PER_SECOND = 2000;
const STEP_PX = 50;

export const TOO_BUSY = 'this machine was too busy to scroll at full speed';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function decode({ t, data }) {
  const { width: w, height: h, data: rgba } = jpeg.decode(data, { useTArray: true, formatAsRGBA: true });
  const luma = new Uint8Array(w * h);
  for (let i = 0; i < luma.length; i++) luma[i] = (rgba[i * 4] * 299 + rgba[i * 4 + 1] * 587 + rgba[i * 4 + 2] * 114) / 1000;
  return { t, w, h, luma };
}

const BLANK = (like) => ({ ...like, luma: new Uint8Array(like.luma.length) });

/** Records what the screen shows. Frames are decoded only after recording stops, so decoding never slows the reader. */
async function record(page, viewport) {
  const frames = [];
  let changedAt = Date.now();
  const width = Math.min(CAPTURE_WIDTH, viewport.width);
  await page.screencast.start({
    size: { width, height: Math.round((viewport.height * width) / viewport.width) },
    quality: 80,
    onFrame: ({ data, timestamp }) => {
      if (!frames.length || !frames.at(-1).data.equals(data)) changedAt = Date.now();
      frames.push({ t: timestamp, data });
    },
  });
  const recorder = {
    /** Waits until the picture has not changed for `ms`, or gives up after `limit`. */
    async quiet(ms, limit = 15_000) {
      const from = Date.now();
      while (Date.now() - Math.max(changedAt, from) < ms && Date.now() - from < limit) await sleep(20);
    },
    /** Waits for the screen to react to something done at `since`, then for it to come to rest. */
    async reacted(since, limit = 3000) {
      while (changedAt < since && Date.now() - since < limit) await sleep(10);
      await recorder.quiet(400, limit);
    },
    /**
     * Waits for a still screen holding something that was not there when the book was opened. A start page is already a
     * still picture, and a loaded image can reach the recorder late on a busy machine. False if it never comes.
     */
    async settled(openedAt, limit = 20_000) {
      const from = Date.now();
      while (Date.now() - from < limit) {
        await recorder.quiet(800);
        const before = frames.findLast((f) => f.t < openedAt);
        const last = frames.at(-1);
        if (last && last !== before && isNewPicture(decode(last), before ? decode(before) : BLANK(decode(last)), Math.floor(width / TILES_ACROSS))) return true;
      }
      return false;
    },
    async stop() {
      await page.screencast.stop();
      // Around a navigation Chromium can send a frame of another size; it cannot be compared with the rest.
      const decoded = frames.map(decode);
      const { w, h } = decoded.at(-1);
      return decoded.filter((f) => f.w === w && f.h === h);
    },
  };
  return recorder;
}

/** Waits for a loaded page-sized image or a screen of text in any frame. Only decides when to stop looking. */
async function contentReady(page, kind, limit = 30_000) {
  for (const from = Date.now(); Date.now() - from < limit; await sleep(50)) {
    for (const frame of page.frames()) {
      const found = await frame.evaluate((wantText) => {
        if (wantText) return (document.body?.innerText.length ?? 0) > 200;
        const big = (e) => e.getBoundingClientRect().width * e.getBoundingClientRect().height > (innerWidth * innerHeight) / 4;
        return [...document.querySelectorAll('img, canvas, image')].some((e) => big(e) && (!(e instanceof HTMLImageElement) || (e.complete && e.naturalWidth > 0)));
      }, kind === 'epub').catch(() => false); // a frame can navigate away mid-check
      if (found) return true;
    }
  }
  return false;
}

/** Resident memory of the browser and everything it started, sampled from /proc. */
function watchMemory(rootPid) {
  if (os.platform() !== 'linux') return { stop: () => null };
  const tree = (pid) => {
    try {
      const resident = Number(fs.readFileSync(`/proc/${pid}/statm`, 'utf8').split(' ')[1]) * 4096;
      const children = fs.readdirSync(`/proc/${pid}/task`).flatMap((tid) => fs.readFileSync(`/proc/${pid}/task/${tid}/children`, 'utf8').split(' ').filter(Boolean));
      return children.reduce((sum, child) => sum + tree(child), resident);
    } catch {
      return 0; // the process ended between listing and reading
    }
  };
  let peak = 0;
  const sample = () => { peak = Math.max(peak, tree(rootPid)); };
  sample();
  const timer = setInterval(sample, 250);
  return { stop: () => { sample(); clearInterval(timer); return peak / 2 ** 20; } };
}

const missing = (reason) => ({ value: null, reason });
const measured = (value, reason) => (value === null ? missing(reason) : { value });

const SHIFT_LOG = () => {
  globalThis.__shifts = [];
  if (PerformanceObserver.supportedEntryTypes.includes('layout-shift')) {
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) if (!e.hadRecentInput) globalThis.__shifts.push({ t: performance.timeOrigin + e.startTime, value: e.value });
    }).observe({ type: 'layout-shift', buffered: true });
  } else globalThis.__shifts = null;
};

async function layoutShifts(page, since) {
  const logs = await Promise.all(page.frames().map((f) => f.evaluate(() => globalThis.__shifts).catch(() => [])));
  if (logs.includes(null)) return null;
  return logs.flat().filter((s) => s && s.t >= since).sort((a, b) => a.t - b.t);
}

/** Scrolls at a fixed speed. Steps grow when input is delivered late, so a slow machine cannot turn a fling into a crawl. */
async function fling(page, distance) {
  const started = Date.now();
  for (let done = 0; done < distance; ) {
    const due = Math.min(distance, ((Date.now() - started) / 1000) * FLING_PX_PER_SECOND);
    if (due - done < STEP_PX && due < distance) {
      await sleep(5);
      continue;
    }
    await page.mouse.wheel(0, due - done);
    done = due;
  }
  return Date.now() - started;
}

/** One pass over the three books in a fresh browser. `shots` is a file prefix for a closing screenshot of each book. */
export async function probeOnce({ browserType, target, viewport, pageTurns, chapterTurns, shots }) {
  const server = await browserType.launchServer({ headless: true });
  const memory = watchMemory(server.process().pid);
  const evidence = {};
  const metrics = {};
  try {
    const browser = await browserType.connect(server.wsEndpoint());
    const context = await browser.newContext({ viewport, colorScheme: 'dark' });
    await context.addInitScript(SHIFT_LOG);

    /** Opens a book; `use` runs while the screen is being recorded. */
    const scenario = async (kind, use) => {
      if (!target.keys[kind]) return missing(`the reader does not open ${kind} files`);
      const page = await context.newPage();
      try {
        await target.prepare(page, kind);
        const recorder = await record(page, viewport);
        const askedAt = Date.now();
        const openedAt = (await target.open(page, kind)) ?? askedAt;
        if (openedAt !== askedAt) evidence.handOverMs = openedAt - askedAt;
        if (!(await contentReady(page, kind))) return missing('the reader never showed the book');
        (evidence.readyMs ??= {})[kind] = Date.now() - openedAt; // cross-check on the picture-based timing
        if (!(await recorder.settled(openedAt))) return missing('the reader never showed the book');
        const result = await use({ page, recorder, openedAt });
        if (shots) {
          await sleep(2_000); // the measuring is over, and the last turn may still be on its way
          await page.screenshot({ path: `${shots}-${kind}.png` });
        }
        return result;
      } finally {
        await page.close();
      }
    };

    metrics.ttfpMs = await scenario('manga', async ({ page, recorder, openedAt }) => {
      const frames = await recorder.stop();
      evidence.openFrames = frames.length;
      for (let i = 0; i < pageTurns; i++) {
        await page.keyboard.press(target.keys.manga);
        await sleep(100);
      }
      return measured(firstVisibleMs(frames, openedAt, Math.floor(frames[0].w / TILES_ACROSS)), 'the first page had no picture on it');
    });

    metrics.blankTileShare = await scenario('webtoon', async ({ page, recorder, openedAt }) => {
      await page.mouse.move(viewport.width / 2, viewport.height / 2);
      const flungAt = Date.now();
      evidence.flingMs = await fling(page, FLING_PX);
      await recorder.quiet(500, 3000);
      const frames = await recorder.stop();
      await fling(page, FLING_PX); // on through the next chapter boundary, for layout shift only
      const shifts = await layoutShifts(page, openedAt);
      metrics.cls = shifts ? { value: cumulativeLayoutShift(shifts) } : missing('this browser does not report layout shift');
      const settled = frames.findLast((f) => f.t < flungAt);
      const flung = frames.filter((f) => f.t >= flungAt);
      evidence.flingFrames = flung.length;
      if (evidence.flingMs > 1.5 * (FLING_PX / FLING_PX_PER_SECOND) * 1000) return missing(TOO_BUSY);
      if (flung.length < 5) return missing('the strip did not scroll');
      return measured(blankTileShare(flung, settled, Math.floor(settled.w / TILES_ACROSS)), 'no strip filled the screen');
    });
    metrics.cls ??= metrics.blankTileShare;

    metrics.whiteFlashFrames = await scenario('epub', async ({ page, recorder }) => {
      const turns = [];
      for (let i = 0; i < chapterTurns; i++) {
        turns.push(Date.now());
        await page.keyboard.press(target.keys.epub);
        await recorder.reacted(turns.at(-1));
      }
      const frames = await recorder.stop();
      const result = countWhiteFlashes(frames, turns);
      Object.assign(evidence, { turnFrames: frames.length, turnsObserved: result.turnsObserved, turnsWithFlash: result.turnsWithFlash });
      return result.turnsObserved < chapterTurns * 0.9 ? missing('the reader did not turn the page on most key presses') : { value: result.whiteFrames };
    });
    await browser.close();
  } finally {
    metrics.peakRssMiB = measured(memory.stop(), 'process memory is only read on Linux');
    await server.close();
  }
  return { metrics, evidence };
}
