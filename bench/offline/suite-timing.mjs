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

/** Time from a gesture until the frame after the one in which the new page is drawn. */
const timeTurns = (renderer, count, isBoundary) => renderer.evaluate(async ([count, isBoundary]) => {
  const { view, whenPreloaded } = { ...globalThis.readwanRenderer, view: globalThis.readwanRenderer.current.view };
  const pages = view.renderer;
  const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
  const times = [];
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
    const started = performance.now();
    await view.next();
    await frame();
    await frame();
    times.push(performance.now() - started);
    const now = { index: pages.getContents()[0].index, page: pages.page };
    if (isBoundary ? now.index !== from.index + 1 : now.index !== from.index || now.page !== from.page + 1) {
      throw new Error(`turn ${i} went from ${JSON.stringify(from)} to ${JSON.stringify(now)}`);
    }
  }
  return times;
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
    totals.pageTurn = summarize(await timeTurns(renderer, TURNS, false));
    await page.evaluate(() => globalThis.readwan.closeBook());
    await openBook(page, 'night');
    await renderer.evaluate(() => globalThis.readwanRenderer.current.view.goToFraction(0.2));
    totals.chapterBoundary = summarize(await timeTurns(renderer, TURNS, true));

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
