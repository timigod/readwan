// What a reader does in a book: turn, highlight, open notes, follow links, change
// type, and run into a damaged chapter.
import { checkFriendCopyForBannedJargon } from '../../packages/core/interaction-contract.ts';
import { random } from './fixtures.mjs';
import { Checks } from './check.mjs';
import { downloadBook, openApp, openBook, openBrowser, rendererFrame, startServers } from './harness.mjs';

/** Long enough for something that should not happen to have happened. */
const settle = (page) => page.waitForTimeout(500);

/** Polls until the value is right, or returns the last wrong one for the report. */
async function until(read, isRight, seconds = 20) {
  const giveUpAt = Date.now() + seconds * 1000;
  let value = await read();
  while (!isRight(value) && Date.now() < giveUpAt) {
    await new Promise((resolve) => setTimeout(resolve, 50));
    value = await read();
  }
  return value;
}

/** Where the reader is, as the renderer sees it. */
const getPlace = (renderer) => renderer.evaluate(() => {
  const { view } = globalThis.readwanRenderer.current;
  const { cfi, range } = view.lastLocation;
  return {
    cfi, index: view.renderer.getContents()[0].index, page: view.renderer.page, pages: view.renderer.pages,
    firstWords: range.toString().replace(/\s+/g, ' ').trim().slice(0, 40),
  };
});

/** Makes highlights from real selections, through the same bridge a reader uses. */
async function addHighlights(page, renderer, chapters, perChapter, seed) {
  const rand = random(seed);
  const made = [];
  for (const index of chapters) {
    await renderer.evaluate((i) => globalThis.readwanRenderer.current.view.goTo(i), index);
    for (let n = 0; n < perChapter; n += 1) {
      await renderer.evaluate(([a, b]) => {
        const { doc } = globalThis.readwanRenderer.current.view.renderer.getContents()[0];
        const texts = [];
        const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
        while (walker.nextNode()) {
          if (walker.currentNode.data.trim().length > 6 && !walker.currentNode.parentElement.closest('rt, a, aside')) texts.push(walker.currentNode);
        }
        const from = Math.floor(a * (texts.length - 2));
        const start = texts[from];
        // some inside one piece of text, some across elements
        const end = b < 0.6 ? start : texts[from + 1];
        const range = doc.createRange();
        const startOffset = Math.floor(b * (start.data.length / 2));
        range.setStart(start, startOffset);
        range.setEnd(end, end === start ? Math.min(end.data.length, startOffset + 5 + Math.floor(a * 60)) : Math.ceil(end.data.length / 2));
        doc.getSelection().removeAllRanges();
        doc.getSelection().addRange(range);
      }, [rand(), rand()]);
      await page.waitForFunction(() => globalThis.readwan.selection !== null, undefined, { timeout: 45_000 });
      made.push(await page.evaluate(async () => {
        const anchor = globalThis.readwan.selection;
        return { id: await globalThis.readwan.addHighlight(anchor), quote: anchor.exactQuote, spineHref: anchor.spineHref };
      }));
      await renderer.evaluate(() => globalThis.readwanRenderer.current.view.deselect());
    }
  }
  return made;
}

/**
 * For every highlight: is something drawn, on exactly the words that were marked?
 * Hit-tests the drawing at the middle of every character of each chapter, once.
 */
