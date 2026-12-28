// How long a reader waits: opening the last book offline, turning a page, and
// crossing into the next chapter. No recording runs here; it would slow things down.
import { Checks } from './check.mjs';
import { downloadBook, openApp, openBook, openBrowser, percentile, rendererFrame, startServers } from './harness.mjs';
import { readPressure } from './quiet.mjs';

const RESUMES = 40;
const OTHER_BOOKS = 10;
const TURNS = 60;

const summarize = (values) => ({
  count: values.length,
  medianMs: Math.round(percentile(values, 0.5) * 10) / 10,
  p95Ms: Math.round(percentile(values, 0.95) * 10) / 10,
  maxMs: Math.round(Math.max(...values) * 10) / 10,
});

const getPlace = (renderer) => renderer.evaluate(() => {
  const { view } = globalThis.readwanRenderer.current;
  return { cfi: view.lastLocation.cfi, page: view.renderer.page, index: view.renderer.getContents()[0].index };
});

/** Back in the library, with nothing left to do: what a reader finds on waking the app. */
async function returnToLibrary(page, renderer) {
  await page.evaluate(() => globalThis.readwan.closeBook());
  await page.waitForFunction(() => globalThis.readwan.ahead !== undefined, undefined, { timeout: 10_000 });
  await page.evaluate(() => globalThis.readwan.ahead);
  await renderer.evaluate(() => globalThis.readwanRenderer.whenPreloaded());
}

/**
 * Time from a gesture until the frame after the one in which the next page first shows, and until the page has come to
 * rest. The pages slide, by design, so the second is mostly the length of that movement.
 */
const timeTurns = (renderer, count, isBoundary) => renderer.evaluate(async ([count, isBoundary]) => {
  const { view, whenPreloaded } = { ...globalThis.readwanRenderer, view: globalThis.readwanRenderer.current.view };
  const pages = view.renderer;
  const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
  // Resolves once everything else that belongs to the next frame has run, whichever asked for it first.
  const { port1, port2 } = new MessageChannel();
  const drawn = () => new Promise((resolve) => {
    port1.onmessage = resolve;
    requestAnimationFrame(() => port2.postMessage(0));
  });
  const shown = [];
  const settled = [];
  for (let i = 0; i < count; i += 1) {
    const { index } = pages.getContents()[0];
    if (isBoundary) await pages.goTo({ index, anchor: 1 });
    else {
      // past the ends of chapters, and past chapters of a single page
      for (let next = index + 1; pages.page >= pages.pages - 2; next += 1) {
        await pages.goTo({ index: next % view.book.sections.length, anchor: 0 });
      }
    }
    await whenPreloaded();
    await frame();
    const from = { index: pages.getContents()[0].index, page: pages.page };
    const offset = pages.start;
    const started = performance.now();
    let resting = false;
    const turned = view.next().finally(() => (resting = true));
    // The next page is beside this one, so the first movement is the first sight of it.
    do await drawn(); while (!resting && pages.start === offset && pages.getContents()[0].index === from.index);
    await frame();
    shown.push(performance.now() - started);
    await turned;
    await frame();
    await frame();
    settled.push(performance.now() - started);
    const now = { index: pages.getContents()[0].index, page: pages.page };
    if (isBoundary ? now.index !== from.index + 1 : now.index !== from.index || now.page !== from.page + 1) {
      throw new Error(`turn ${i} went from ${JSON.stringify(from)} to ${JSON.stringify(now)}`);
    }
  }
  port1.close();
  return { shown, settled };
}, [count, isBoundary]);

/** Two frames with nothing to do: what this computer adds to every number here. */
const timeIdle = (renderer) => renderer.evaluate(async (count) => {
  const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
  const times = [];
  for (let i = 0; i < count; i += 1) {
    const started = performance.now();
    await frame();
    await frame();
    times.push(performance.now() - started);
  }
  return times;
}, TURNS);

/**
 * The same slide with no reader in it: two pages of plain text and the same movement, timed the same way. A computer
 * that cannot do this in time says nothing about Readwan.
 */
