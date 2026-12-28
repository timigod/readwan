// 100 chapter turns at night. Every frame the browser presents is captured and
// decoded, and any that shows a light area, or no page at all, is counted.
import { Checks } from './check.mjs';
import { downloadBook, openApp, openBook, openBrowser, rendererFrame, startServers } from './harness.mjs';

const TURNS = 100;
/** The turns are shared out over this many browsers. */
const BROWSERS = 2;
/** Text covers a few percent of a page; a bare white box covers far more. */
const MAX_LIGHT_SHARE = 0.35;
/** A page with nothing on it. A chapter can end on a page of one word, which covers 0.0017 of the screen; that is a page. */
const MIN_INK_SHARE = 0.0005;

/** Records presented frames while `run` is going. */
async function record(page, run) {
  const frames = [];
  await page.screencast.start({ size: { width: 194, height: 422 }, quality: 70, onFrame: ({ data }) => void frames.push(data) });
  try {
    await run();
    await page.waitForTimeout(150);
  } finally {
    await page.screencast.stop();
  }
  return frames;
}

/** Decodes frames in a separate page of the same browser, a few at a time. */
async function inspect(browser, frames) {
  const page = await browser.context.newPage();
  const results = [];
  try {
    for (let at = 0; at < frames.length; at += 25) {
      results.push(...await page.evaluate(async (images) => {
        const canvas = new OffscreenCanvas(98, 211);
        const context = canvas.getContext('2d', { willReadFrequently: true });
        return Promise.all(images.map(async (base64) => {
          const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
          const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/jpeg' }));
          return bitmap;
        })).then((bitmaps) => bitmaps.map((bitmap) => {
          context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
          bitmap.close();
          const { data } = context.getImageData(0, 0, canvas.width, canvas.height);
          let light = 0;
          let ink = 0;
          // the largest share of light pixels in any block of 14 by 14
          const blocks = new Map();
          for (let i = 0; i < data.length; i += 4) {
            const luma = data[i] * 0.299 + data[i + 1] * 0.587 + data[i + 2] * 0.114;
            if (luma > 24) ink += 1;
            if (luma <= 150) continue;
            light += 1;
            const pixel = i / 4;
            const block = Math.floor((pixel % canvas.width) / 14) + 100 * Math.floor(pixel / canvas.width / 14);
            blocks.set(block, (blocks.get(block) ?? 0) + 1);
          }
          const pixels = canvas.width * canvas.height;
          return { light: light / pixels, ink: ink / pixels, whitestBlock: Math.max(0, ...blocks.values()) / 196 };
        }));
      }, frames.slice(at, at + 25).map((data) => Buffer.from(data).toString('base64'))));
    }
  } finally {
    await page.close();
  }
  return results;
}

const isWhite = ({ light, whitestBlock }) => light > MAX_LIGHT_SHARE || whitestBlock > 0.9;
const isBlank = ({ ink }) => ink < MIN_INK_SHARE;

/** A part of the turns, in a browser of its own. Only one of them runs the controls. */
async function turnChapters(name, library, { first, turns, withControls }, checks, totals) {
  const servers = await startServers({ library });
  const browser = await openBrowser(name, { colorScheme: 'light' });
  try {
    const page = await openApp(browser, servers);
    const renderer = rendererFrame(page, 'epub');
    await downloadBook(page, 'night');
    await openBook(page, 'night');
    await renderer.evaluate((index) => globalThis.readwanRenderer.current.view.goTo(index), first);
    await renderer.evaluate(() => globalThis.readwanRenderer.whenPreloaded());

    let turned = null;
    const frames = await record(page, async () => {
      turned = await renderer.evaluate(async (count) => {
        const { view } = globalThis.readwanRenderer.current;
        const { renderer: pages } = view;
        const visited = [];
        for (let i = 0; i < count; i += 1) {
          // to the last page of this chapter, then the same turn a tap makes
          await pages.goTo({ index: pages.getContents()[0].index, anchor: 1 });
          await view.next();
          visited.push(pages.getContents()[0].index);
        }
        return visited;
      }, turns);
    });
    checks.equal(`${turns} chapter turns from chapter ${first + 1}, each into the next one`, turned, Array.from({ length: turns }, (_, i) => first + i + 1));
    const seen = await inspect(browser, frames);
    totals.turns = (totals.turns ?? 0) + turned.length;
    totals.frames = (totals.frames ?? 0) + seen.length;
    totals.whiteFrames = (totals.whiteFrames ?? 0) + seen.filter(isWhite).length;
    totals.blankFrames = (totals.blankFrames ?? 0) + seen.filter(isBlank).length;
    // only changed frames are presented, so this is at least one for every turn
    checks.expect('every turn was captured', seen.length >= turns * 0.95, `${seen.length} frames`);

    // The detector has to notice what it is looking for: the same turns, each with
    // a single white (then a single empty) picture put in on purpose.
    if (withControls) {
      let presented = 0;
      const captured = await record(page, async () => {
        presented = await renderer.evaluate(async () => {
          const flicker = document.createElement('div');
          document.body.append(flicker);
          for (let n = 0; n < 60; n += 1) {
            flicker.style.cssText = `position:fixed;inset:0;z-index:99;background:${n % 2 ? '#333' : '#000'}`;
            await new Promise((resolve) => requestAnimationFrame(resolve));
          }
          flicker.remove();
          return 60;
        });
      });
      totals.captureRate = Math.min(1, Math.round((captured.length / presented) * 100) / 100);
      checks.expect('nearly every frame on screen is captured', totals.captureRate >= 0.9, `${captured.length} of ${presented}`);
    }
    if (withControls) for (const [kind, isSeen] of [['white', isWhite], ['blank', isBlank]]) {
      const flashes = 10;
      const control = await inspect(browser, await record(page, () => renderer.evaluate(async ([count, kind]) => {
        const { view } = globalThis.readwanRenderer.current;
        const frame = () => new Promise((resolve) => requestAnimationFrame(resolve));
        for (let i = 0; i < count; i += 1) {
          const flash = document.createElement('div');
          flash.style.cssText = `position:fixed;inset:0;z-index:99;background:${kind === 'white' ? '#fff' : '#000'}`;
          document.body.append(flash);
          await frame();
          await frame();
          flash.remove();
          for (let n = 0; n < 6; n += 1) await frame();
          await view.next();
        }
      }, [flashes, kind])));
      const caught = control.filter(isSeen).length;
      totals[`${kind}ControlFrames`] = caught;
      checks.expect(`the detector notices a single ${kind} frame`, caught >= flashes * 0.9, `${caught} frames for ${flashes} flashes`);
    }
    checks.equal('no unhandled errors', page.problems.filter((p) => !/ResizeObserver/.test(p)), []);
  } finally {
    await browser.close();
    await servers.close();
  }
}

export async function runDark(name, { library }) {
  const checks = new Checks('dark', name);
  const totals = {};
  const turns = TURNS / BROWSERS;
  await Promise.all(Array.from({ length: BROWSERS }, (_, i) =>
    checks.within(90, `turns ${i * turns + 1} to ${(i + 1) * turns}`, () =>
      turnChapters(name, library, { first: i * turns, turns, withControls: i === 0 }, checks, totals))));
  checks.equal('100 chapter turns were made', totals.turns, TURNS);
  checks.equal('no white frames', totals.whiteFrames, 0);
  checks.equal('no blank frames', totals.blankFrames, 0);
  return { checks: checks.results, totals };
}