async function verifyHighlights(renderer, made) {
  const plain = (text) => text.replace(/\s+/g, '');
  const covered = {};
  for (const spineHref of new Set(made.map((h) => h.spineHref))) {
    Object.assign(covered, await renderer.evaluate(async (spineHref) => {
      const { view, book } = globalThis.readwanRenderer.current;
      const index = book.sections.findIndex((s) => s.id === spineHref);
      await view.goTo(index);
      const { overlayer, doc } = view.renderer.getContents()[0];
      const words = {};
      const texts = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
      const range = doc.createRange();
      while (texts.nextNode()) {
        const node = texts.currentNode;
        if (node.parentElement.closest('rt, rp')) continue;
        for (let i = 0; i < node.data.length; i += 1) {
          range.setStart(node, i);
          range.setEnd(node, i + 1);
          const rect = range.getBoundingClientRect();
          if (!rect.width && !rect.height) continue;
          const point = { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
          for (const id of globalThis.readwanRenderer.hitTestAll(overlayer, point)) words[id] = (words[id] ?? '') + node.data[i];
        }
      }
      return words;
    }, spineHref));
  }
  return made.filter(({ id, quote }) => plain(covered[id] ?? '') !== plain(quote))
    .map(({ id, quote }) => ({ quote: quote.slice(0, 60), covered: (covered[id] ?? '').slice(0, 60) }));
}

async function tapAt(page, xShare, yShare = 0.5) {
  const { width, height } = page.viewportSize();
  await page.touchscreen.tap(width * xShare, height * yShare);
}

const parts = {
  async highlights(checks, page, renderer, totals) {
    await openBook(page, 'notes');
    const made = await addHighlights(page, renderer, [0, 2, 4], 6, 11);
    totals.highlights = (totals.highlights ?? 0) + made.length;
    const verify = async (label) => {
      await settle(page);
      const wrong = await verifyHighlights(renderer, made);
      totals.verified = (totals.verified ?? 0) + made.length;
      totals.wrong = (totals.wrong ?? 0) + wrong.length;
      checks.equal(`highlights stay on their words: ${label}`, wrong, []);
    };
    await verify('as made');
    await page.evaluate(() => globalThis.readwan.setTheme({ fontSize: 27, fontFamily: 'sans' }));
    await verify('large sans type');
    await page.setViewportSize({ width: 1180, height: 820 });
    await verify('tablet landscape, two columns');
    await page.setViewportSize({ width: 390, height: 844 });
    await page.evaluate(() => globalThis.readwan.setTheme({ fontSize: 18, fontFamily: 'book' }));
    await page.evaluate(() => globalThis.readwan.closeBook());
    await openBook(page, 'notes');
    await verify('after closing and reopening');

    // the DOM of the book is untouched: highlights live in a separate layer
    checks.equal('the book itself is not modified', await renderer.evaluate(() =>
      globalThis.readwanRenderer.current.view.renderer.getContents()[0].doc.querySelectorAll('mark, [data-highlight]').length), 0);

    // a corrected edition: every position has moved, only the words can find them
    const saved = await page.evaluate(() => globalThis.readwan.store.listHighlights('notes'));
    await page.evaluate(() => globalThis.readwan.closeBook());
    await page.evaluate(async (all) => {
      for (const { anchor, quote } of all) await globalThis.readwan.store.addHighlight('revised', { anchor, quote });
    }, saved);
    const moved = (await page.evaluate(() => globalThis.readwan.store.listHighlights('revised')))
      .map(({ id, anchor }) => ({ id, quote: JSON.parse(anchor).exactQuote, spineHref: JSON.parse(anchor).spineHref }));
    await openBook(page, 'revised');
    const wrong = await verifyHighlights(renderer, moved);
    totals.verified += moved.length;
    totals.wrong += wrong.length;
    checks.equal('highlights find their words in a corrected edition', wrong, []);
    await page.evaluate(() => globalThis.readwan.closeBook());
  },

  async vertical(checks, page, renderer, totals) {
    await openBook(page, 'vertical');
    const made = await addHighlights(page, renderer, [0, 3], 5, 12);
    totals.highlights = (totals.highlights ?? 0) + made.length;
    const check = async (label) => {
      const wrong = await verifyHighlights(renderer, made);
      totals.verified = (totals.verified ?? 0) + made.length;
      totals.wrong = (totals.wrong ?? 0) + wrong.length;
      checks.equal(`vertical text: highlights stay on their words: ${label}`, wrong, []);
    };
    await check('as made');
    await page.evaluate(() => globalThis.readwan.setTheme({ fontSize: 26 }));
    await settle(page);
    await check('larger type');
    checks.expect('vertical text: readings are not part of the quotation', made.every(({ quote }) => !/わがはい|けんとう/.test(quote)), 'ruby in quote');
    await renderer.evaluate(() => globalThis.readwanRenderer.current.view.goTo(0));
    const before = await getPlace(renderer);
    await tapAt(page, 0.1);
    const after = await until(() => getPlace(renderer), ({ cfi }) => cfi !== before.cfi);
    checks.expect('vertical text: a tap on the left goes forward', after.index > before.index || after.page === before.page + 1, JSON.stringify({ before, after }));
    await tapAt(page, 0.9);
    checks.equal('vertical text: a tap on the right goes back', (await until(() => getPlace(renderer), ({ cfi }) => cfi === before.cfi)).cfi, before.cfi);
    await page.evaluate(() => globalThis.readwan.closeBook());
  },

  async notes(checks, page, renderer) {
    await openBook(page, 'notes');
    const tapLink = async (selector) => {
      await renderer.evaluate((s) => {
        const { view } = globalThis.readwanRenderer.current;
        const { index } = view.renderer.getContents()[0];
        return view.renderer.goTo({ index, anchor: (doc) => doc.querySelector(s) });
      }, selector);
      const point = await renderer.evaluate((s) => {
        const { doc } = globalThis.readwanRenderer.current.view.renderer.getContents()[0];
        // the first line of it: a link may wrap, and the middle of its box is then not on it
        const [link] = doc.querySelector(s).getClientRects();
        const frame = doc.defaultView.frameElement.getBoundingClientRect();
        return { x: frame.left + link.left + link.width / 2, y: frame.top + link.top + link.height / 2 };
      }, selector);
      const place = await getPlace(renderer);
      await page.touchscreen.tap(point.x, point.y);
      return place;
    };
    const note = renderer.locator('#note-scrim');
    const noteText = async () => {
      for (const frame of renderer.childFrames()) {
        const text = await frame.evaluate(() => document.body?.innerText ?? '').catch(() => '');
        if (/^(Footnote|Endnote|\d?\.?\s*Endnote)/.test(text.trim())) return text.trim();
      }
      return '';
    };

    for (const [label, selector, expected] of [
      ['footnote', '#r0', 'Footnote 0'], ['endnote in another chapter', 'sup a', 'Endnote 0'],
    ]) {
      await tapLink(selector);
      await note.waitFor({ state: 'visible', timeout: 45_000 });
      await settle(page);
      const place = await getPlace(renderer);
      const text = await until(noteText, (t) => t.includes(expected));
      checks.expect(`${label}: opens over the page`, text.includes(expected), text);
      await tapAt(page, 0.9, 0.2);
      await settle(page);
      checks.equal(`${label}: the tap that closes it does not turn the page`, await getPlace(renderer), place);
      checks.expect(`${label}: it is closed`, await note.isHidden(), 'still open');
      await tapAt(page, 0.9, 0.2);
      const { cfi } = await until(() => getPlace(renderer), (now) => now.cfi !== place.cfi);
      checks.expect(`${label}: the next tap turns the page`, cfi !== place.cfi, 'did not move');
    }

    const left = await tapLink('a.jump');
    await page.locator('#return').waitFor({ state: 'visible', timeout: 45_000 });
    const landed = await getPlace(renderer);
    checks.equal('a link goes to its chapter', landed.index, 3);
    checks.equal('the way back is offered in plain words', await page.locator('#return').textContent(), 'Back to where you were');
    await page.locator('#return').click();
    const back = await until(() => getPlace(renderer), ({ cfi }) => cfi === left.cfi);
    checks.equal('the way back returns to exactly the page it left', back, left);
    checks.expect('the way back is gone once used', await page.locator('#return').isHidden(), 'still visible');
    const copy = await page.evaluate(() => document.body.innerText);
    checks.equal('no jargon on screen', checkFriendCopyForBannedJargon(copy), []);
    await page.evaluate(() => globalThis.readwan.closeBook());
  },

  async selecting(checks, page, renderer) {
    await openBook(page, 'notes');
    const start = await getPlace(renderer);
    await tapAt(page, 0.5);
    const getChrome = () => page.evaluate(() => document.body.dataset.chrome ?? 'hidden');
    checks.equal('a tap in the middle shows the controls', await until(getChrome, (chrome) => chrome === 'shown'), 'shown');
    await tapAt(page, 0.5);
    await tapAt(page, 0.02);
    await tapAt(page, 0.98);
    await settle(page);
    checks.equal('taps at the very edge do nothing', (await getPlace(renderer)).cfi, start.cfi);

    await renderer.evaluate(() => {
      const { doc } = globalThis.readwanRenderer.current.view.renderer.getContents()[0];
      doc.getSelection().selectAllChildren(doc.querySelector('p'));
    });
    await page.locator('#highlight').waitFor({ state: 'visible', timeout: 45_000 });
    await swipe(page, 0.8, 0.2);
    await settle(page);
    checks.equal('swiping while text is selected does not turn the page', (await getPlace(renderer)).page, start.page);
    await renderer.evaluate(() => globalThis.readwanRenderer.current.view.deselect());
    await settle(page);
    await swipe(page, 0.01, 0.6);
    await settle(page);
    checks.equal('a swipe from the screen edge is left to the system', (await getPlace(renderer)).page, start.page);
    await swipe(page, 0.8, 0.2);
    await until(() => getPlace(renderer), (now) => now.page !== start.page);
    await settle(page);
    checks.equal('a swipe turns one page', (await getPlace(renderer)).page, start.page + 1);
    await page.evaluate(() => globalThis.readwan.closeBook());
  },

  async damaged(checks, page, renderer) {
    await openBook(page, 'damaged');
    await renderer.evaluate(() => globalThis.readwanRenderer.current.view.goTo(1));
    await settle(page);
    const place = await getPlace(renderer);
    const saved = await page.evaluate(() => globalThis.readwan.store.getProgress('damaged'));
    await tapAt(page, 0.9);
    await page.locator('#message').waitFor({ state: 'visible', timeout: 45_000 });
    checks.equal('a chapter that cannot load leaves the reader in place', await getPlace(renderer), place);
    checks.equal('and does not change the saved place', await page.evaluate(() => globalThis.readwan.store.getProgress('damaged')), saved);
    await tapAt(page, 0.1);
    checks.equal('turning back still works', (await until(() => getPlace(renderer), ({ index }) => index === 0)).index, 0);
    await renderer.evaluate(() => globalThis.readwanRenderer.current.view.goTo(3));
    checks.equal('chapters after it still open', (await getPlace(renderer)).index, 3);
    await page.evaluate(() => globalThis.readwan.closeBook());
  },

  async fonts(checks, page, renderer) {
    await openBook(page, 'fonts');
    checks.expect('the embedded font loads through the sandbox', await renderer.evaluate(async () => {
      const { doc } = globalThis.readwanRenderer.current.view.renderer.getContents()[0];
      await doc.fonts.ready;
      return [...doc.fonts].some((f) => f.family.includes('Embedded') && f.status === 'loaded');
    }), 'not loaded');
    const place = await renderer.evaluate(async () => {
      const { view } = globalThis.readwanRenderer.current;
      // far enough in for a wider font to add whole pages before it
      await view.renderer.goTo({ index: 0, anchor: 0.8 });
      const { range } = view.lastLocation;
      globalThis.keptStart = { node: range.startContainer, offset: range.startOffset };
      const { doc } = view.renderer.getContents()[0];
      return { page: view.renderer.page, width: doc.querySelector('p').getClientRects()[0]?.width, height: doc.body.getBoundingClientRect().width };
    });
    await renderer.evaluate(async () => {
      const { doc } = globalThis.readwanRenderer.current.view.renderer.getContents()[0];
      const embedded = [...doc.styleSheets].flatMap((s) => [...s.cssRules]).find((r) => r instanceof doc.defaultView.CSSFontFaceRule);
      const url = /url\("([^"]+)"\)/.exec(embedded.style.getPropertyValue('src'))[1];
      // the book asks for "Late Face"; it turns up only now, and is much wider
      const face = new doc.defaultView.FontFace('Late Face', `url(${url})`, { sizeAdjust: '135%' });
      doc.fonts.add(face);
      await face.load();
      await new Promise((resolve) => setTimeout(resolve, 400));
    });
    const after = await renderer.evaluate(() => {
      const { view } = globalThis.readwanRenderer.current;
      const { doc } = view.renderer.getContents()[0];
      const { node, offset } = globalThis.keptStart;
      const range = doc.createRange();
      range.setStart(node, offset);
      range.setEnd(node, offset + 1);
      const rect = range.getBoundingClientRect();
      const left = rect.left + doc.defaultView.frameElement.getBoundingClientRect().left;
      return { page: view.renderer.page, isVisible: left >= 0 && left < innerWidth };
    });
    checks.expect('a late font does reflow the chapter', after.page !== place.page, JSON.stringify({ place, after }));
    checks.expect('and the words being read stay on screen', after.isVisible, JSON.stringify({ place, after }));
    await page.evaluate(() => globalThis.readwan.closeBook());
  },

  async fixed(checks, page, renderer) {
    await openBook(page, 'fixed');
    const sizes = [];
    for (let i = 0; i < 4; i += 1) {
      await renderer.evaluate((n) => globalThis.readwanRenderer.current.view.goTo(n), i);
      sizes.push(await renderer.evaluate(() => {
        const frame = globalThis.readwanRenderer.current.view.renderer.getContents().map((c) => c.doc.defaultView.frameElement).find((f) => f.offsetWidth);
        const { width, height } = frame.getBoundingClientRect();
        return { page: `${frame.style.width} ${frame.style.height}`, fits: width > 100 && width <= innerWidth + 1 && height <= innerHeight + 1 };
      }));
    }
    checks.equal('fixed pages use the size the book gives', sizes, Array(4).fill({ page: '1200px 1600px', fits: true }));
    await page.evaluate(() => globalThis.readwan.closeBook());
  },
};