const timePlainSlides = (renderer, count) => renderer.evaluate(async (count) => {
  const { port1, port2 } = new MessageChannel();
  const drawn = () => new Promise((resolve) => {
    port1.onmessage = resolve;
    requestAnimationFrame(() => port2.postMessage(0));
  });
  const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
  const pages = document.createElement('div');
  pages.style.cssText = 'position:fixed;inset:0;z-index:99;overflow:hidden;white-space:nowrap;background:#fff;color:#000';
  const text = 'It was a bright cold day in the harbour, and the boats had not yet come in. '.repeat(18);
  pages.innerHTML = `<p style="display:inline-block;box-sizing:border-box;width:100%;margin:0;padding:48px 24px;white-space:normal;vertical-align:top;font:18px/1.5 serif">${text}</p>`.repeat(2);
  document.body.append(pages);
  const shown = [];
  for (let i = 0; i < count; i += 1) {
    const from = pages.scrollLeft;
    const to = from ? 0 : pages.clientWidth;
    await frame();
    await frame();
    const started = performance.now();
    const rest = new Promise((resolve) => {
      const step = (now) => {
        const left = Math.min(1, Math.max(0, 1 - (now - started) / 220));
        pages.scrollLeft = to + (from - to) * left * left;
        if (left) requestAnimationFrame(step);
        else resolve();
      };
      requestAnimationFrame(step);
    });
    do await drawn(); while (pages.scrollLeft === from);
    await frame();
    shown.push(performance.now() - started);
    await rest;
  }
  pages.remove();
  port1.close();
  return shown;
}, count);

export async function runTiming(name, { library }) {
  const checks = new Checks('timing', name);
  let servers = await startServers({ library });
  const browser = await openBrowser(name);
  const totals = { cpuPressureBefore: readPressure() };
  try {
    const page = await openApp(browser, servers);
    const renderer = rendererFrame(page, 'epub');
    for (const id of ['night', 'notes']) await downloadBook(page, id);
    await openBook(page, 'notes');
    await renderer.evaluate(() => globalThis.readwanRenderer.current.view.goToFraction(0.43));
    await renderer.evaluate(() => globalThis.readwanRenderer.whenPreloaded());
    totals.idleFramePair = summarize(await timeIdle(renderer));
    // Before and after, so that a busy moment cannot fall on the reader alone and pass for its fault.
    const before = await timePlainSlides(renderer, TURNS);
    const turns = await timeTurns(renderer, TURNS, false);
    totals.plainSlides = [before, await timePlainSlides(renderer, TURNS)].map(summarize);
    totals.pageTurn = summarize(turns.shown);
    totals.pageTurnSettled = summarize(turns.settled);
    await page.evaluate(() => globalThis.readwan.closeBook());
    await openBook(page, 'night');
    await renderer.evaluate(() => globalThis.readwanRenderer.current.view.goToFraction(0.2));
    const crossings = await timeTurns(renderer, TURNS, true);
    totals.chapterBoundary = summarize(crossings.shown);
    totals.chapterBoundarySettled = summarize(crossings.settled);

    // from here on there is no network at all
    await servers.close();
    servers = null;

    const resumes = [];
    const wrongPlaces = [];
    for (let i = 0; i < RESUMES; i += 1) {
      await renderer.evaluate((fraction) => globalThis.readwanRenderer.current.view.goToFraction(fraction), ((i * 37) % 97) / 100);
      const left = await getPlace(renderer);
      await page.waitForFunction(async (cfi) =>
        (await globalThis.readwan.store.getProgress('night'))?.resumeLocator.canonical === cfi, left.cfi, { timeout: 5_000 });
      await returnToLibrary(page, renderer);
      await openBook(page, 'night');
      resumes.push(await page.evaluate(() => globalThis.readwan.lastResumeMs));
      const found = await getPlace(renderer);
      if (JSON.stringify(found) !== JSON.stringify(left)) wrongPlaces.push({ left, found });
    }
    totals.offlineResume = summarize(resumes);
    checks.expect('offline resume timings are valid non-negative durations', resumes.every((ms) => Number.isFinite(ms) && ms >= 0), `${resumes.slice(0, 5).join(', ')}`);
    checks.equal(`${RESUMES} offline resumes land on the page that was left`, wrongPlaces, []);

    // a book that was not the last one read: nothing is ready behind the library
    const others = [];
    for (let i = 0; i < OTHER_BOOKS; i += 1) {
      await returnToLibrary(page, renderer);
      await openBook(page, i % 2 ? 'night' : 'notes');
      others.push(await page.evaluate(() => globalThis.readwan.lastResumeMs));
    }
    totals.offlineOpenOtherBook = summarize(others);
    checks.equal('no unhandled errors', page.problems.filter((p) => !/ResizeObserver/.test(p)), []);
  } catch (error) {
    checks.expect('suite finished', false, error.stack);
  } finally {
    totals.cpuPressureAfter = readPressure();
    await browser.close();
    await servers?.close();
  }
  return { checks: checks.results, totals };
}