/** Real touch input in Chromium; WebKit's driver can only tap, so events are built there. */
async function swipe(page, from, to) {
  const { width, height } = page.viewportSize();
  const y = height * 0.6;
  const xs = Array.from({ length: 7 }, (_, i) => width * (from + ((to - from) * i) / 6));
  if (page.context().browser()?.browserType().name() === 'chromium' || page.browserName === 'chromium') {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: xs[0], y }] });
    for (const x of xs.slice(1)) {
      await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y }] });
      await page.waitForTimeout(16);
    }
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    await cdp.detach();
    return;
  }
  await rendererFrame(page, 'epub').evaluate(async ([xs, y]) => {
    const { doc } = globalThis.readwanRenderer.current.view.renderer.getContents()[0];
    const frame = doc.defaultView.frameElement;
    const target = doc.querySelector('p');
    const send = (type, x) => {
      const point = { screenX: x, screenY: y, clientX: x - frame.getBoundingClientRect().left, clientY: y };
      const event = new doc.defaultView.Event(type, { bubbles: true, cancelable: true });
      Object.defineProperties(event, {
        changedTouches: { value: [point] },
        touches: { value: type === 'touchend' ? [] : [point] },
      });
      target.dispatchEvent(event);
    };
    send('touchstart', xs[0]);
    for (const x of xs.slice(1)) {
      send('touchmove', x);
      await new Promise((resolve) => setTimeout(resolve, 16));
    }
    send('touchend', xs.at(-1));
  }, [xs, y]);
}

export const READING_PARTS = Object.keys(parts);
const BOOKS = {
  highlights: ['notes', 'revised'], vertical: ['vertical'], notes: ['notes'], selecting: ['notes'],
  damaged: ['damaged'], fonts: ['fonts'], fixed: ['fixed'],
};

/** Each part gets a browser of its own, so one that gets stuck cannot disturb the next. */
export async function runReading(name, { library }, only = READING_PARTS) {
  const checks = new Checks('reading', name);
  const totals = {};
  const queue = [...only];
  const work = async () => {
    for (let part = queue.shift(); part; part = queue.shift()) {
      const servers = await startServers({ library });
      const browser = await openBrowser(name, { hasTouch: true });
      try {
        await checks.within(60, part, async () => {
          const page = await openApp(browser, servers);
          page.browserName = name;
          for (const id of BOOKS[part]) await downloadBook(page, id);
          await parts[part](checks, page, rendererFrame(page, 'epub'), totals);
          checks.equal(`${part}: no unhandled errors`, page.problems.filter((p) => !/ResizeObserver/.test(p)), []);
        });
      } finally {
        await browser.close();
        await servers.close();
      }
    }
  };
  await Promise.all([work(), work(), work()]);
  return { checks: checks.results, totals };
}
