// One walk for each defect that once reached a reader. Every walk has its own server, library
// state and browser profile, so they run side by side.
// Usage: node e2e/repairs.mjs [pattern matched against "browser walk"]
import { PUBLICATION_CSP } from '../../../packages/foliate-fork/sanitize.js';
import { catalogue } from './catalogue.mjs';
import { bin, bookPath, books, build, fill, serve, stop, toLibrary } from './harness.mjs';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createECDH, createHash, randomBytes, randomUUID } from 'node:crypto';
import { createServer, request } from 'node:http';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';
import sharp from 'sharp';

const temp = mkdtempSync(join(tmpdir(), 'rw-repairs-'));
const [MANGA, WEBTOON, COMIC, EPUB, PDF] = books;
const TALL = 'One Tall Page';
const desktop = { viewport: { width: 1280, height: 820 } },
  phone = { viewport: { width: 390, height: 844 }, hasTouch: true },
  tablet = { viewport: { width: 820, height: 1180 }, hasTouch: true };

// --- Moving around -----------------------------------------------------------

async function shelf(p, url) {
  await p.goto(url);
  await toLibrary(p);
}
async function open(p, title) {
  await toLibrary(p);
  await p.locator('.shelf strong').getByText(title, { exact: true }).first().click();
  await p.locator('#stage[data-ready]').waitFor();
}
const press = (p, x, y, touch) => (touch ? p.touchscreen.tap(x, y) : p.mouse.click(x, y));
const middle = (p) => [p.viewportSize().width / 2, p.viewportSize().height / 2];
async function controls(p, touch) {
  // The controls that come with an opening book leave by themselves.
  await p
    .waitForFunction(() => !document.querySelector('.controls'), null, { timeout: 3500 })
    .catch(() => {});
  if (!(await p.locator('.controls').count())) {
    await p.locator('.hud.top').waitFor({ state: 'hidden' });
    await press(p, 28, 22, touch);
  }
  await p.locator('.controls .hud.top').waitFor();
}
async function back(p, touch) {
  await controls(p, touch);
  await p.locator('#back').click();
  await toLibrary(p);
}
/** Leaves the panels for the whole page, with the switch in the bar under it. */
async function wholePage(p, touch = true) {
  await controls(p, touch);
  await p.locator('#guided').click();
  await p.locator('#stage[data-guided=false]').waitFor();
  await press(p, ...middle(p), touch);
  await p.locator('.controls').waitFor({ state: 'detached' });
}
async function contents(p, touch) {
  await controls(p, touch);
  await p.locator('.hud .title').click();
  await p.locator('.panel .toc').waitFor();
}
const stage = (p) => p.locator('#stage').evaluate((el) => ({ ...el.dataset }));
// Offline chapters may themselves be srcdoc frames. Use the controller on this stage.
const book = (p) => p.frameLocator('#stage > iframe').locator('html');
/** Wait until a value stops changing, for scrolling and layout that settle over some frames. */
async function steady(read) {
  let last = await read();
  for (let same = 0; same < 4;) {
    await new Promise((resolve) => setTimeout(resolve, 60));
    const next = await read();
    same = JSON.stringify(next) === JSON.stringify(last) ? same + 1 : 0;
    last = next;
  }
  return last;
}

// --- Notes -------------------------------------------------------------------

const state = (p) => p.evaluate(async () => (await fetch('/api/sync/state')).json());
/** Another device: the same account, talking to the server directly. */
const elsewhere = (p, editionId, op) =>
  p.evaluate(
    async ({ editionId, op, opId }) => {
      const r = await fetch('/api/sync/ops', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ops: [{ opId, type: 'annotation', editionId, op }] }),
      });
      const { results } = await r.json();
      if (results[0].status !== 'applied') throw Error(JSON.stringify(results));
    },
    { editionId, op, opId: randomUUID() },
  );
/** Ask the server for news, as the app does when someone comes back to it. */
async function catchUp(p) {
  const pulled = p.waitForResponse((r) => r.url().includes('/api/sync/state?since_revision=') && r.ok());
  await p.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await pulled;
}
async function until(read, done, what, seconds = 15) {
  for (const end = Date.now() + seconds * 1000; Date.now() < end;) {
    const value = await read();
    if (done(value)) return value;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw Error('Timed out: ' + what);
}
async function highlight(p, body) {
  const paragraph = await p.waitForFunction(() => {
    const view = document.querySelector('#stage > iframe')?.contentWindow.readwanRenderer?.current?.view;
    const chapter = view?.renderer.getContents().find(({ index }) => index === view.lastLocation?.section.current);
    const text = chapter?.doc?.querySelectorAll('p')[1];
    return text?.getClientRects().length && text;
  });
  await paragraph.evaluate((text) => {
    const doc = text.ownerDocument;
    const range = doc.createRange();
    range.selectNodeContents(text);
    doc.getSelection().removeAllRanges();
    doc.getSelection().addRange(range);
  });
  await p.locator('.inks').waitFor();
  if (body) {
    await p.locator('#note').click();
    await p.locator('#pop textarea').fill(body);
    await p.getByText('Save note', { exact: true }).click();
  } else await p.locator('.ink').first().click();
  await p.locator('#pop').waitFor({ state: 'hidden' });
  await paragraph.evaluate((text) => text.ownerDocument.getSelection().removeAllRanges());
  await paragraph.dispose();
  await p.waitForTimeout(250);
  return (
    await until(
      () => state(p),
      (s) => s.annotations.length,
      'the note to sync',
    )
  ).annotations[0];
}
/** Where the first highlight is on screen, and a line of text on the same page without one. */
const spots = async (p) => {
  const read = () =>
    book(p).evaluate(() => {
      const [{ doc, overlayer }] = window.readwanRenderer.current.view.renderer.getContents();
      const frame = doc.defaultView.frameElement.getBoundingClientRect();
      const mark = overlayer.element.querySelector('rect')?.getBoundingClientRect();
      const plain = [...doc.querySelectorAll('p')]
        .flatMap((el) => [...el.getClientRects()])
        .map((r) => ({ x: frame.left + r.left, y: frame.top + r.top, w: r.width, h: r.height }))
        .find((r) => mark && r.y > mark.bottom + 20 && r.x >= 0 && r.x < innerWidth && r.h > 8);
      return (
        mark && {
          mark: [mark.left + Math.min(30, mark.width / 2), mark.top + mark.height / 2],
          plain: plain && [plain.x + plain.w / 2, plain.y + 6],
        }
      );
    });
  await until(read, Boolean, 'the highlight to be drawn');
  return steady(read);
};
async function tapHighlight(p, touch) {
  const { mark } = await spots(p);
  await press(p, ...mark, touch);
  await p.locator('#pop .inks').waitFor();
  // The book hears that the menu is open a moment after it shows. No hand is that quick.
  await p.waitForTimeout(100);
  await book(p).evaluate(() => new Promise((resolve) => setTimeout(resolve)));
}

// --- Private windows ---------------------------------------------------------

const hand = { viewport: { width: 390, height: 844 }, hasTouch: true };
const sample = (name, file) => ({
  name,
  mimeType: 'application/octet-stream',
  buffer: readFileSync('dist/assets/demo/' + file),
});
/** The title, a file to add, and what has to show before the book counts as open. */
const samples = () => [
  [
    'Field Notes',
    sample('Field Notes.pdf', 'walden.pdf'),
    (p) => p.locator('.pdf-sheet canvas:not(.preview)').first().waitFor(),
  ],
  [
    'Moby-Dick',
    sample('Moby-Dick.epub', 'moby-dick.epub'),
    (p) =>
      until(
        () =>
          book(p).evaluate(
            () => window.readwanRenderer.current.view.renderer.getContents()[0].doc.body.innerText,
          ),
        (text) => text.includes('Cetology'),
        'the chapter to show',
      ),
  ],
  [
    'Harbour Cat',
    sample('Harbour Cat.cbz', 'harbour-cat.cbz'),
    (p) => p.locator('canvas.paged').first().waitFor(),
  ],
];
async function add(p, file, shown) {
  await p.locator('input[type=file]').first().setInputFiles(file);
  await p.locator('#stage[data-ready]').waitFor();
  await shown(p);
}
/** How many books this window keeps as files, or why it cannot keep any. */
const inFiles = (p) =>
  p.evaluate(async () => {
    try {
      const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('readwan');
      let count = 0;
      for await (const [name] of dir.entries()) if (name.length === 64) count++;
      return count;
    } catch (e) {
      return e.name;
    }
  });
async function saveNow(p, words) {
  await contents(p, true);
  await p.getByText('Save offline', { exact: true }).click();
  await p.getByText(words, { exact: true }).waitFor();
}
/** An archive with some of its files changed, or added. */
async function repacked(buffer, changes) {
  const { strFromU8, strToU8, unzipSync, zipSync } = await import('fflate');
  const files = unzipSync(buffer);
  for (const [name, change] of Object.entries(changes))
    files[name] = strToU8(change(files[name] ? strFromU8(files[name]) : ''));
  return Buffer.from(zipSync(files, { level: 0 }));
}
/** What the shelf of this window holds on to: files, wherever they are, covers and offline copies. */
const holding = (p) =>
  p.evaluate(async () => {
    const answer = (request) =>
      new Promise((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = reject;
      });
    const db = await answer(indexedDB.open('readwan-shelf'));
    const keys = await answer(db.transaction('files').objectStore('files').getAllKeys());
    db.close();
    const files = keys.filter((key) => key.length === 64);
    try {
      const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('readwan');
      for await (const [name] of dir.entries()) files.push(name);
    } catch {}
    const count = (start) => keys.filter((key) => key.startsWith(start)).length;
    return { files: files.length, covers: count('cover:local-'), saved: count('saved:') };
  });
const holds = (p, wanted, what) =>
  until(
    () => holding(p),
    (now) => JSON.stringify(now) === JSON.stringify(wanted),
    what + ' ' + JSON.stringify(wanted),
  );
const onShelf = (p) => p.locator('.shelf strong').allTextContents();
/** A cover from the shelf, small enough to compare, and how wide it is. */
async function coverOf(p, title) {
  const image = p.locator('.shelf li', { hasText: title }).locator('.cover img');
  await image.waitFor();
  const [width, bytes] = await image.evaluate(async (img) => {
    await img.decode();
    return [img.naturalWidth, [...new Uint8Array(await (await fetch(img.src)).arrayBuffer())]];
  });
  return { width, look: await sharp(Buffer.from(bytes)).resize(48, 48, { fit: 'fill' }).raw().toBuffer() };
}
const small = (picture) => sharp(picture).removeAlpha().resize(48, 48, { fit: 'fill' }).raw().toBuffer();

const UNSAVED = 'This browser could not keep the file. It stays open until you close or reload this page.';
const TEMPORARY = 'Saved for now. Private browsing forgets saved books when you close it.';
/** The app on a host that has no Readwan server. */
async function statically(fn) {
  const { preview } = await import('vite');
  const host = await preview({ preview: { host: '127.0.0.1', port: 0, open: false } });
  try {
    await fn('http://127.0.0.1:' + host.httpServer.address().port + '/?local=1');
  } finally {
    await host.close();
  }
}

// --- What is really on the screen --------------------------------------------

/** The middle of the screen, small enough to compare. Controls and chips stay outside it. */
async function picture(p, [top, tall] = [0.2, 0.55]) {
  const { width, height } = p.viewportSize();
  const clip = { x: width * 0.1, y: height * top, width: width * 0.8, height: height * tall };
  const shot = await p.screenshot({ clip });
  return sharp(shot).removeAlpha().resize(48, 48, { fit: 'fill' }).raw().toBuffer();
}
/** The mean difference per channel, from 0 to 255. */
const apartBy = (a, b) => a.reduce((sum, v, i) => sum + Math.abs(v - b[i]), 0) / a.length;
async function shows(p, wanted, what, { part, limit = 4 } = {}) {
  let last;
  await until(
    async () => apartBy((last = await picture(p, part)), wanted),
    (far) => far < limit,
    what,
    // A first picture takes seconds on a busy machine. A stale one never goes away.
    45,
  ).catch(async (e) => {
    const [far, white, black] = [wanted, WHITE, BLACK].map((b) => Math.round(apartBy(last, b)));
    const shot = join(process.env.READWAN_E2E_LOG_DIR ?? tmpdir(), what.replaceAll(/\W+/g, '-') + '.png');
    await p.screenshot({ path: shot }).catch(() => {});
    throw Error(`${e.message}: ${far} away, ${white} from white, ${black} from black, ${shot}`);
  });
}
const sizes = [
  { viewport: { width: 390, height: 844 }, hasTouch: true },
  { viewport: { width: 768, height: 1024 }, hasTouch: true },
  { viewport: { width: 1280, height: 820 } },
];
const turned = ({ width, height }) => ({ width: height, height: width });
const WHITE = Buffer.alloc(48 * 48 * 3, 255),
  BLACK = Buffer.alloc(48 * 48 * 3);
/** Forward and back, as a tap at the side of the screen. */
const sides = (title, { width, height }) => {
  const [left, right] = [
    [40, height / 2],
    [width - 40, height / 2],
  ];
  return title === MANGA ? { next: left, prev: right } : { next: right, prev: left };
};
const onPage = (p, index) => p.locator(`#stage[data-ready][data-page="${index}"]`).waitFor();
/** What someone can choose once for every comic. The pictures compared here are of whole pages. */
const wholePages = (p) =>
  p.addInitScript(() => {
    if (location.protocol === 'http:' && window === top) localStorage.setItem('readwan-view-comic', 'page');
  });
/** Like `Promise.all`, but nothing is still running when it fails, so everything can be closed. */
async function together(jobs) {
  const failed = (await Promise.allSettled(jobs)).find((job) => job.status === 'rejected');
  if (failed) throw failed.reason;
}
/**
 * Every size of screen, in an ordinary and a private window, with a server and with the samples.
 * `look` runs first in a window without WebGL, where each frame is plain 2D drawing. What that
 * shows is what the others have to show.
 */
async function everyScreen({ start, context, browser }, look) {
  // Headless Chromium has no WebGL to go wrong. It would compare 2D drawing with itself.
  if (browser !== webkit) return;
  const name = randomUUID();
  await together(
    sizes.map(async (device) => {
      const { width } = device.viewport;
      const wanted = {};
      const visit = async (kind, temporary = false) => {
        // Each has a server of its own, so nobody moves another's place in a book.
        const data = join(temp, name + width + kind);
        cpSync(join(temp, 'data'), data, { recursive: true });
        const url = await start({ data });
        const p = await context(device, { temporary });
        await wholePages(p);
        const plain = kind === 'plain';
        if (plain)
          await p.addInitScript(() => {
            const { getContext } = HTMLCanvasElement.prototype;
            HTMLCanvasElement.prototype.getContext = function (type, ...rest) {
              return type === '2d' ? getContext.call(this, type, ...rest) : null;
            };
          });
        for (const from of ['/', '/?demo=1'])
          for (const title of [MANGA, COMIC]) {
            await p.setViewportSize(device.viewport);
            await shelf(p, url + from);
            await open(p, title);
            const gl = await p.locator('canvas.paged').evaluate((el) => !!el.getContext('webgl2'));
            assert.equal(gl, !plain, 'the drawing this is about');
            const what = [width, kind, from, title].join(' ');
            await look(p, device, title, what, (wanted[from + title] ??= {}), plain);
          }
        await p.context().close();
      };
      await visit('plain');
      await together([visit('ordinary'), visit('private', true)]);
    }),
  );
}
/** Remember a picture from the plain window, or wait for it in another. */
async function match(p, wanted, key, plain, what, different = WHITE) {
  if (!plain) return shows(p, wanted[key], `${what} to show ${key}`);
  await until(
    () => picture(p),
    (now) => apartBy(now, different) > 12 && apartBy(now, WHITE) > 12,
    `${what} to draw ${key}`,
    45,
  );
  wanted[key] = await steady(() => picture(p));
}

// --- Reading without a connection ---------------------------------------------

/** How to go on in each kind of book, and what to wait for when it has been done. */
const readings = {
  [MANGA]: tapped,
  [COMIC]: tapped,
  [WEBTOON]: async (p, on) => {
    await scrolled('.strip', 700)(p, on);
    // The strip takes no taps for up to a second after it moves, so a fling can be stopped.
    await p.waitForTimeout(1100);
  },
  [EPUB]: async (p, on) => {
    await book(p).evaluate((_, on) => {
      const { view } = window.readwanRenderer.current;
      return on ? view.next() : view.goToFraction(0);
    }, on);
    await until(
      () => stage(p),
      (s) => (on ? +s.fraction > 0 : +s.fraction === 0),
      'the chapter to turn',
    );
  },
  [PDF]: scrolled('#pdf', 500),
};
async function tapped(p, on, title) {
  const { next, prev } = sides(title, p.viewportSize());
  await press(p, ...(on ? next : prev), true);
  await onPage(p, on ? 1 : 0);
}
function scrolled(selector, top) {
  return (p, on) => p.locator(selector).evaluate((el, y) => (el.scrollTop = y), on ? top : 0);
}
/** A page of a PDF is mostly paper. Its words are at the top. */
const partOf = (title) => (title === PDF ? [0.08, 0.2] : undefined);
/** How much there is to see. An empty page is this far from the real one, or further. */
const ink = (a) => Math.min(apartBy(a, WHITE), apartBy(a, BLACK));
/** The words of the chapter or of the first page, for the two formats that have words. */
const wording = {
  [EPUB]: (p) =>
    book(p).evaluate(() => window.readwanRenderer.current.view.renderer.getContents()[0].doc.body.innerText),
  [PDF]: (p) => p.locator('#pdf').innerText(),
};
/**
 * Save a book, go back to the shelf, lose the connection and read it again. What it shows then has
 * to be what it showed before, to the eye and not only in the controls.
 */
async function savedThenOffline({ start, context, halt }, title, temporary) {
  const url = await start();
  let p = await context(phone, { temporary });
  await wholePages(p);
  // Reading what is saved may not ask the network for anything.
  const refused = [];
  let connected = true;
  const watch = () =>
    p.on('requestfailed', (r) => {
      if (!connected && r.url().startsWith('http')) refused.push(new URL(r.url()).pathname);
    });
  watch();
  const connect = async (on) => {
    // WebKit reports a request that is cut off as an error of the page.
    if (!on) await steady(async () => (await state(p)).revision);
    connected = on;
    await p.context().setOffline(!on);
  };
  /** Another tab, because the first may still be syncing when it is left. */
  const visit = async () => {
    const before = p;
    p = await context.another(before);
    await wholePages(p);
    watch();
    await shelf(p, url);
    await before.close();
  };
  const turn = (on) => readings[title](p, on, title);
  const showing = (wanted, what) =>
    shows(p, wanted, `${title} ${what}`, { part: partOf(title), limit: Math.min(4, ink(wanted) / 4) });
  const drawn = async (from) => {
    await until(
      () => picture(p, partOf(title)),
      (now) => ink(now) > 1 && (!from || apartBy(now, from) > ink(from) / 2),
      `${title} to be drawn`,
      45,
    );
    return steady(() => picture(p, partOf(title)));
  };

  await shelf(p, url);
  await open(p, title);
  const first = await drawn();
  await turn(true);
  const next = await drawn(first);
  await turn(false);
  await showing(first, 'turned back online');
  await contents(p, true);
  await p.getByText('Save offline', { exact: true }).click();
  await p.getByText('Saved offline', { exact: true }).waitFor();
  await p.locator('.panel header button').click();
  await p.waitForFunction(() => !history.state?.sheetDepth);
  await p.evaluate(() => history.back());
  await toLibrary(p);

  const read = async (when) => {
    await open(p, title);
    await showing(first, when);
    if (wording[title])
      await until(
        () => wording[title](p),
        (text) => text.includes(title === PDF ? 'A still pond at dawn.' : 'Cetology'),
        `the words of ${title} ${when}`,
      );
    await turn(true);
    await showing(next, 'turned ' + when);
    await turn(false);
    await showing(first, 'turned back ' + when);
    await back(p, true);
    assert.deepEqual(refused, [], when);
  };
  await connect(false);
  await read('in the same visit');

  // A new visit that loses the connection before any book was opened.
  await connect(true);
  await visit();
  await p.waitForLoadState('networkidle');
  await connect(false);
  await read('in a new visit');
  if (temporary) return;

  // Nothing left but this device: no connection, no server, and the app started again.
  await connect(true);
  await p.evaluate(() => navigator.serviceWorker.ready.then(() => true));
  await halt();
  await visit();
  await p.locator('.stamp').waitFor();
  await read('without a server');
}

// Fitted pages snap to an exact boundary. A position within the page needs zoom.
async function zoomForScroll(p, touch) {
  await controls(p, touch);
  await p.locator('.aa').click();
  await p.getByLabel('Larger', { exact: true }).click();
  await p.locator('#pdf:not(.fitted)').waitFor();
  await p.locator('.panel header button').click();
  // The reading position offer is visible once the toolbar is dismissed.
  if (await p.locator('body.controls').count()) await p.locator('.reveal').evaluate(el => el.click());
  await p.locator('body.controls').waitFor({ state: 'detached' });
}

/** Two devices read one book while one of them is away. */
async function apart(
  title,
  { start, context },
  { marks: [middle, early, late] = [0.5, 0.2, 0.95], words } = {},
) {
  const answers = {};
  const direct = await start(),
    url = await start.through(direct, answers);
  const a = await context(desktop),
    b = await context(phone);
  const at = async (p) => +(await stage(p)).fraction;
  const goTo = async (p, fraction) => {
    if (title === EPUB)
      await book(p).evaluate((_, f) => window.readwanRenderer.current.view.goToFraction(f), fraction);
    else
      await p
        .locator('#pdf')
        .evaluate(
          (el, f) => (el.scrollTop = f * (el.firstElementChild.offsetHeight - el.clientHeight)),
          fraction,
        );
    await until(
      () => at(p),
      (f) => Math.abs(f - fraction) < 0.2,
      'the place to change',
    );
    return steady(() => at(p));
  };
  const place = async () => (await state(a)).progress.find((row) => row.editionId === editionId);
  // Not a tap in the middle, where the last page has a picture.
  const leave = async (p) => {
    await p.locator('.reveal').evaluate((el) => el.click());
    await back(p);
  };
  const chip = (p) => p.locator('#ahead:visible');
  words ??= title === EPUB ? /^Further ahead · (?:p\. \d+|\d+%)Jump$/ : /^Further ahead · Page [34]Jump$/;

  await shelf(a, direct);
  const { editionId } = await a.evaluate(async (title) => {
    const { items } = await (await fetch('/api/library')).json();
    return items.find((item) => item.title === title);
  }, title);
  // Both know the book from here on.
  await open(a, title);
  const initial = await until(place, Boolean, 'the first place to sync');
  if (title === TALL) assert.equal(initial.furthestLocator.fraction, 0, 'fitting a page does not finish it');
  await shelf(b, url);
  await open(b, title);
  if (title === TALL) {
    await zoomForScroll(a, false);
    await zoomForScroll(b, true);
  }

  // A reads on and turns back, while B is on a train.
  answers.down = 502;
  const x = await goTo(a, middle);
  await until(place, (row) => row?.resumeLocator.fraction === x, 'the reading on A to sync');
  const chosen = await goTo(a, early);
  await until(place, (row) => row.resumeLocator.fraction === chosen, 'the place A chose to sync');
  assert.equal(await chip(a).count(), 0, 'nobody is told about a page they just left');
  const y = await goTo(b, late);
  assert(y > x + 0.05, `${y} is not further than ${x}`);
  await b.waitForTimeout(400);

  // B is back. The place A chose stands, and what B read is offered on both.
  delete answers.down;
  await catchUp(b);
  const met = await until(place, (row) => row.furthestLocator.fraction === y, 'the reading on B to sync');
  assert.equal(met.resumeLocator.fraction, chosen);
  await leave(b);
  await open(b, title);
  assert(Math.abs((await steady(() => at(b))) - chosen) < 0.15);
  await chip(b).waitFor();
  assert.match(await chip(b).textContent(), words);
  const box = await chip(b).boundingBox();
  assert(box.x >= 0 && box.x + box.width <= 390, JSON.stringify(box));
  for (const button of await chip(b).locator('button').all()) {
    const { width, height } = await button.boundingBox();
    assert(width >= 44 && height >= 44, `${width} by ${height}`);
  }

  // A still has the book open and hears of it there, and again after opening it anew.
  await catchUp(a);
  await chip(a).waitFor();
  assert.match(await chip(a).textContent(), words);
  await leave(a);
  await open(a, title);
  await chip(a).waitFor();
  await a.getByLabel('Dismiss').click();
  await chip(a).waitFor({ state: 'detached' });
  await leave(a);
  await open(a, title);
  await steady(() => at(a));
  assert.equal(await chip(a).count(), 0, 'turned down once is enough');

  await chip(b).getByText('Jump').tap();
  await until(
    () => at(b),
    (f) => Math.abs(f - y) < 0.02,
    'the jump',
  );
  assert.equal(await chip(b).count(), 0);
  await b.locator('.chip', { hasText: /^Back to / }).waitFor();
  const kept = await until(
    place,
    (row) => Math.abs(row.resumeLocator.fraction - y) < 0.02,
    'the jump to sync',
  );
  assert.equal(kept.resumeExplicit, true);
  await catchUp(a);
  await leave(a);
  await open(a, title);
  // A page is a different fraction of a PDF on another shape of screen.
  await until(
    () => stage(a),
    (s) =>
      title === PDF
        ? kept.resumeLocator.canonical === 'p:' + s.page
        : Math.abs(s.fraction - y) < (title === TALL ? 0.02 : 0.2),
    'A to open where B jumped to',
  );
  await steady(() => at(a));
  assert.equal(await chip(a).count(), 0);
}

// --- Walks -------------------------------------------------------------------

const walks = {
  async 'system Back leaves every reader and the next book opens'({ start, context }) {
    const password = randomUUID();
    // Leave a real preload unanswered until after Back. The current page can still paint.
    const held = new Set();
    const answers = {
      hold(path) {
        if (!path.endsWith('/pages/1')) return false;
        held.add(path);
        return true;
      },
    };
    const p = await context(phone);
    await p.goto(await start({ password, answers }));
    await p.locator('#password').fill(password);
    await p.locator('form button').click();
    await toLibrary(p);
    const card = (title) => p.locator('main [data-book]').filter({ hasText: title }).first();
    const enter = async (title) => {
      const id = await card(title).getAttribute('data-book');
      await card(title).tap();
      await p.locator('body.reader #stage[data-ready]').waitFor();
      assert.equal(new URL(p.url()).hash, '#read/' + id);
      return id;
    };
    for (const tab of ['library', 'reading']) {
      if (tab === 'reading') await p.locator('nav .tab[href="#reading"]').tap();
      const leave = async () => {
        await p.goBack();
        await p.locator('body.shell main [data-book]:visible').first().waitFor({ timeout: 2500 });
        assert.equal(new URL(p.url()).hash, '#' + tab);
        assert.equal(await p.locator('body.reader, #stage').count(), 0);
        assert.ok((await p.locator('main [data-book]:visible').count()) > 0);
      };
      for (const title of [COMIC, MANGA, WEBTOON, EPUB, PDF]) {
        held.clear();
        const id = await enter(title);
        if ([COMIC, MANGA, WEBTOON].includes(title))
          await until(() => held.has('/api/editions/' + id + '/pages/1'), Boolean, 'page preload');
        await leave();
        await enter(title === COMIC ? MANGA : COMIC);
        await leave();
      }
    }
  },
  async 'startup heading and status fit before scripts run'({ start, context }) {
    const p = await context({ ...tablet, javaScriptEnabled: false });
    await p.goto(await start());
    for (const viewport of [tablet.viewport, { width: 1440, height: 900 }]) {
      await p.setViewportSize(viewport);
      for (const selector of ['h1.display', '[role=status]']) {
        const item = p.locator(selector);
        await item.waitFor();
        const fits = await item.evaluate((el) => {
          const text = document.createRange();
          text.selectNodeContents(el);
          return el.clientWidth >= 240 && el.scrollWidth <= el.clientWidth && text.getClientRects().length === 1;
        });
        assert.ok(fits, selector + ' at ' + viewport.width);
      }
    }
  },
  async 'live system theme and pinned paper on sample and signed-in shelves'({ start, context }) {
    const password = randomUUID();
    for (const demo of [true, false]) {
      const p = await context({ ...phone, colorScheme: 'light' });
      await p.goto(demo ? (await start()) + '/?demo=1' : await start({ password }));
      if (!demo) {
        await p.locator('#password').fill(password);
        await p.locator('form button').click();
      }
      await toLibrary(p);
      const check = async (colorScheme, name) => {
        await p.emulateMedia({ colorScheme });
        await p.waitForFunction((scheme) => matchMedia('(prefers-color-scheme: ' + scheme + ')').matches, colorScheme);
        await p.locator('html[data-theme="' + name + '"]').waitFor({ state: 'attached', timeout: 2500 });
      };
      await check('light', 'paper');
      await check('dark', 'oled-dark');
      await check('light', 'paper');
      if (demo) await p.locator('nav .tab[href="#account"]').tap();
      else {
        await open(p, EPUB);
        await controls(p, true);
        await p.locator('.aa').tap();
      }
      await check('dark', 'oled-dark');
      await p.locator('.swatches [value=oled-dark][aria-pressed=true]').waitFor({ timeout: 2500 });
      await p.locator('.swatches [value=sepia]').tap();
      await check('light', 'sepia');
      await check('dark', 'sepia');
    }
  },
  async 'desktop word lookup'({ start, context, browser }) {
    const p = await context({ ...desktop, hasTouch: true });
    await p.clock.install();
    await shelf(p, await start());
    await open(p, EPUB);
    const page = async () => (await stage(p)).fraction;
    const initial = await steady(page);
    // Start one page in so either side click would visibly move the book.
    await p.mouse.click(950, 230);
    await until(page, (n) => +n > +initial, 'one forward page');
    const first = await steady(page);
    await book(p).evaluate(() => {
      const { view } = window.readwanRenderer.current;
      window.turns = [];
      window.doubles = 0;
      const released = (event) => {
        window.atRelease = window.turns.length;
        window.release = [event.pointerType, event.isTrusted, event.target === view ? 'outer' : 'chapter'];
      };
      document.addEventListener('pointerup', released);
      for (const direction of ['next', 'prev']) {
        const turn = view[direction].bind(view);
        view[direction] = (...args) => {
          window.turns.push(direction);
          return turn(...args);
        };
      }
      for (const { doc } of view.renderer.getContents()) {
        doc.addEventListener('dblclick', (event) => {
          if (event.isTrusted) window.doubles++;
        });
        doc.addEventListener('pointerup', released);
      }
    });
    const words = () =>
      book(p).evaluate(() => {
        const { view } = window.readwanRenderer.current;
        const { doc } = view.renderer
          .getContents()
          .find(({ index }) => index === view.lastLocation.section.current);
        const frame = doc.defaultView.frameElement.getBoundingClientRect();
        const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
        const found = [];
        while (walker.nextNode() && found.filter(Boolean).length < 3) {
          const node = walker.currentNode;
          for (const match of node.data.matchAll(/\b[a-z]{4,}\b/g)) {
            const range = doc.createRange();
            range.setStart(node, match.index);
            range.setEnd(node, match.index + match[0].length);
            const r = range.getBoundingClientRect();
            const x = frame.x + r.x + r.width / 2,
              y = frame.y + r.y + r.height / 2;
            if (!r.width || x < 70 || x > innerWidth - 70 || y < 160 || y > innerHeight - 160) continue;
            found[Math.floor((x * 3) / innerWidth)] ??= { x, y, word: match[0] };
          }
        }
        return found;
      });
    const targets = await words();
    assert.equal(targets.filter(Boolean).length, 3);
    // Keep the real gap between trusted clicks, but let the reader's timers see only that gap.
    // A stalled driver can otherwise deliver click two after the single-click turn has fired.
    const pauseForClicks = () => p.evaluate(() => Date.now() + 5000).then((time) => p.clock.pauseAt(time));
    for (const delay of [130, 320]) {
      for (const [zone, { x, y, word }] of targets.entries()) {
        const before = await book(p).evaluate(() => window.doubles);
        await pauseForClicks();
        await p.mouse.click(x, y);
        await Promise.all([p.waitForTimeout(delay), p.clock.runFor(delay)]);
        await p.mouse.down({ clickCount: 2 });
        await p.mouse.up({ clickCount: 2 });
        await p.clock.resume();
        assert.equal(await book(p).evaluate(() => window.doubles), before + 1);
        const pop = p.locator('#pop.card');
        await pop.waitFor();
        await p.waitForTimeout(550);
        assert.equal(await steady(page), first);
        assert.equal(await pop.getAttribute('aria-label'), word);
        assert.equal(
          await book(p).evaluate(() =>
            window.readwanRenderer.current.view.renderer
              .getContents()
              .map(({ doc }) => doc.getSelection().toString().trim())
              .join(''),
          ),
          word,
        );
        const box = await pop.boundingBox();
        assert(box.x > 0 && box.y > 0 && box.x <= x && box.x + box.width >= x);
        assert(Math.min(Math.abs(box.y - y), Math.abs(box.y + box.height - y)) < 50);
        if (process.env.READWAN_SCREENS)
          await p.screenshot({
            path: join(
              process.env.READWAN_SCREENS,
              browser.name() + '-lookup-' + zone + '-' + delay + '.png',
            ),
          });
        await book(p).evaluate(() =>
          window.readwanRenderer.current.view.renderer
            .getContents()
            .forEach(({ doc }) => doc.getSelection().removeAllRanges()),
        );
        await pop.waitFor({ state: 'hidden' });
      }
    }
    const turns = () => book(p).evaluate(() => window.turns);
    assert.deepEqual(await turns(), []);
    // A click on a different word can reveal the controls while a side turn is pending.
    const controls = p.locator('.controls .hud.top');
    await pauseForClicks();
    const shown = await controls.isVisible();
    await p.mouse.click(targets[0].x, targets[0].y);
    await p.mouse.click(targets[1].x, targets[1].y);
    await p.clock.resume();
    await controls.waitFor({ state: shown ? 'hidden' : 'visible', timeout: 2000 });
    await p.waitForTimeout(550);
    assert.deepEqual(await turns(), []);
    for (const pointer of ['mouse', 'touch', 'pen']) {
      const before = (await turns()).length;
      const { x, y } = targets[2];
      if (pointer === 'pen') {
        await book(p).evaluate(
          (_, { x, y }) => {
            const { view } = window.readwanRenderer.current;
            const { doc } = view.renderer
              .getContents()
              .find(({ index }) => index === view.lastLocation.section.current);
            const frame = doc.defaultView.frameElement.getBoundingClientRect();
            for (const type of ['pointerdown', 'pointerup']) {
              doc.body.dispatchEvent(
                new PointerEvent(type, {
                  pointerType: 'pen',
                  isPrimary: true,
                  bubbles: true,
                  button: 0,
                  clientX: x - frame.x,
                  clientY: y - frame.y,
                }),
              );
            }
          },
          { x, y },
        );
      } else await press(p, x, y, pointer === 'touch');
      assert.equal(
        await book(p).evaluate(() => window.atRelease),
        pointer === 'mouse' ? before : before + 1,
        pointer,
      );
      await until(page, (n) => +n > +first, 'a single press to turn forward');
      await steady(page);
      assert.deepEqual((await turns()).slice(before), ['next']);
      await p.keyboard.press('ArrowLeft');
      await until(page, (n) => n === first, 'one page back');
      await steady(page);
    }

    // Test both parts of the margin: inside the chapter frame and just outside it.
    for (const x of [1210, 1240]) {
      const before = (await turns()).length;
      const margin = async (count) => {
        await p.mouse.click(x, 410);
        assert.equal(await book(p).evaluate(() => window.atRelease), before + count);
      };
      await margin(1);
      const second = await until(page, (n) => +n > +first, 'first margin click');
      await margin(2);
      await until(page, (n) => +n > +second, 'second margin click');
      await steady(page);
      assert.deepEqual((await turns()).slice(before), ['next', 'next']);
      for (const target of [second, first]) {
        await p.keyboard.press('ArrowLeft');
        assert.equal((await turns()).at(-1), 'prev');
        await until(page, (n) => n === target, 'reverse margin turn');
        assert.equal(await steady(page), target);
      }
    }

    const pen = browser === chromium ? await p.context().newCDPSession(p) : null;
    const tap = async (pointer, x, y, inside) => {
      if (pointer !== 'pen') return press(p, x, y, pointer === 'touch');
      if (pen) {
        for (const type of ['mousePressed', 'mouseReleased'])
          await pen.send('Input.dispatchMouseEvent', {
            type,
            x,
            y,
            button: 'left',
            buttons: type === 'mousePressed' ? 1 : 0,
            clickCount: 1,
            pointerType: 'pen',
          });
        return;
      }
      // WebKit has no pen input driver. Send both events to the document at the tap.
      await book(p).evaluate(
        (_, { x, y, inside }) => {
          const { view } = window.readwanRenderer.current;
          const { doc } = view.renderer
            .getContents()
            .find(({ index }) => index === view.lastLocation.section.current);
          const frame = doc.defaultView.frameElement.getBoundingClientRect();
          const target = inside ? doc.body : view;
          for (const type of ['pointerdown', 'pointerup'])
            target.dispatchEvent(
              new PointerEvent(type, {
                pointerType: 'pen',
                isPrimary: true,
                bubbles: true,
                button: 0,
                clientX: inside ? x - frame.left : x,
                clientY: inside ? y - frame.top : y,
              }),
            );
        },
        { x, y, inside },
      );
    };
    for (const pointer of ['mouse', 'touch', 'pen']) {
      for (const inset of [10, 20, 32, 70]) {
        const inert = inset <= 20;
        for (const direction of ['next', 'prev']) {
          const before = (await turns()).length;
          const label = [pointer, inset, direction].join(' ');
          await book(p).evaluate(() => {
            window.release = null;
          });
          await tap(
            pointer,
            direction === 'next' ? desktop.viewport.width - inset : inset,
            410,
            inset === 70,
          );
          const release = await book(p).evaluate(() => [window.atRelease, window.release]);
          assert.deepEqual(
            release,
            [
              before + Number(!inert),
              [pointer, pointer !== 'pen' || !!pen, inset === 70 ? 'chapter' : 'outer'],
            ],
            label,
          );
          if (!inert) await until(page, (n) => direction === 'prev' ? n === first : +n > +first, label);
          const position = await steady(page);
          if (inert || direction === 'prev') assert.equal(position, first, label);
          else assert(+position > +first, label);
          assert.deepEqual((await turns()).slice(before), inert ? [] : [direction], label);
        }
      }
    }

    // Dismissing a word card with Escape must clear the selection so outer-margin turns work immediately.
    const { x: wx, y: wy } = targets[0];
    await p.mouse.dblclick(wx, wy);
    await p.locator('#pop.card').waitFor();
    await p.keyboard.press('Escape');
    await p.locator('#pop.card').waitFor({ state: 'hidden' });
    assert.equal(await steady(page), first);
    {
      const before = (await turns()).length;
      await p.mouse.click(1248, 410);
      const second = await until(page, (n) => +n > +first, 'first outer-margin click after definition Escape');
      await p.mouse.click(1248, 410);
      await until(page, (n) => +n > +second, 'second outer-margin click after definition Escape');
      await steady(page);
      assert.deepEqual((await turns()).slice(before), ['next', 'next']);
      for (const target of [second, first]) {
        await p.keyboard.press('ArrowLeft');
        await until(page, (n) => n === target, 'reverse outer-margin turn');
        assert.equal(await steady(page), target);
      }
    }

    // Dismissing a fresh selection note with Escape must let the very first center click toggle controls.
    if (await controls.isVisible()) {
      await p.mouse.click(640, 410);
      await controls.waitFor({ state: 'hidden' });
    }
    await p.mouse.dblclick(wx, wy);
    await p.locator('#pop.card').waitFor();
    await p.locator('#note').click();
    await p.locator('#pop textarea').waitFor();
    await p.keyboard.press('Escape');
    await p.locator('#pop').waitFor({ state: 'hidden' });
    await p.waitForTimeout(125);
    await p.mouse.click(640, 410);
    await controls.waitFor({ state: 'visible', timeout: 2000 });
    assert.equal(await steady(page), first);
  },
  async 'new only follows numbered issues'({ start, context, browser }) {
    const { DatabaseSync } = await import('node:sqlite');
    const cases = [[0, 1, 2], [0, 0.5, 1], [1, 2, 3], [7, 8, 9], []];
    // Metron spaces requests five seconds apart after its initial burst.
    // Keep the fixture connection open beyond that interval.
    const mirror = createServer({ keepAliveTimeout: 60_000 }, (req, res) => {
      const url = new URL(req.url, 'http://localhost');
      const [, api, part, raw, tail] = url.pathname.split('/');
      res.setHeader('Content-Type', 'application/json');
      if (part === 'search' || (part === 'series' && !raw)) {
        const ids = api === 'metron' && url.searchParams.get('q').includes('vine') ? [] : [2, 4];
        const results = ids.map((id) => {
          const name = api + ' series ' + id;
          return { id, name, series: name, series_type: { name: 'Ongoing Series' } };
        });
        return res.end(JSON.stringify({ status_code: 1, results }));
      }
      const id = Number(raw?.replace('4050-', '') || url.searchParams.get('filter')?.split(':')[1]);
      const numbers = cases[id - 1];
      const name = api + ' series ' + id,
        count = numbers.length ? undefined : 7;
      res.end(
        JSON.stringify(
          api === 'metron'
            ? tail === 'issue_list'
              ? { results: numbers.map((n, i) => ({ id: i + 1, number: String(n) })) }
              : { id, name, issue_count: count, series_type: { name: 'Ongoing Series' } }
            : {
                status_code: 1,
                results:
                  part === 'volume'
                    ? { id, name, count_of_issues: count }
                    : numbers.map((n) => ({ issue_number: String(n) })),
              },
        ),
      );
    });
    await once(mirror.listen(0, '127.0.0.1'), 'listening');
    let db;
    try {
      const data = join(temp, browser.name() + '-numbered');
      cpSync(join(temp, 'data'), data, { recursive: true });
      const config = join(data, 'settings.json');
      const source = (name) => ({
        url: 'http://127.0.0.1:' + mirror.address().port + '/' + name,
        key_env: 'TEST_CATALOGUE',
      });
      writeFileSync(config, JSON.stringify({ metron: source('metron'), comicvine: source('vine') }));
      const url = await start({
        data,
        args: ['--acquire-config', config],
        env: { TEST_CATALOGUE: randomUUID() },
      });
      const p = await context(phone);
      await shelf(p, url);
      db = new DatabaseSync(join(data, 'acquire.db'));
      await p.locator('nav').getByText('Find', { exact: true }).click();
      await p.locator('.filters button[value=comic]').click();
      const sheet = p.locator('dialog.work');
      for (const source of ['metron', 'vine']) {
        await p.locator('.finder input').fill(source + ' series');
        await p.keyboard.press('Enter');
        for (const id of [2, 4]) {
          await p
            .locator('#found')
            .getByRole('button', { name: source + ' series ' + id, exact: true })
            .click();
          await sheet.locator('[data-part]').first().waitFor();
          assert.equal(await sheet.locator('[data-part]').count(), 3);
          assert.match(await sheet.locator('.facts').innerText(), /\b3\s+issues\b/);
          await p.keyboard.press('Escape');
          await sheet.waitFor({ state: 'detached' });
        }
      }
      const read = (path, body) =>
        p.evaluate(
          async ([path, body]) => {
            const r = await fetch(
              '/api/' + path,
              body && {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
              },
            );
            if (!r.ok) throw Error(path + ' ' + r.status);
            return r.json();
          },
          [path, body],
        );
      for (const provider of ['metron', 'comic_vine']) {
        for (const [i, numbers] of cases.entries()) {
          const path = 'discover/work/' + provider + '/' + (i + 1);
          const { workId, unitCount, latestUnit } = await read(path);
          assert.equal(unitCount, numbers.length || 7);
          assert.equal(latestUnit, numbers.at(-1) ?? null);
          if (!numbers.length) continue;
          await read('acquire/follows', { workId, policy: 'ongoing_only' });
          assert.equal(
            db.prepare('SELECT began_after FROM follows WHERE work_id=?').get(workId).began_after,
            latestUnit,
          );
          numbers.push(latestUnit + 1);
          db.prepare('UPDATE work_external_refs SET expires_at=0 WHERE work_id=?').run(workId);
          assert.equal((await read(path)).latestUnit, latestUnit + 1);
          await read(path);
          const { requests } = await read('acquire/requests');
          assert.deepEqual(
            requests.filter((r) => r.workId === workId).map((r) => r.span.start),
            [latestUnit + 1],
          );
          numbers.pop();
        }
      }
    } finally {
      db?.close();
      mirror.close().closeAllConnections();
    }
  },

  async 'only the requested binding reaches the shelf'({ start, context, browser, halt }) {
    const data = join(temp, browser.name() + '-worker');
    cpSync(join(temp, 'data'), data, { recursive: true });
    const source = await catalogue(data);
    const library = join(data, 'library');
    mkdirSync(library);
    try {
      const title = 'The Salt Road';
      for (const [id, binding] of [
        ['9', 'omnibus'],
        ['11', 'trade paperback'],
        ['12', 'hardcover'],
      ]) {
        source.runs.set(id, {
          id: Number(id),
          name: title,
          language: 'en',
          year_began: 2016,
          publishing_format: binding,
          issue_descriptors: ['1', '2'],
        });
      }
      const paperback = title + ' TPB 01 (2016)';
      const omnibus = title + ' Omnibus Vol. 01 (2016)';
      source.offers = [paperback];
      const p = await context(phone);
      const launch = async () => {
        const url = await start({
          data,
          library,
          args: ['--acquire-enabled', '--acquire-config', source.settings],
        });
        await p.goto(url);
        await p.locator('nav').waitFor();
      };
      const api = (path, body) =>
        p.evaluate(
          async ([path, body]) => {
            const reply = await fetch(
              '/api/' + path,
              body && {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
              },
            );
            if (!reply.ok) throw Error(path + ' ' + reply.status);
            if (reply.status !== 202) return reply.json();
          },
          [path, body],
        );
      await launch();
      const work = (id) => api('discover/work/gcd/' + id);
      const { workId, editions } = await work(9);
      const row = editions[0];
      assert.equal(row.kind, 'omnibus');
      const requests = 'acquire/requests';
      const request = await api(requests, { workId, editionId: row.editionId });
      const status = async () => (await api(requests)).requests.find((item) => item.id === request.id);
      const failed = await until(status, (r) => r.failed, 'paperback refused');
      assert.equal(failed.editionId, null);
      assert.equal(source.searches[0].binding, 'omnibus');
      assert.deepEqual(source.fetched, []);
      assert.equal((await work(9)).editions[0].alreadyOwned, false);
      source.offers.push(omnibus);
      await api(requests + '/' + request.id + '/retry', {});
      const ready = await until(status, (r) => r.editionId, 'omnibus imported', 30);
      for (const restart of [false, true]) {
        if (restart) {
          await halt();
          await launch();
        }
        assert.equal((await status()).editionId, ready.editionId);
        assert.deepEqual(source.fetched, [omnibus]);
        assert.deepEqual(
          (await work(9)).editions.map((e) => e.alreadyOwned),
          [true, false],
        );
        for (const id of [11, 12]) assert.equal((await work(id)).alreadyOwned, false);
      }
    } finally {
      source.close();
    }
  },

  async 'collection bindings and search preferences'({ start, halt, context, browser }) {
    const { DatabaseSync } = await import('node:sqlite');
    const runs = ['trade paperback', 'omnibus', 'ongoing series', 'hardcover'].map(
      (publishing_format, i) => ({
        id: i + 1,
        name: 'Harbour',
        year_began: 2024,
        language: 'en',
        publisher: '/api/publisher/54/',
        publishing_format,
        issue_descriptors: [
          ['1', '2', '3', '4', '5', '6'],
          ['1', '2'],
          ['1', '2', '3'],
          ['1', '2', '7'],
        ][i],
      }),
    );
    let searches = 0;
    const mirror = createServer((req, res) => {
      const path = new URL(req.url, 'http://localhost').pathname;
      res.setHeader('Content-Type', 'application/json');
      if (path.includes('/name/')) {
        searches++;
        res.end(JSON.stringify({ results: runs }));
      } else res.end(JSON.stringify(runs.find((run) => run.id === Number(path.split('/')[3]))));
    });
    await once(mirror.listen(0, '127.0.0.1'), 'listening');
    try {
      const collections = [
        ['Trade Paperback', 'tpb', 6],
        ['Omnibus', 'omnibus', 2],
      ];
      for (const order of [collections, collections.toReversed()]) {
        const data = join(temp, browser.name() + '-' + order[0][1]);
        cpSync(join(temp, 'data'), data, { recursive: true });
        const config = join(data, 'settings.toml');
        writeFileSync(join(data, 'source-key'), 'test-key');
        writeFileSync(
          config,
          `local_catalogue = true\ngcd_url = 'http://127.0.0.1:${mirror.address().port}/api'\n[[source_providers]]\nid = 'shelf'\nurl = 'http://127.0.0.1:${mirror.address().port}'\nkey_file = 'source-key'\n`,
        );
        const launch = () => start({ data, args: ['--acquire-config', config] });
        const p = await context(phone);
        const find = async () => {
          await shelf(p, await launch());
          await p.locator('nav').getByText('Find', { exact: true }).click();
          await p.locator('.filters button[value=comic]').click();
        };
        await find();
        const search = async (suffix) => {
          if ((await p.locator('.finder input').inputValue()) === 'Harbour ' + suffix) return 1;
          const response = p.waitForResponse((r) => r.url().includes('/api/discover?'));
          await p.locator('.finder input').fill('Harbour ' + suffix);
          await response;
          await p.locator('#found[aria-busy=false] li').first().waitFor();
          const count = await p.locator('#found li').count();
          assert.equal(count, 1, `canonical collapse for Harbour ${suffix}`);
          return count;
        };
        searches = 0;
        const first = order === collections ? 'hardcover' : 'TPB';
        await search(first);
        for (const [suffix] of [
          ['hardcover', 'Hardcover'],
          ['omnibus', 'Omnibus'],
          ['TPB', 'Trade Paperback'],
          ['issues', 'issues'],
          ['trade paperback', 'Trade Paperback'],
          ['HC', 'Hardcover'],
          ['volume', 'volumes'],
        ])
          await search(suffix);
        assert.equal(searches, 1);
        const api = (path, body) =>
          p.evaluate(
            async ([path, body]) => {
              const reply = await fetch(
                '/api/' + path,
                body && {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify(body),
                },
              );
              if (!reply.ok) throw Error(path + ' ' + reply.status);
              return reply.json();
            },
            [path, body],
          );
        // Distinct per-binding tracks stay separate behind the canonical card.
        const hard = await api('discover/work/gcd/4');
        assert.deepEqual(
          hard.editions.map((row) => row.span.start),
          [1, 2, 7],
        );
        assert.deepEqual(
          hard.editions.map((e) => e.kind),
          Array(3).fill('hardcover'),
        );
        const ids = new Map();
        for (const [, kind, count] of order) {
          const work = await api('discover/work/gcd/' + { tpb: 1, omnibus: 2 }[kind]);
          assert.equal(work.follow, null);
          assert.equal(work.editions.length, count);
          assert.deepEqual(
            work.editions.map((e) => e.kind),
            Array(count).fill(kind),
          );
          ids.set(kind, work.workId);
        }
        assert.notEqual(ids.get('tpb'), ids.get('omnibus'));
        // One canonical Title Sheet holds Volumes and Issues together, and follows survive cache expiry.
        const sheet = p.locator('dialog.work');
        const close = async () => {
          await p.keyboard.press('Escape');
          await sheet.waitFor({ state: 'detached' });
        };
        const openCanonical = async () => {
          const result = p.waitForResponse((r) =>
            new URL(r.url()).pathname.startsWith('/api/discover/work/'),
          );
          await p.locator('#found li').first().locator('button').first().click();
          const work = await (await result).json();
          await sheet.locator('[data-part]').first().waitFor();
          return work;
        };
        const canonical = await openCanonical();
        await sheet.locator('[data-unit="volume"]').waitFor();
        await sheet.locator('[data-unit="issue"]').waitFor();
        assert.equal(canonical.follow, null);
        await sheet.locator('[data-key=follow]').click();
        await sheet.locator('#follow .switch[aria-checked=true]').waitFor();
        await close();
        await halt();
        const db = new DatabaseSync(join(data, 'acquire.db'));
        try {
          db.exec('UPDATE work_external_refs SET expires_at=0 WHERE work_id IS NOT NULL');
        } finally {
          db.close();
        }
        await find();
        await search('volumes');
        for (const [, kind] of order) {
          const work = await api('discover/work/gcd/' + { tpb: 1, omnibus: 2 }[kind]);
          assert.equal(work.workId, ids.get(kind));
        }
        const reopened = await openCanonical();
        assert.equal(reopened.workId, canonical.workId);
        assert.equal(reopened.follow.workId, reopened.workId);
        const created = p.waitForResponse(
          (r) => r.url().endsWith('/api/acquire/requests') && r.request().method() === 'POST',
        );
        await sheet.locator('[data-ask="Vol. 6"]').click();
        const request = await (await created).json();
        assert.equal(request.workId, ids.get('tpb'));
        assert.equal(request.span.start, 6);
        await close();
        await halt();
        runs.reverse();
      }
    } finally {
      mirror.close().closeAllConnections();
    }
  },

  async 'catalogue numbers and new releases'({ start, context, browser }) {
    const runs = [
      ['Zero Hour', ['0', '1/2', '1', '1 [Variant]'], [0, 0.5, 1]],
      ['Heritage', ['7', '8', '9'], [7, 8, 9]],
      ['Absolute Batman', ['1', '2', '3'], [1, 2, 3]],
      ['Harbour', ['1', '2'], [1, 2]],
    ].map(([name, issue_descriptors, expected], index) => ({
      id: index + 1,
      name,
      issue_descriptors,
      expected,
      language: 'en',
      publishing_format: index < 2 ? 'ongoing series' : 'trade paperback',
    }));
    let refreshed = 0;
    const mirror = createServer((req, res) => {
      const path = new URL(req.url, 'http://localhost').pathname;
      // The worker polls every five seconds, also the default idle socket timeout.
      res.setHeader('Connection', 'close');
      res.setHeader('Content-Type', 'application/json');
      const run = runs[Number(path.split('/')[3]) - 1];
      if (run?.name === 'Harbour' && run.issue_descriptors.includes('3')) refreshed++;
      res.end(JSON.stringify(path.includes('/name/') ? { results: runs } : run));
    });
    await once(mirror.listen(0, '127.0.0.1'), 'listening');
    try {
      const config = join(temp, browser.name() + '-catalogue.toml');
      const data = join(temp, browser.name() + '-catalogue');
      cpSync(join(temp, 'data'), data, { recursive: true });
      writeFileSync(join(temp, browser.name() + '-source-key'), 'test-key');
      writeFileSync(
        config,
        `local_catalogue = true\ngcd_url = 'http://127.0.0.1:${mirror.address().port}/api'\n[[source_providers]]\nid = 'shelf'\nurl = 'http://127.0.0.1:${mirror.address().port}'\nkey_file = '${browser.name()}-source-key'\n`,
      );
      const url = await start({ data, args: ['--acquire-enabled', '--acquire-config', config] });
      const p = await context(phone);
      await shelf(p, url);
      await p.locator('nav').getByText('Find', { exact: true }).click();
      await p.locator('.filters button[value=comic]').click();
      for (const run of runs) {
        await p.locator('.finder input').fill(run.name);
        await p.keyboard.press('Enter');
        await p.locator('#found[aria-busy=false] li').filter({ hasText: run.name }).first().waitFor();
        const row = p.locator('#found li').filter({ hasText: run.name });
        const count = new RegExp(run.expected.length + '\\s+' + (run.id < 3 ? 'issues' : 'volumes'));
        await row.locator('h3 button').click();
        const sheet = p.locator('dialog.work');
        const follow = sheet.locator('[data-key=follow]');
        await follow.waitFor();
        assert.match(await sheet.innerText(), count);
        assert.equal(await sheet.locator('[data-part]').count(), run.expected.length);
        const numbers = async () => {
          const { requests } = await (await fetch(url + '/api/acquire/requests')).json();
          return requests
            .filter((r) => r.title === run.name)
            .map((r) => r.span.start)
            .sort((a, b) => a - b);
        };
        await follow.click();
        await sheet.locator('#follow .switch[aria-checked=true]').waitFor();
        assert.deepEqual(await numbers(), run.expected.slice(0, 1));
        if (run.name === 'Harbour') {
          await sheet.getByLabel('How to follow').selectOption('ongoing_only');
          await sheet.locator('option[value=ongoing_only][selected]').waitFor({ state: 'attached' });
          await p.keyboard.press('Escape');
          await sheet.waitFor({ state: 'detached' });
          run.issue_descriptors.push('3');
          const { DatabaseSync } = await import('node:sqlite');
          const db = new DatabaseSync(join(data, 'acquire.db'));
          try {
            assert.equal(
              db
                .prepare(
                  "UPDATE work_external_refs SET expires_at=0 WHERE provider='gcd' AND external_id='4'",
                )
                .run().changes,
              1,
            );
          } finally {
            db.close();
          }
          await until(numbers, (ns) => ns.length > 1, 'automatic volume request', 30);
          assert.equal(refreshed, 1);
          assert.deepEqual(await numbers(), [1, 3]);
        } else {
          await sheet.getByLabel('How to follow').selectOption('all_released');
          await p.getByRole('button', { name: 'Get every release', exact: true }).click();
          await sheet.locator('option[value=all_released][selected]').waitFor({ state: 'attached' });
          assert.deepEqual(await numbers(), run.expected);
          await p.keyboard.press('Escape');
          await sheet.waitFor({ state: 'detached' });
        }
      }
    } finally {
      mirror.close().closeAllConnections();
    }
  },
  async 'missing book'({ start, context, browser }) {
    const library = join(temp, browser.name() + '-missing-library'),
      data = join(temp, browser.name() + '-missing-data');
    await fill(library, data);
    const password = randomUUID();
    const answers = {};
    const url = await start({ data, library, password, answers });
    const p = await context(desktop);
    const signIn = async () => {
      await p.context().clearCookies();
      await p.goto(url);
      await p.locator('#password').fill(password);
      await p.locator('form button').click();
      await toLibrary(p);
    };
    const keep = async () => {
      await p.evaluate(() => navigator.serviceWorker.ready.then(() => true));
      await p.locator('input[type=file]').first().setInputFiles('dist/assets/demo/low-orbit.cbz');
      await p.locator('#stage[data-ready]').waitFor();
      await back(p);
    };
    const held = () =>
      p.evaluate(async () => {
        const files = [];
        try {
          const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('readwan');
          for await (const [name] of dir.entries()) files.push(name);
        } catch {}
        return {
          files: files.length,
          databases: (await indexedDB.databases()).filter((d) => d.name.startsWith('readwan')).length,
          caches: (await caches.keys()).length,
        };
      });
    await signIn();
    await keep();
    // Read a page of the manga, so the shelf still knows its pages when the file goes away.
    await open(p, MANGA);
    await back(p);
    await open(p, EPUB);
    await highlight(p, 'Still here');
    await back(p);
    const before = await held();
    assert(before.files >= 1 && before.databases >= 2 && before.caches >= 1, JSON.stringify(before));

    for (const i of [0, 2]) rmSync(bookPath(library, i));
    await p.evaluate(() =>
      fetch('/api/owner/import-now', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      }),
    );
    const gone = p.getByText('This book is no longer available.');
    // The comic was never opened, so its page list is refused.
    const refused = p.waitForResponse((r) => r.url().includes('/api/editions/') && r.status() === 404);
    await p.locator('.shelf strong').getByText(COMIC, { exact: true }).last().click();
    await refused;
    await gone.waitFor();
    await toLibrary(p);
    await gone.waitFor({ state: 'hidden' });
    // The manga is refused page by page, by the worker that decodes them.
    await p.locator('.shelf strong').getByText(MANGA, { exact: true }).click();
    await gone.waitFor();
    await p.evaluate(() => history.back());
    await toLibrary(p);

    const after = await held();
    assert.deepEqual(after, before);
    assert.equal(await p.evaluate(() => localStorage.getItem('readwan-locked')), null);
    await p.locator('.shelf strong').getByText('Low orbit', { exact: true }).click();
    await p.locator('#stage[data-ready] .paged').waitFor();
    await back(p);
    await open(p, EPUB);
    await tapHighlight(p);
    await p.locator('#note').click();
    assert.equal(await p.locator('#pop textarea').inputValue(), 'Still here');
    await p.keyboard.press('Escape');
    await p.locator('#pop').waitFor({ state: 'hidden' });
    await p.waitForTimeout(250);
    await back(p);

    // The same missing book, asked for by someone who has lost access.
    const missing = () => p.locator('.shelf strong').getByText(COMIC, { exact: true }).last().click();
    const empty = async (what) => {
      await p.locator('.plate').waitFor();
      await until(
        async () => ({
          ...(await held()),
          locked: await p.evaluate(() => localStorage.getItem('readwan-locked')),
        }),
        (s) => !s.files && !s.databases && !s.caches && !s.locked,
        what + ' to clear this device',
      );
    };
    // The shelf still lists the comic, and the server no longer has it. Asking for its cover would
    // already tell who lost access, sometimes before the press does.
    answers['/api/library'] = (status, body) => {
      const json = JSON.parse(body);
      const gone = { editionId: 'f'.repeat(32), title: COMIC, format: 'comic', hasCover: false };
      json.items.push({ ...json.items[0], ...gone });
      return [status, JSON.stringify(json)];
    };
    for (const [what, account] of [
      ['a stealth 404', () => [404, '']],
      ['a 403', () => [403, '']],
      [
        'a new epoch',
        (status, body) => {
          const account = JSON.parse(body);
          return [status, JSON.stringify({ ...account, auth_epoch: account.auth_epoch + 1 })];
        },
      ],
      ['a 401', null],
    ]) {
      if (what === 'a stealth 404') await shelf(p, url);
      else {
        await signIn();
        await keep();
      }
      if (account) answers['/api/account'] = account;
      else
        await p.evaluate(() =>
          fetch('/api/account/logout', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: '{}',
          }),
        );
      await missing();
      await empty(what);
      delete answers['/api/account'];
    }
  },

  async 'private window'({ context, browser }) {
    await statically(async (url) => {
      const p = await context(hand, { temporary: true });
      await p.goto(url);
      for (const [, file, shown] of samples()) {
        await add(p, file, shown);
        await back(p, true);
      }
      // They are still there after a reload in the same window.
      await p.reload();
      await toLibrary(p);
      for (const [title, , shown] of samples()) {
        await open(p, title);
        await shown(p);
        await back(p, true);
      }
      if (browser === webkit) assert.equal(await inFiles(p), 'UnknownError', 'this window has no files');
    });
  },

  async 'titles keep their own words'({ start, context }) {
    const shown = (p) => p.locator('.shelf strong').allTextContents();
    // Added on this device, where the file's name is the title.
    await statically(async (url) => {
      const p = await context(phone);
      await p.goto(url);
      const [, moby, ready] = samples()[1];
      const buffer = await repacked(moby.buffer, {
        'book.opf': (text) => text.replace(/<dc:title>.*?<\/dc:title>/, ''),
      });
      await add(p, { ...moby, buffer, name: 'Manifest Destiny.epub' }, ready);
      assert.equal(await p.locator('.hud .title strong').textContent(), 'Manifest Destiny');
      await back(p, true);
      assert((await shown(p)).includes('Manifest Destiny'), String(await shown(p)));
      await p.reload();
      await toLibrary(p);
      await open(p, 'Manifest Destiny');
    });
    // From a server, where the title comes with the book.
    const answers = {};
    const url = await start.through(await start(), answers);
    const titles = ['Manifest Destiny', 'OPDS for Librarians', 'Dune \u2014 Part <One>'];
    answers['/api/library'] = (status, body) => {
      const json = JSON.parse(body);
      titles.forEach((title, i) => (json.items[i].title = title));
      return [status, JSON.stringify(json)];
    };
    const p = await context(desktop);
    await shelf(p, url);
    const seen = await shown(p);
    for (const title of titles) assert(seen.includes(title), `${title} is not in ${seen}`);
    assert(!seen.includes('Untitled'));
  },

  async 'files say what they are'({ context }) {
    const LONG = 'Braiding Sweetgrass: Indigenous Wisdom, Scientific Knowledge and the Teachings of Plants';
    const NAME =
      'Robin Wall Kimmerer - Braiding Sweetgrass_ Indigenous Wisdom, Scientific Knowledge and the Teachings of Plants (2013, Milkweed Editions) - libgen.li';
    const pdf = async (name, about = () => {}) => {
      const file = await PDFDocument.create();
      // Green above, white below, so the picture shows it is the right page the right way up.
      const page = file.addPage([400, 600]);
      page.drawRectangle({ x: 0, y: 300, width: 400, height: 300, color: rgb(0, 0.5, 0) });
      file.addPage([400, 600]);
      about(file);
      return { name: name + '.pdf', mimeType: 'application/pdf', buffer: Buffer.from(await file.save()) };
    };
    const green = await small(
      await sharp({ create: { width: 48, height: 48, channels: 3, background: 'white' } })
        .composite([
          {
            input: { create: { width: 48, height: 24, channels: 3, background: '#008000' } },
            top: 0,
            left: 0,
          },
        ])
        .png()
        .toBuffer(),
    );
    const [, [, moby], [, cat]] = samples();
    // Drawn, not photographed, around a picture, and with only its proportions stated.
    const dot = await sharp({ create: { width: 8, height: 8, channels: 3, background: '#008000' } })
      .png()
      .toBuffer();
    const drawn = await repacked(moby.buffer, {
      'book.opf': (text) =>
        text
          .replace('<dc:title>Moby-Dick', '<dc:title>Woodcut')
          .replace('Herman Melville', 'Lynd Ward')
          .replace('href="art.jpg"', 'href="cover.svg"')
          .replace('image/jpeg', 'image/svg+xml'),
      'cover.svg': () =>
        `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 1400 2100"><rect width="1400" height="2100" fill="#fff"/><image width="1400" height="1050" preserveAspectRatio="none" xlink:href="data:image/png;base64,${dot.toString('base64')}"/></svg>`,
    });
    const files = [
      await pdf(NAME, (file) => {
        file.setTitle(LONG);
        file.setAuthor('Robin Wall Kimmerer');
      }),
      await pdf('scan_0042', (file) => {
        file.setTitle('On Growth and Form');
        file.setAuthor('D’Arcy Wentworth Thompson');
      }),
      await pdf('Jane Austen - Emma', (file) => {
        file.setTitle('Microsoft Word - emma final.doc');
        file.setAuthor('user');
      }),
      { ...moby, name: 'pg2701-images.epub' },
      { ...moby, name: 'pg1.epub', buffer: drawn },
      {
        ...cat,
        name: 'hc_v01.cbz',
        buffer: await repacked(cat.buffer, {
          'ComicInfo.xml': () =>
            '<ComicInfo><Title>Fog</Title><Series>Harbour Cat</Series><Number>3</Number><Writer>Mori Aoki</Writer></ComicInfo>',
        }),
      },
      { name: 'broken_file.pdf', mimeType: 'application/pdf', buffer: Buffer.from('not a document at all') },
    ];
    const wanted = [
      'Woodcut',
      'Jane Austen - Emma',
      'Harbour Cat #3',
      'Moby-Dick',
      'On Growth and Form',
      LONG,
    ];
    await statically(async (url) => {
      const p = await context(phone);
      await p.goto(url);
      await p.locator('input[type=file]').first().setInputFiles(files);
      await p.locator('#stage[data-ready]').waitFor();
      await back(p, true);
      const settled = async () =>
        until(
          async () => [(await onShelf(p)).sort(), await p.locator('.shelf .cover img').count()],
          ([titles, covers]) => JSON.stringify(titles) === JSON.stringify([...wanted].sort()) && covers === 6,
          'titles and covers from the files',
        );
      const covers = async () => {
        for (const title of ['On Growth and Form', 'Jane Austen - Emma', 'Braiding Sweetgrass', 'Woodcut']) {
          const { width, look } = await coverOf(p, title);
          assert.equal(width, 420, title);
          assert(apartBy(look, green) < 6, title + ' shows its first page');
        }
        for (const [title, picture] of [
          ['Moby-Dick', '../design-system/art/covers/moby-dick.jpg'],
          ['Harbour Cat', '../design-system/art/pages/manga-1.webp'],
        ]) {
          const away = apartBy((await coverOf(p, title)).look, await small(readFileSync(picture)));
          assert(away < 6, `${title} is ${away} from its picture`);
        }
      };
      await settled();
      await covers();
      // Kept, not worked out again: nothing is read from the files the second time.
      await p.reload();
      await toLibrary(p);
      await settled();
      await covers();
      // The name of whoever wrote it is under the title, and can be searched for.
      await p.locator('nav').getByText('Library', { exact: true }).click();
      for (const [who, title] of [
        ['kimmerer', LONG],
        ['thompson', 'On Growth and Form'],
        ['austen', 'Jane Austen - Emma'],
        ['melville', 'Moby-Dick'],
        ['aoki', 'Harbour Cat #3'],
      ]) {
        await p.locator('input[type=search]').fill(who);
        assert.deepEqual(await onShelf(p), [title], who);
      }
      await p.locator('input[type=search]').fill('');

      // What was added before any of this gets the same, once, by itself.
      await p.evaluate(async (NAME) => {
        const answer = (request) =>
          new Promise((resolve) => (request.onsuccess = () => resolve(request.result)));
        const db = await answer(indexedDB.open('readwan-shelf'));
        const files = () => db.transaction('files', 'readwrite').objectStore('files');
        const old = await answer(files().get('local'));
        for (const b of old) {
          b.title = b.title.startsWith('Braiding') ? NAME : 'raw_name';
          for (const key of ['creator', 'described', 'hasCover', 'cover']) delete b[key];
          await answer(files().delete('cover:' + b.editionId));
        }
        await answer(files().put(old, 'local'));
        db.close();
      }, NAME);
      await p.reload();
      await toLibrary(p);
      await until(
        async () => [await onShelf(p), await p.locator('.shelf .cover img').count()],
        ([titles, count]) =>
          titles.includes(LONG) && !titles.some((title) => /raw|_/.test(title)) && count === 6,
        'older books to be named',
      );

      // However long, a title stays a caption, and on plain cloth nothing is cut off at the edge.
      await toLibrary(p);
      await p.locator('.shelf .cover').first().waitFor();
      const caption = p.locator('.shelf strong').getByText(LONG, { exact: true });
      const lines = (el) => el.getBoundingClientRect().height / parseFloat(getComputedStyle(el).lineHeight);
      assert(Math.round(await caption.evaluate(lines)) <= 3, 'at most three lines');
      const cloth = await p
        .locator('.shelf .cover')
        .first()
        .evaluate((cover, title) => {
          cover.innerHTML = '<span class="cloth"><span><b></b></span></span>';
          cover.querySelector('b').textContent = title.repeat(2);
          const [outer, inner] = ['.cloth', '.cloth b'].map((s) =>
            cover.querySelector(s).getBoundingClientRect(),
          );
          return inner.top - outer.top > 8 && outer.bottom - inner.bottom > 8;
        }, LONG);
      assert(cloth, 'the title stays inside the cloth');
    });
  },

  async 'removing a book'({ context }) {
    await statically(async (url) => {
      // A private window keeps files in the database instead, in WebKit.
      for (const temporary of [false, true]) {
        const p = await context(hand, { temporary });
        await p.goto(url);
        const [notes, moby, cat] = samples();
        for (const [, file, shown] of [notes, moby, cat]) {
          await add(p, file, shown);
          await back(p, true);
        }
        await holds(p, { files: 3, covers: 3, saved: 0 }, 'every file and cover');
        await p.locator('nav').getByText('Library', { exact: true }).click();
        const manage = (title) =>
          p
            .getByRole('button', { name: 'Manage ' + title, exact: true })
            .tap()
            .then(() =>
              p.locator('dialog').getByRole('button', { name: 'Remove from device', exact: true }).tap(),
            );
        const answer = (words) => p.locator('dialog').getByRole('button', { name: words, exact: true }).tap();

        // Asked first, and any other answer is no.
        for (const no of ['Cancel', 'Close']) {
          await manage('Field Notes');
          await answer(no);
          await p.locator('dialog').waitFor({ state: 'detached' });
        }
        assert.equal((await onShelf(p)).length, 3);
        assert.equal((await holding(p)).files, 3);
        await manage('Field Notes');
        await answer('Remove from device');
        await until(
          () => onShelf(p),
          (titles) => !titles.includes('Field Notes'),
          'the book to leave the shelf',
        );
        assert.equal(await p.locator('nav [aria-current]').textContent(), 'Library');
        await holds(p, { files: 2, covers: 2, saved: 0 }, 'only what is left');

        // From the book itself, which is open and being read.
        await open(p, 'Harbour Cat');
        await press(p, 350, 422, true);
        await until(
          () => stage(p),
          (now) => now.page === '1',
          'the next page',
        );
        await contents(p, true);
        await p.locator('#remove').tap();
        await answer('Remove from device');
        await toLibrary(p);
        assert.deepEqual(await onShelf(p), ['Moby-Dick']);
        await holds(p, { files: 1, covers: 1, saved: 0 }, 'only what is left');
        await p.reload();
        await toLibrary(p);
        assert.deepEqual(await onShelf(p), ['Moby-Dick']);

        // What the question promises: the same file again is at the same place, with its notes.
        await add(p, cat[1], cat[2]);
        assert.equal((await stage(p)).page, '1');
        await back(p, true);
        await open(p, 'Moby-Dick');
        await moby[2](p);
        await book(p).evaluate(() => {
          const { doc } = window.readwanRenderer.current.view.renderer.getContents()[0];
          const range = doc.createRange();
          range.selectNodeContents(doc.querySelectorAll('p')[1]);
          doc.getSelection().removeAllRanges();
          doc.getSelection().addRange(range);
        });
        await p.locator('.ink').first().click();
        await p.locator('#pop').waitFor({ state: 'hidden' });
        // A tap in the middle could land on what was just marked.
        await p.locator('.reveal').evaluate((button) => button.click());
        await contents(p, true);
        await p.locator('#remove').tap();
        await answer('Remove from device');
        await toLibrary(p);
        await add(p, moby[1], moby[2]);
        await spots(p);
        await p.locator('.reveal').evaluate((button) => button.click());
        await back(p, true);

        // The last one leaves an empty shelf that says what to do.
        for (const title of ['Harbour Cat', 'Moby-Dick']) {
          await manage(title);
          await answer('Remove from device');
          await until(
            () => p.getByRole('button', { name: 'Manage ' + title }).count(),
            (n) => !n,
            title + ' to leave',
          );
        }
        await p.getByText('Your shelf is empty').waitFor();
        await holds(p, { files: 0, covers: 0, saved: 0 }, 'nothing');
      }
    });
  },

  async 'removing an offline copy'({ start, context, halt }) {
    const url = await start();
    const p = await context(hand);
    await shelf(p, url);
    await p.evaluate(() => navigator.serviceWorker.ready.then(() => true));
    const free = async () => {
      await contents(p, true);
      await p.getByText('Remove offline copy', { exact: true }).tap();
    };
    const save = async () => {
      await saveNow(p, 'Saved on this device.');
      await p.locator('.panel header button').click();
    };
    // Nothing is offered that is not there.
    await open(p, COMIC);
    await contents(p, true);
    assert.equal(await p.locator('#remove').count(), 0);
    await p.locator('.panel header button').click();
    await save();
    await back(p, true);
    // The same file, opened from this device too, is kept once and belongs to both.
    await p
      .locator('input[type=file]')
      .first()
      .setInputFiles(bookPath(join(temp, 'library'), 2));
    await p.locator('#stage[data-ready]').waitFor();
    await back(p, true);
    await holds(p, { files: 1, covers: 1, saved: 1 }, 'one file for two books');
    await p.locator('.manage[data-manage^=local]').tap();
    await p.locator('dialog strong').getByText('Remove from device', { exact: true }).tap();
    await p.locator('dialog button.button').getByText('Remove from device', { exact: true }).tap();
    await holds(p, { files: 1, covers: 0, saved: 1 }, 'the file of the offline copy');

    // It goes while the book is open. The book stays open, at the same place, from the server.
    await open(p, COMIC);
    await wholePage(p);
    await press(p, 350, 422, true);
    const on = (page) =>
      until(
        () => stage(p),
        (now) => now.page === page && now.ready === 'true',
        'page ' + page,
      );
    await on('1');
    await free();
    await p.getByText('Offline copy removed.', { exact: true }).waitFor();
    await on('1');
    await holds(p, { files: 0, covers: 0, saved: 0 }, 'nothing');
    await steady(() => picture(p));
    assert(apartBy(await picture(p), WHITE) > 12, 'the page is drawn');
    await save();
    await holds(p, { files: 1, covers: 0, saved: 1 }, 'the copy again');
    await back(p, true);

    // Without a connection that is a bigger step, so it is asked.
    await halt();
    await p.goto(url + '/?cold=1', { waitUntil: 'domcontentloaded' });
    await p.locator('.stamp').waitFor();
    await open(p, COMIC);
    await free();
    await p.locator('dialog').getByText('Cancel', { exact: true }).tap();
    assert.equal((await holding(p)).files, 1);
    await p.locator('.panel header button').click();
    await free();
    await p.locator('dialog').getByText('Remove offline copy', { exact: true }).tap();
    await toLibrary(p);
    await p.locator('.shelf li.away', { hasText: COMIC }).waitFor();
    await holds(p, { files: 0, covers: 0, saved: 0 }, 'nothing');
  },

  async 'private window without a database'({ start, context, browser }) {
    // Chromium keeps files in a private window, so nothing there falls back this far.
    if (browser !== webkit) return;
    const refusing = async () => {
      const p = await context(hand, { temporary: true });
      await p.addInitScript(() => {
        const { put } = IDBObjectStore.prototype;
        IDBObjectStore.prototype.put = function (value, key) {
          if (value instanceof Blob || value?.bytes) throw new DOMException('Full', 'QuotaExceededError');
          return put.call(this, value, key);
        };
      });
      return p;
    };
    await statically(async (url) => {
      const p = await refusing();
      // Clearing that was cut short finishes on the next visit, which then works like any other.
      await p.goto(url);
      await p.evaluate(() => navigator.serviceWorker.ready.then(() => true));
      await p.evaluate(() => localStorage.setItem('readwan-locked', '1'));
      await p.reload();
      await p.getByText('Your shelf is empty').waitFor();
      for (const [title, file, shown] of samples()) {
        await add(p, file, shown);
        await p.getByText(UNSAVED).waitFor();
        await back(p, true);
        await open(p, title);
        await shown(p);
        await back(p, true);
      }
      await p.reload();
      await p.getByText('Your shelf is empty').waitFor();
    });
    // Another window: WebKit reports leaving a page that is still looking for a new worker.
    const p = await refusing();
    await shelf(p, await start());
    await open(p, WEBTOON);
    await saveNow(p, UNSAVED);
    assert.equal(await p.locator('#save').isEnabled(), true, 'nothing claims to be saved');
  },

  async 'private window saves offline'({ start, context, browser, halt }) {
    const url = await start();
    const words = browser === webkit ? TEMPORARY : 'Saved on this device.';
    const p = await context(hand, { temporary: true });
    await shelf(p, url);
    await p.evaluate(() => navigator.serviceWorker.ready.then(() => true));
    await open(p, WEBTOON);
    await saveNow(p, words);
    await p.locator('#save:disabled').waitFor();
    await p.locator('.panel header button').click();
    await back(p, true);
    await halt();
    await p.goto(url + '/?cold=1', { waitUntil: 'domcontentloaded' });
    await p.locator('.stamp').waitFor();
    await open(p, WEBTOON);
    await p.locator('.strip canvas').first().waitFor();
  },

  async 'private window signs out'({ start, context, browser }) {
    const answers = {};
    const url = await start({ answers });
    // The control: an ordinary window keeps files.
    const usual = await context(hand);
    await shelf(usual, url);
    await open(usual, WEBTOON);
    await saveNow(usual, 'Saved on this device.');
    assert.equal(await inFiles(usual), 1);

    const p = await context(hand, { temporary: true });
    await shelf(p, url);
    await open(p, WEBTOON);
    await saveNow(p, browser === webkit ? TEMPORARY : 'Saved on this device.');
    answers['/api/account'] = () => [401, ''];
    await p.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await p.locator('.plate').waitFor();
    await until(
      () =>
        p.evaluate(async () => [
          localStorage.getItem('readwan-locked'),
          (await indexedDB.databases()).length,
          (await caches.keys()).length,
        ]),
      ([locked, databases, shells]) => !locked && !databases && !shells,
      'the private window to be cleared',
    );
  },

  async 'stopped behind a proxy'({ start, context, halt }) {
    const answers = {};
    const url = await start({ answers });
    const p = await context(phone);
    await shelf(p, url);
    await p.evaluate(() => navigator.serviceWorker.ready.then(() => true));
    await open(p, MANGA);
    await contents(p, true);
    await p.getByText('Save offline', { exact: true }).click();
    await p.locator('#save:disabled').waitFor();
    await p.locator('.panel header button').click();
    await back(p, true);
    const cached = () =>
      p.evaluate(async () => {
        const list = [];
        for (const key of await caches.keys())
          for (const request of await (await caches.open(key)).keys())
            list.push(new URL(request.url).pathname);
        return list.sort();
      });
    const before = await cached();
    await halt();
    const fresh = await context(phone);
    for (const status of [500, 501, 502, 503, 504, 505, 520, 599]) {
      answers.down = status;
      // Without a saved copy of the app the proxy's own page is all there is.
      assert.equal((await fresh.goto(url)).status(), status);
      await fresh.getByText('Bad Gateway').waitFor();
      for (const path of status === 502 ? ['/', '/?cold=1', '/books/foo'] : ['/']) {
        await p.goto(url + path, { waitUntil: 'domcontentloaded' });
        await p.locator('.stamp').waitFor();
        await toLibrary(p);
        await p.locator('.shelf .away').first().waitFor();
      }
      assert.equal(await p.evaluate(async () => (await fetch('/api/library')).status), status);
      await open(p, MANGA);
      await p.locator('canvas.paged').first().waitFor();
      await back(p, true);
      assert.deepEqual(await cached(), before, 'the error page is not kept');
    }
    for (const status of [401, 403, 404]) {
      answers.down = status;
      assert.equal((await p.goto(url + '/?refused=' + status)).status(), status);
      await p.getByText('Bad Gateway').waitFor();
      assert.equal(await p.locator('.shelf').count(), 0);
    }
    await p.evaluate(async () => {
      for (const name of await caches.keys()) await (await caches.open(name)).delete('/assets/offline.txt');
    });
    answers.down = 520;
    assert.equal((await p.goto(url + '/?missing')).status(), 520);
    await p.getByText('Bad Gateway').waitFor();
  },

  async 'koreader after turning back'({ start, context }) {
    const url = await start();
    const p = await context(desktop);
    await shelf(p, url);
    await open(p, EPUB);
    const turn = (way) => book(p).evaluate((_, way) => window.readwanRenderer.current.view[way](), way);
    const at = async () => +(await stage(p)).fraction;
    await turn('next');
    await turn('next');
    const far = await steady(at);
    await turn('prev');
    const chosen = await until(at, (f) => f > 0 && f < far, 'the page to turn back');
    await back(p);
    const place = async () => (await state(p)).progress.find((row) => row.resumeExplicit);
    await until(place, (row) => row?.resumeLocator.fraction === chosen, 'the chosen page to sync');

    const secret = await p.evaluate(async () => {
      const r = await fetch('/api/account/grants', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          label: 'KOReader',
          protocol: 'koreader',
          scopes: ['progress'],
          library_ids: ['epub'],
        }),
      });
      return (await r.json()).secret;
    });
    const md5 = (data) => createHash('md5').update(data).digest('hex');
    const bytes = readFileSync(bookPath(join(temp, 'library'), books.indexOf(EPUB)));
    const parts = [0, ...Array.from({ length: 11 }, (_, i) => 1024 * 4 ** i)].filter((o) => o < bytes.length);
    const hash = md5(Buffer.concat(parts.map((o) => bytes.subarray(o, o + 1024))));
    const headers = {
      'x-auth-user': 'reader',
      'x-auth-key': md5(secret),
      'Content-Type': 'application/json',
    };
    const put = async (percentage) => {
      const body = {
        document: hash,
        progress: '/body/DocFragment[1]/body/p[9]/text().0',
        percentage,
        device: 'Libra',
        device_id: 'L1',
      };
      const saved = await fetch(url + '/koreader/syncs/progress', {
        method: 'PUT',
        headers,
        body: JSON.stringify(body),
      });
      assert.equal(saved.status, 200);
      const read = await (await fetch(url + '/koreader/syncs/progress/' + hash, { headers })).json();
      assert.deepEqual([read.progress, read.percentage], [body.progress, percentage]);
      assert.equal((await place()).resumeLocator.fraction, percentage);
    };
    // Opens on the page that holds the place: at most one page before it.
    const page = far / 2;
    const opens = async (percentage) => {
      await catchUp(p);
      await open(p, EPUB);
      const found = await until(
        at,
        (f) => Math.abs(f - percentage) <= page + 0.01,
        'the place from KOReader',
      );
      await steady(at);
      return found;
    };
    await put(0.8);
    await opens(0.8);
    // A page turned back here counts again, although KOReader spoke last.
    const now = await steady(at);
    await turn('prev');
    const again = await until(at, (f) => f < now, 'the page to turn back once more');
    await back(p);
    await until(place, (row) => row.resumeLocator.fraction === again, 'the web to be heard after KOReader');
    await put(0.1);
    await opens(0.1);
  },

  'further ahead in a book': (tools) => apart(EPUB, tools),
  'further ahead in a PDF': (tools) => apart(PDF, tools),
  async 'further ahead on one tall PDF page'({ start, context, browser }) {
    const library = join(temp, browser.name() + '-tall-library'),
      data = join(temp, browser.name() + '-tall-data');
    const doc = await PDFDocument.create();
    const page = doc.addPage([600, 9000]);
    const font = await doc.embedFont(StandardFonts.Helvetica);
    for (let y = 60; y < 9000; y += 60) page.drawText(`${y} of 9000`, { x: 60, y: 9000 - y, size: 24, font });
    mkdirSync(join(library, 'Books'), { recursive: true });
    writeFileSync(join(library, 'Books', TALL + '.pdf'), await doc.save());
    await fill(library, data);
    const own = Object.assign(() => start({ library, data }), { through: start.through });
    await apart(
      TALL,
      { start: own, context },
      { marks: [0.45, 0.1, 0.9], words: /^Further ahead · 90%Jump$/ },
    );
  },

  'comic pages after a turn': (tools) =>
    everyScreen(tools, async (p, device, title, what, wanted, plain) => {
      const { next, prev } = sides(title, device.viewport);
      const touch = !!device.hasTouch;
      const label = () => p.locator('.scrub-label span').first().textContent();
      await onPage(p, 0);
      await match(p, wanted, 'p. 1', plain, what);
      await press(p, ...next, touch);
      await onPage(p, 1);
      assert.match(await label(), /^Page 2 of \d+$/);
      await match(p, wanted, 'p. 2', plain, what, wanted['p. 1']);
      assert(apartBy(wanted['p. 1'], wanted['p. 2']) > 12, 'the pages look different');
      await press(p, ...prev, touch);
      await onPage(p, 0);
      assert.match(await label(), /^Page 1 of \d+$/);
      await shows(p, wanted['p. 1'], what + ' to show p. 1 again');
      await back(p, touch);
    }),
  async 'comic panel by panel'({ start, context }) {
    const url = await start();
    const p = await context(phone);
    const label = () => p.locator('.scrub-label span').first().textContent();
    const at = (want) =>
      until(
        () => stage(p),
        (now) => Object.entries(want).every(([key, value]) => now[key] === value),
        JSON.stringify(want),
      );
    /** The page around a panel is quiet, and never the panel itself. */
    const quiet = () => p.locator('.shades').evaluate((el) => el.classList.contains('on'));
    const guided = (on) => p.locator(`#guided[aria-checked=${on}]`).waitFor({ state: 'attached' });
    const { next, prev } = sides(COMIC, phone.viewport);

    // Nobody has to look for it. A comic starts on its first panel, and one switch leaves it.
    await shelf(p, url + '/?demo=1');
    await open(p, COMIC);
    await at({ guided: 'true', page: '0', panel: '0' });
    assert.equal(await quiet(), true);
    // An empty page holds still too.
    await until(
      () => picture(p),
      (now) => apartBy(now, WHITE) > 12,
      'the first panel to be drawn',
    );
    const first = await steady(() => picture(p));
    // The switch is in the bar under the page and nowhere else, so nothing floats over the art.
    await controls(p, true);
    await p.locator('.hud.bottom #guided').waitFor();
    assert.equal(await p.locator('#guided').count(), 1);
    assert.equal(await p.locator('.turns .chip').count(), 0);
    await press(p, ...middle(p), true);
    await p.locator('#guided').waitFor({ state: 'hidden' });
    await press(p, ...next, true);
    await at({ page: '0', panel: '1' });
    const second = await steady(() => picture(p));
    assert(apartBy(first, second) > 12, 'the next panel looks different');

    // The panel stays named whatever else is drawn again, and the way back is beside it.
    await controls(p, true);
    const words = await label();
    assert.match(words, /^Page 1 of \d+ · Panel 2 of \d+$/);
    await p.locator('#mark').click();
    assert.equal(await label(), words);
    const upright = await steady(() => picture(p));
    await p.setViewportSize(turned(phone.viewport));
    await until(
      () => picture(p),
      (now) => apartBy(now, upright) > 4,
      'the panel to be drawn on its side',
    );
    await steady(label);
    assert.equal(await label(), words);
    await at({ page: '0', panel: '1' });
    await p.setViewportSize(phone.viewport);
    await shows(p, upright, 'the same panel upright again');
    assert.equal(await label(), words);
    await guided(true);
    // The same drawing all along: taking it down would leave the screen empty while it decodes.
    const drawing = await p.locator('canvas.paged').elementHandle();
    await p.locator('#guided').click();
    await at({ guided: 'false', page: '0', panel: 'null' });
    assert.match(await label(), /^Page 1 of \d+$/);
    assert.equal(await quiet(), false);
    await guided(false);
    await p.locator('#guided').click();
    await at({ guided: 'true', page: '0', panel: '1' });
    assert.equal(await drawing.evaluate((el) => el.isConnected), true);
    await shows(p, upright, 'the same panel once more');
    assert.equal(await label(), words);

    // Past the last panel is the next page. Back is the panel before.
    const count = Number(words.split(' ').at(-1));
    await p.evaluate(() => document.activeElement.blur());
    for (let i = 2; i < count; i++) {
      await p.keyboard.press('ArrowRight');
      await at({ page: '0', panel: String(i) });
    }
    await p.keyboard.press('ArrowRight');
    await at({ page: '1' });
    await p.keyboard.press('ArrowLeft');
    await at({ page: '0' });

    // What was chosen last is how the next one opens.
    await controls(p, true);
    await p.locator('#guided').click();
    await at({ guided: 'false' });
    await back(p, true);
    await open(p, COMIC);
    await at({ guided: 'false', panel: 'null' });
    await press(p, ...next, true);
    await at({ page: '1' });
    assert.equal(await p.locator('.turns .chip').count(), 0);
    await press(p, ...prev, true);
    await at({ page: '0' });
    // Appearance has no second switch for it.
    await controls(p, true);
    await p.locator('.aa').click();
    assert.equal(await p.locator('.panel #guided').count(), 0);
    await p.locator('.panel header button').click();
    await controls(p, true);
    await p.locator('#guided').click();
    await guided(true);
    await at({ guided: 'true', panel: '0' });
    await back(p, true);
    await open(p, COMIC);
    await at({ guided: 'true' });
    await back(p, true);
    // Manga is drawn to be read whole, whatever was chosen for comics.
    await open(p, MANGA);
    await at({ guided: 'false' });
    assert.equal(await quiet(), false);
  },
  async 'pictures drawn late'({ start, context, browser }) {
    // WebKit once drew the second page into the memory of the first, before the first was shown.
    const url = await start();
    for (const title of [MANGA, COMIC]) {
      const p = await context(phone);
      await wholePages(p);
      await p.addInitScript(() => {
        const { getContext } = HTMLCanvasElement.prototype;
        HTMLCanvasElement.prototype.getContext = function (type, ...rest) {
          return type === '2d' ? getContext.call(this, type, ...rest) : null;
        };
        // A busy device: both pages have arrived by the time there is a frame to draw.
        const frame = window.requestAnimationFrame.bind(window);
        window.requestAnimationFrame = (draw) => frame(() => setTimeout(() => frame(draw), 2500));
      });
      await shelf(p, url);
      await open(p, title);
      await onPage(p, 0);
      const drawn = () =>
        until(
          () => picture(p),
          (now) => apartBy(now, WHITE) > 12 && apartBy(now, Buffer.alloc(WHITE.length)) > 12,
          'a page to be drawn',
          45,
        );
      const shown = [await drawn()];
      await press(p, ...sides(title, phone.viewport).next, true);
      await onPage(p, 1);
      shown.push(
        await until(
          () => picture(p),
          (now) => apartBy(now, shown[0]) > 12,
          'the next page to be drawn',
          45,
        ),
      );
      // The files themselves, in the same place on the same screen.
      for (const [index, now] of shown.entries()) {
        await p.evaluate(
          async ({ title, index }) => {
            const { items } = await (await fetch('/api/library')).json();
            const { editionId } = items.find((item) => item.title === title);
            const img = new Image();
            img.src = `/api/editions/${editionId}/pages/${index}`;
            img.style = 'position:fixed;inset:0;width:100%;height:100%;object-fit:contain;background:#fff';
            await img.decode();
            document.body.replaceChildren(img);
          },
          { title, index },
        );
        const wanted = await steady(() => picture(p));
        const far = apartBy(now, wanted);
        assert(far < 12, `${browser.name()} ${title} page ${index + 1} is ${Math.round(far)} from its file`);
      }
    }
  },
  'comic after rotating': (tools) =>
    everyScreen(tools, async (p, device, title, what, wanted, plain) => {
      await onPage(p, 0);
      await match(p, wanted, 'upright', plain, what);
      await p.setViewportSize(turned(device.viewport));
      await match(p, wanted, 'on its side', plain, what, wanted.upright);
      await p.setViewportSize(device.viewport);
      await shows(p, wanted.upright, what + ' to show the page upright again');
      assert(apartBy(await picture(p), Buffer.alloc(WHITE.length)) > 12, 'not black');
    }),

  async 'notifications without a password'({ start, context }) {
    const p = await context(phone);
    await shelf(p, await start({ args: ['--vapid-public-key', 'auto'] }));
    await p.locator('nav').getByText('Account', { exact: true }).click();
    await p
      .locator('#devices')
      .getByText('No password is set, so devices are not listed.', { exact: true })
      .waitFor();
    assert.equal(await p.evaluate(async () => (await (await fetch('/api/account')).json()).device_id), null);
    assert.equal(
      await p.locator('#alerts p').textContent(),
      'Set a password and sign in to turn on notifications on this device.',
    );
    assert.equal(await p.locator('#alerts button').count(), 0);
  },

  async notifications({ start, context, browser }) {
    const password = randomUUID();
    const url = await start({ password, args: ['--vapid-public-key', 'auto'] });
    const visit = async (prepare = async () => {}) => {
      const p = await context(phone);
      await prepare(p);
      await p.goto(url);
      await p.locator('#password').fill(password);
      await p.locator('form button').click();
      await toLibrary(p);
      await p.locator('nav').getByText('Account', { exact: true }).click();
      await p.locator('#alerts p').waitFor();
      return p;
    };
    const words = (p, text) => p.locator('#alerts p').getByText(text, { exact: true }).waitFor();
    const tap = (p, name) => p.locator('#alerts').getByRole('button', { name, exact: true }).tap();
    // Headless Chromium grants this and goes on calling it denied.
    const allow = async (p) => {
      await p.context().grantPermissions(['notifications'], { origin: url });
      await p.addInitScript(() =>
        Object.defineProperty(Notification, 'permission', { get: () => 'granted' }),
      );
    };
    const MISSING = 'Notifications are not available in this browser.';

    const without = await visit((p) => p.addInitScript(() => delete window.PushManager));
    await words(without, MISSING);
    assert.equal(await without.locator('#alerts button').count(), 0);
    // Neither a missing worker nor an unresponsive push service can hold the account open.
    for (const stalled of ['ready', 'getSubscription']) {
      const p = await visit((p) =>
        p.addInitScript((stalled) => {
          const pending = new Promise(() => {});
          Object.defineProperty(window, 'Notification', {
            value: { permission: 'granted', requestPermission: async () => 'granted' },
          });
          Object.defineProperty(window, 'PushManager', { value: class {} });
          const worker = {
            pushManager: {
              getSubscription: () => pending,
              subscribe: async () => {
                throw Error();
              },
            },
          };
          Object.defineProperty(navigator.serviceWorker, 'ready', {
            get: () => (stalled === 'ready' ? pending : Promise.resolve(worker)),
          });
        }, stalled),
      );
      await words(p, 'Notifications are off.');
      await tap(p, 'Turn on notifications');
      await p.locator('#alerts p').getByText(MISSING).waitFor({ timeout: 4500 });
      await p.locator('nav').getByText('Library', { exact: true }).click();
      await toLibrary(p);
    }
    const pair = createECDH('prime256v1');
    pair.generateKeys();
    const retry = await visit((p) =>
      p.addInitScript(
        (json) => {
          Object.defineProperty(window, 'Notification', {
            value: { permission: 'default', requestPermission: async () => 'granted' },
          });
          Object.defineProperty(window, 'PushManager', { value: class {} });
          let calls = 0;
          const subscription = (endpoint) => ({
            endpoint,
            toJSON: () => json,
            unsubscribe: async () => {
              window.removed = endpoint;
            },
          });
          const manager = {
            subscribe: () =>
              ++calls === 1
                ? new Promise((resolve) => {
                    window.finish = () => resolve(subscription('old'));
                  })
                : Promise.resolve(subscription(json.endpoint)),
          };
          Object.defineProperty(navigator.serviceWorker, 'ready', {
            value: Promise.resolve({ pushManager: manager }),
          });
        },
        {
          endpoint: 'https://fcm.googleapis.com/fcm/send/' + randomUUID(),
          keys: { p256dh: pair.getPublicKey('base64url'), auth: randomBytes(16).toString('base64url') },
        },
      ),
    );
    const posts = [];
    retry.on('request', (r) => {
      if (r.url().endsWith('/api/account/push')) posts.push(r.method());
    });
    await tap(retry, 'Turn on notifications');
    await retry.locator('#alerts p').getByText(MISSING).waitFor({ timeout: 2500 });
    assert.equal(await retry.locator('#alerts button').getAttribute('aria-busy'), 'false');
    await tap(retry, 'Turn on notifications');
    await words(retry, 'Notifications are on.');
    await retry.evaluate(() => window.finish());
    await retry.waitForFunction(() => window.removed === 'old');
    await words(retry, 'Notifications are on.');
    assert.deepEqual(posts, ['POST']);

    // Playwright's WebKit has no push service to go on with.
    if (browser === webkit) return;

    const denied = await visit();
    assert.equal(await denied.evaluate(() => Notification.permission), 'denied');
    await words(denied, 'Notifications are blocked in this browser.');
    const before = await denied.locator('body').innerText();
    await tap(denied, 'Turn on notifications');
    await words(
      denied,
      'Notifications are blocked in this browser. Allow them in browser settings to turn alerts on.',
    );
    assert.notEqual(await denied.locator('body').innerText(), before);

    // The person closes the question without an answer.
    const undecided = await visit((p) =>
      p.addInitScript(() => {
        Object.defineProperty(Notification, 'permission', { get: () => 'default' });
        Notification.requestPermission = async () => 'default';
      }),
    );
    await words(undecided, 'Notifications are off.');
    await tap(undecided, 'Turn on notifications');
    await words(undecided, 'Notifications are still off. Choose Allow when your browser asks.');

    // The browser allows them, and then its worker or its push service does not answer.
    for (const broken of ['register', 'subscribe']) {
      const p = await visit(async (p) => {
        await allow(p);
        await p.addInitScript((broken) => {
          const on = broken === 'register' ? ServiceWorkerContainer : PushManager;
          on.prototype[broken] = () => Promise.reject(new DOMException('No', 'AbortError'));
        }, broken);
      });
      await words(p, 'Notifications are off.');
      await tap(p, 'Turn on notifications');
      await words(p, MISSING);
      assert.equal(await p.locator('#alerts button').textContent(), 'Turn on notifications');
    }

    // A test browser has no push service, so the address is made up. The server is real.
    const keys = createECDH('prime256v1');
    keys.generateKeys();
    const p = await visit(async (p) => {
      await allow(p);
      await p.addInitScript(
        (json) => {
          PushManager.prototype.subscribe = async () => ({
            endpoint: json.endpoint,
            toJSON: () => json,
            unsubscribe: async () => true,
          });
        },
        {
          endpoint: 'https://fcm.googleapis.com/fcm/send/' + randomUUID(),
          keys: { p256dh: keys.getPublicKey('base64url'), auth: randomBytes(16).toString('base64url') },
        },
      );
    });
    // The first install fetches the offline library before push is available.
    await p.evaluate(() => navigator.serviceWorker.ready.then(() => true));
    for (const [button, method, now] of [
      ['Turn on notifications', 'POST', 'Notifications are on.'],
      ['Turn off notifications', 'DELETE', 'Notifications are off.'],
    ]) {
      const answer = p.waitForResponse(
        (r) => r.url().endsWith('/api/account/push') && r.request().method() === method,
      );
      await tap(p, button);
      assert.equal((await answer).status(), 204);
      await words(p, now);
    }
    await p.getByRole('button', { name: 'Turn on notifications', exact: true }).waitFor();
  },

  async 'note conflicts'({ start, context }) {
    const url = await start();
    const p = await context(desktop);
    await shelf(p, url);
    await open(p, EPUB);
    const made = await highlight(p, 'First words');
    const { editionId } = made;
    const other = (body, baseRevision, extra = {}) =>
      elsewhere(p, editionId, {
        kind: 'upsert',
        id: made.id,
        baseRevision,
        anchor: made.anchor,
        quote: made.quote,
        body,
        ...extra,
      });
    const note = async () => (await state(p)).annotations.find((a) => a.id === made.id);

    // A draft is open here while another device saves something else, and that arrives.
    await tapHighlight(p);
    await p.locator('#note').click();
    await p.locator('#pop textarea').fill('Written here');
    await other('Written on the train', made.revision);
    const pulled = p.waitForResponse((r) => r.url().includes('/api/sync/state?since_revision='));
    await p.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await pulled;
    await p.waitForTimeout(300);
    await p.getByText('Save note', { exact: true }).click();
    await p.getByText('This note also changed on another device. Every text is kept.').waitFor();
    const both = await until(note, (n) => n.conflictBodies.length, 'both texts to be kept');
    assert.deepEqual([both.body, ...both.conflictBodies], ['Written on the train', 'Written here']);

    // A device that was not there sees both, and settles on one.
    const review = async (texts) => {
      const fresh = await context(phone);
      await shelf(fresh, url);
      await open(fresh, EPUB);
      await tapHighlight(fresh, true);
      assert.equal(await fresh.locator('#note').textContent(), 'Review note');
      await fresh.locator('#note').tap();
      for (const text of texts)
        await fresh.locator('#pop .version').getByText(text, { exact: true }).waitFor({ state: 'visible' });
      assert.equal(await fresh.locator('#pop textarea').inputValue(), texts[0]);
      return fresh;
    };
    const fits = await review(['Written on the train', 'Written here']);
    const box = await fits.locator('#pop').boundingBox();
    assert(box.x >= 0 && box.y >= 0 && box.x + box.width <= 390 && box.y + box.height <= 844);
    await fits.locator('[data-use="1"]').tap();
    await fits.getByText('Keep this text', { exact: true }).tap();
    const one = await until(note, (n) => !n.conflictBodies.length, 'the choice to sync');
    assert.equal(one.body, 'Written here');
    assert.equal(one.conflictBody, null);

    // Three texts at once, combined into one.
    for (const text of ['Phone', 'Tablet', 'Laptop']) await other(text, one.revision);
    const three = await review(['Phone', 'Tablet', 'Laptop']);
    await three.locator('[data-add="1"]').tap();
    await three.locator('[data-add="2"]').tap();
    await three.getByText('Keep this text', { exact: true }).tap();
    const all = await until(note, (n) => !n.conflictBodies.length, 'the combined text to sync');
    assert.equal(all.body, 'Phone\n\nTablet\n\nLaptop');

    // Someone new gets one settled note.
    const last = await context(desktop);
    await shelf(last, url);
    await open(last, EPUB);
    await tapHighlight(last);
    assert.equal(await last.locator('#note').textContent(), 'Note');
    await last.locator('#note').click();
    assert.equal(await last.locator('.version').count(), 0);
    assert.equal(await last.locator('#pop textarea').inputValue(), all.body);

    // Recoloring says nothing about the text, even when the text has moved on meanwhile.
    await last.keyboard.press('Escape');
    await tapHighlight(last);
    await other('Newer text', all.revision);
    await last.locator('.ink[value=rose]').click();
    const rose = await until(note, (n) => n.color === 'rose', 'the color to sync');
    assert.deepEqual([rose.body, rose.conflictBodies], ['Newer text', []]);
  },

  async 'highlight menu'({ start, context }) {
    const url = await start();
    for (const [i, device] of [desktop, phone].entries()) {
      const touch = !!device.hasTouch;
      const p = await context(device);
      await shelf(p, url);
      await open(p, EPUB);
      if (!i) await highlight(p, 'Kept');
      // The phone resumes where the desktop stopped. The highlight is on the first page.
      else await book(p).evaluate(() => window.readwanRenderer.current.view.goToFraction(0));
      const pop = p.locator('#pop'),
        hidden = () => pop.waitFor({ state: 'hidden' });
      const chrome = () => p.locator('.controls').count();
      // On a phone the highlight itself can cover the centre of the page.
      await p.locator('.reveal').evaluate(button => {
        if (document.body.classList.contains('controls')) button.click();
      });
      await p.locator('.hud.top').waitFor({ state: 'hidden' });
      const place = (await stage(p)).fraction;

      // A tap in the text only closes the menu.
      await tapHighlight(p, touch);
      const { plain } = await spots(p);
      await press(p, ...plain, touch);
      await hidden();
      await p.waitForTimeout(300);
      assert.deepEqual([(await stage(p)).fraction, await chrome()], [place, 0]);
      // The outer edge does nothing else, but it closes a menu.
      await tapHighlight(p, touch);
      await press(p, 6, middle(p)[1], touch);
      await hidden();

      // Escape, with the focus in the book, in the menu and in the note.
      for (const step of ['book', 'menu', 'note']) {
        await tapHighlight(p, touch);
        if (step === 'menu') await p.locator('#note').focus();
        if (step === 'note') {
          await p.locator('#note').click();
          await p.locator('#pop textarea').fill('Never mind');
        }
        await p.keyboard.press('Escape');
        await hidden();
        assert.equal(await chrome(), 0, step);
      }
      // A stray tap does not throw away words that were not saved. Turning the page does close it.
      await tapHighlight(p, touch);
      await p.locator('#note').click();
      assert.equal(await p.locator('#pop textarea').inputValue(), 'Kept');
      await p.locator('#pop textarea').fill('Half a thought');
      await press(p, middle(p)[0], 40, touch);
      await p.waitForTimeout(300);
      assert.equal(await p.locator('#pop textarea').inputValue(), 'Half a thought');
      await book(p).evaluate(() => window.readwanRenderer.current.view.next());
      await hidden();
      await book(p).evaluate(() => window.readwanRenderer.current.view.prev());
      await tapHighlight(p, touch);
      await p.evaluate(() => document.activeElement?.blur());
      await p.keyboard.press('ArrowRight');
      await hidden();
    }
  },

  async illustration({ start, context }) {
    const url = await start();
    for (const device of [phone, tablet, desktop]) {
      const touch = !!device.hasTouch;
      const p = await context(device);
      await shelf(p, url);
      await open(p, EPUB);
      const ctrl = book(p);
      await ctrl.evaluate(async () => {
        const { view } = window.readwanRenderer.current;
        const [{ index, doc }] = view.renderer.getContents();
        await view.renderer.goTo({ index, anchor: () => doc.querySelector('img') });
      });
      const where = () =>
        ctrl.evaluate(() => {
          const [{ doc }] = window.readwanRenderer.current.view.renderer.getContents();
          const frame = doc.defaultView.frameElement.getBoundingClientRect(),
            r = doc.querySelector('img').getBoundingClientRect();
          return [frame.left + r.left + r.width / 2, frame.top + r.top + r.height / 2];
        });
      const doubleTap = async () => {
        const [x, y] = await steady(where);
        // Dispatch both taps in one turn so a busy driver cannot split the gesture.
        await ctrl.evaluate((_, { x, y, touch }) => {
          const [{ doc }] = window.readwanRenderer.current.view.renderer.getContents();
          const frame = doc.defaultView.frameElement.getBoundingClientRect();
          const clientX = x - frame.left, clientY = y - frame.top;
          const target = doc.elementFromPoint(clientX, clientY);
          if (target?.localName !== 'img') throw Error('Illustration is covered');
          for (const pointerId of [1, 2]) {
            for (const type of ['pointerdown', 'pointerup']) {
              target.dispatchEvent(new doc.defaultView.PointerEvent(type, {
                bubbles: true, isPrimary: true, pointerType: touch ? 'touch' : 'mouse',
                pointerId, clientX, clientY, button: 0, buttons: type === 'pointerdown' ? 1 : 0,
              }));
            }
          }
        }, { x, y, touch });
      };
      const dialog = ctrl.locator('dialog[open]');
      const { width, height } = device.viewport;
      await p.locator('.hud.top').waitFor({ state: 'hidden' });
      for (const shown of [false, true]) {
        if ((await p.locator('.controls').count()) !== Number(shown))
          await p.locator('.reveal').evaluate((el) => el.click());
        assert.equal(await p.locator('.controls').count(), Number(shown));
        await doubleTap();
        await dialog.waitFor();
        await p.waitForTimeout(400);
        // Whole, inside the screen, with a Close button that nothing covers.
        const picture = await dialog.locator('img').evaluate((img) => {
          const { left, top, right, bottom, width, height } = img.getBoundingClientRect();
          return { left, top, right, bottom, width, height, fit: getComputedStyle(img).objectFit };
        });
        assert.equal(picture.fit, 'contain');
        assert(picture.left >= 0 && picture.top >= 0 && picture.width > 0, JSON.stringify(picture));
        assert(picture.right <= width + 1 && picture.bottom <= height + 1, JSON.stringify(picture));
        assert.equal(
          await dialog.evaluate((d) => d.scrollWidth <= d.clientWidth && d.scrollHeight <= d.clientHeight),
          true,
        );
        const close = await dialog.locator('button').boundingBox();
        assert.equal(
          await p.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.tagName, {
            x: close.x + close.width / 2,
            y: close.y + close.height / 2,
          }),
          'IFRAME',
        );
        const place = await ctrl.evaluate(() => window.readwanRenderer.current.view.lastLocation.cfi);
        for (const focus of ['picture', 'app']) {
          if (focus === 'app') await p.evaluate(() => (document.activeElement.blur(), window.focus()));
          for (const key of ['ArrowRight', 'ArrowLeft', 'ArrowRight']) await p.keyboard.press(key);
        }
        await p.waitForTimeout(250);
        assert.equal(await ctrl.evaluate(() => window.readwanRenderer.current.view.lastLocation.cfi), place);
        assert.equal(await dialog.count(), 1);
        // Escape from the app the first time, and from the picture the second.
        if (shown) await dialog.locator('button').focus();
        await p.keyboard.press('Escape');
        await ctrl.locator('dialog').waitFor({ state: 'detached' });
        await p.waitForTimeout(150);
        assert.equal(await p.locator('.controls').count(), Number(shown), 'the controls stay as they were');
      }
      await p.locator('.reveal').evaluate((el) => el.click());
      await p.locator('.controls').waitFor({ state: 'detached' });
      await doubleTap();
      await dialog.locator('button').click();
      await ctrl.locator('dialog').waitFor({ state: 'detached' });
      await p.locator('body.viewing').waitFor({ state: 'detached' });
      await p.locator('.reveal').focus();
      await p.keyboard.press('Escape');
      await toLibrary(p);
    }
  },

  async 'browser back'({ start, context }) {
    const answers = {};
    const url = await start({ answers });
    const p = await context(desktop);
    await shelf(p, url);
    const length = () => p.evaluate(() => history.length);
    let first = await length();
    for (const [title, tab] of [
      ['', 'Reading'],
      [EPUB, 'Library'],
    ]) {
      const before = await length();
      await p.locator('nav').getByText(tab, { exact: true }).click();
      await p.locator('nav [aria-current=page]').filter({ hasText: tab }).waitFor();
      first = await length();
      // The next tab replaces any forward entry left by the previous book.
      assert.equal(first, before + (tab === 'Reading' ? 1 : 0));
      if (tab === 'Library') await open(p, title);
      else await p.locator('.now a[data-book].button').click();
      await p.locator('#stage[data-ready]').waitFor();
      assert.equal(await length(), first + 1);
      await p.evaluate(() => history.back());
      await p.locator('nav').waitFor();
      assert.equal(new URL(p.url()).origin, url);
      assert.equal(await p.locator('#stage').count(), 0);
      assert.equal(await p.locator('nav [aria-current]').textContent(), tab);
    }
    await p.evaluate(() => history.forward());
    await p.locator('#stage[data-ready] iframe').waitFor();
    // The reader's own Back uses the same entry, so nothing piles up.
    for (let i = 0; i < 3; i++) {
      await back(p);
      assert.equal(await p.evaluate(() => history.state), null);
      await open(p, COMIC);
      assert.equal(await length(), first + 1);
    }
    // WebKit reports what is still loading when a page goes away as an error of the page.
    await until(
      () => picture(p),
      (now) => apartBy(now, WHITE) > 12,
      'the comic to be drawn',
    );
    await steady(() => picture(p));
    await p.reload();
    // A reload restores this reader with the original shelf behind it.
    await p.locator('#stage[data-ready] .paged').waitFor();
    assert.equal(await length(), first + 1);
    await p.evaluate(() => history.back());
    await toLibrary(p);
    await until(
      () => p.evaluate(() => history.state),
      (s) => s === null,
      'the entry of the open book to be left',
    );
    await toLibrary(p);
    // A book that cannot be opened leaves nothing behind either.
    answers.file = () => [500, ''];
    await p.locator('.shelf strong').getByText(PDF, { exact: true }).first().click();
    await p.getByText('This file could not be opened.').waitFor();
    await toLibrary(p);
    assert.equal(await p.evaluate(() => history.state), null);
    // Switching samples stays on one entry.
    await shelf(p, url + '/?demo=1');
    const demo = await length();
    await open(p, MANGA);
    await p.locator('.demo button').getByText('Webtoon', { exact: true }).click();
    await p.locator('#stage[data-ready] .strip').waitFor();
    assert.equal(await length(), demo + 1);
    await p.evaluate(() => history.back());
    await toLibrary(p);
  },

  async 'comic files on this device'({ context }) {
    await statically(async (url) => {
      const p = await context(phone);
      await p.goto(url);
      const chip = (way) => p.getByText(`Reading ${way} · Change`, { exact: true });
      const [LEFT, RIGHT] = ['left to right', 'right to left'];
      const tab = (name) => p.locator('nav').getByText(name, { exact: true }).click();
      /** Which of the two filters lists a title. */
      const filed = async (title) => {
        const found = [];
        await tab('Library');
        for (const name of ['Manga', 'Comics']) {
          await p.locator('.filters').getByText(name, { exact: true }).click();
          if (await p.locator('.shelf strong').getByText(title, { exact: true }).count()) found.push(name);
        }
        await p.locator('.filters').getByText('All', { exact: true }).click();
        return found.join();
      };
      // Pages of an ordinary shape. Each height makes a different file.
      let height = 560;
      const added = async (title, way, shelf, info) => {
        height += 4;
        const file = await strip([height, height, height], title + '.cbz', info);
        await add(p, file, () => chip(way).waitFor());
        await back(p, true);
        assert.equal(await filed(title), shelf, title);
      };

      await p.getByText('Books you open from this device stay on it.', { exact: true }).waitFor();
      assert.equal(await p.locator('label:has(input[type=file])').textContent(), 'Open on this device');
      await added('Plain', LEFT, 'Comics');
      // A name alone is not a direction. The default applies until the file states one.
      await added('Plain (Manga)', LEFT, 'Comics');
      await added('Stated', RIGHT, 'Manga', 'YesAndRightToLeft');

      // Changing the direction moves the book to the other shelf, and both survive a reload.
      for (const [from, to, shelf] of [
        [LEFT, RIGHT, 'Manga'],
        [RIGHT, LEFT, 'Comics'],
        [LEFT, RIGHT, 'Manga'],
      ]) {
        await open(p, 'Plain');
        await chip(from).tap();
        await chip(to).waitFor();
        assert.equal(await p.locator('.scrub input').getAttribute('dir'), to === RIGHT ? 'rtl' : 'ltr');
        // The left side goes on in manga and back in a comic.
        await press(p, 40, middle(p)[1], true);
        if (to === RIGHT) await onPage(p, 1);
        else await onPage(p, 0);
        await press(p, 350, middle(p)[1], true);
        if (to === RIGHT) await onPage(p, 0);
        else {
          await onPage(p, 1);
          await press(p, 40, middle(p)[1], true);
          await onPage(p, 0);
        }
        await back(p, true);
        assert.equal(await filed('Plain'), shelf);
        await p.reload();
        await toLibrary(p);
        assert.equal(await filed('Plain'), shelf, 'after a reload');
      }

      // The chip is gone after a page turn. The switch in Appearance does all that it did.
      await added('Turned', LEFT, 'Comics');
      for (const [way, dir, shelf] of [
        [RIGHT, 'rtl', 'Manga'],
        [LEFT, 'ltr', 'Comics'],
        [RIGHT, 'rtl', 'Manga'],
      ]) {
        await open(p, 'Turned');
        const scrub = p.locator('.scrub input');
        const [forward, back1] = dir === 'rtl' ? [350, 40] : [40, 350];
        await press(p, forward, middle(p)[1], true);
        await onPage(p, 1);
        await p.locator('.turns .chip').waitFor({ state: 'detached' });
        assert.notEqual(await scrub.getAttribute('dir'), dir);
        await controls(p, true);
        await p.locator('.aa').click();
        const right = p.getByRole('switch', { name: 'Right to left' });
        await right.click();
        await p.locator(`#rtl[aria-checked="${dir === 'rtl'}"]`).waitFor();
        assert.equal(await scrub.getAttribute('dir'), dir);
        assert.equal(await p.locator('.scrub .edge').getAttribute('dir'), dir);
        await chip(way).waitFor({ state: 'attached' });
        assert.equal((await stage(p)).page, '1', 'the page stays');
        await p.locator('.panel header button').click();
        // What went forward now goes back.
        await press(p, forward, middle(p)[1], true);
        await onPage(p, 0);
        await press(p, back1, middle(p)[1], true);
        await onPage(p, 1);
        await press(p, forward, middle(p)[1], true);
        await onPage(p, 0);
        await back(p, true);
        assert.equal(await filed('Turned'), shelf);
        await p.reload();
        await toLibrary(p);
        assert.equal(await filed('Turned'), shelf, 'after a reload');
      }

      // Someone who mostly reads manga says so once. A file that states what it is still wins.
      await tab('Settings');
      const usual = p.getByLabel('Default for new comic files');
      assert.equal(await usual.inputValue(), 'comic');
      await usual.selectOption({ label: 'Manga' });
      await p.reload();
      await toLibrary(p);
      await tab('Settings');
      assert.equal(await usual.inputValue(), 'manga');
      await tab('Library');
      await added('Next', RIGHT, 'Manga');
      await added('Western', LEFT, 'Comics', 'No');
      assert.equal(await filed('Plain'), 'Manga');
    });
  },

  async 'pdf place'({ start, context }) {
    for (const device of [phone, desktop]) {
      // Check each device against its own server so an unsynced turn-back from
      // the previous browser cannot race and overwrite this reopen check.
      const url = await start();
      const touch = !!device.hasTouch;
      const p = await context(device);
      await shelf(p, url);
      await open(p, PDF);
      await zoomForScroll(p, touch);
      const top = () => p.locator('#pdf').evaluate((el) => el.scrollTop);
      for (const offset of [280, 900]) {
        await p.locator('#pdf').evaluate((el, y) => (el.scrollTop = y), offset);
        await until(() => stage(p), (s) => Number(s.fraction) > 0, 'the scroll position to register');
        const saved = await steady(async () => ({ top: await top(), ...(await stage(p)) }));
        assert(Math.abs(saved.top - offset) <= 1, JSON.stringify(saved));
        await back(p, touch);
        await open(p, PDF);
        const again = await steady(async () => ({ top: await top(), ...(await stage(p)) }));
        assert(Math.abs(again.top - offset) <= 1.5, `${again.top} instead of ${offset}`);
        assert(Math.abs(again.fraction - saved.fraction) < 0.002, JSON.stringify([saved, again]));
        assert.equal(again.page, saved.page);
        const fraction = await p
          .locator('#pdf')
          .evaluate((el) => el.scrollTop / (el.firstElementChild.offsetHeight - el.clientHeight));
        assert(Math.abs(fraction - again.fraction) < 0.002);
      }
      await controls(p, touch);
      await p.locator('.aa').click();
      await p.getByLabel('Smaller', { exact: true }).click();
      await p.locator('#pdf.fitted').waitFor();
      await p.locator('.panel header button').click();
      if (await p.locator('body.controls').count()) await press(p, ...middle(p), touch);
      // The outer 20 pixels belong to the hand holding the device.
      await p.locator('#pdf').evaluate((el) => (el.scrollTop = 0));
      await steady(top);
      const { width, height } = device.viewport;
      for (const x of [4, 19, width - 4, width - 19]) {
        await press(p, x, height / 2, touch);
        await p.waitForTimeout(400);
        assert.equal(await top(), 0, `a tap at ${x}`);
        assert.equal(await p.locator('.controls').count(), 0);
      }
      await press(p, width - 24, height / 2, touch);
      const next = await until(top, (y) => y > height / 2, 'the page to turn');
      assert(next > 0);
      await steady(top);
      await press(p, 24, height / 2, touch);
      await until(top, (y) => y === 0, 'the page to turn back');
      await p.context().close();
    }
  },

  async 'webtoon parts'({ start, context }) {
    const url = await start();
    for (const device of [phone, desktop]) {
      const touch = !!device.hasTouch;
      const p = await context(device);
      // Parts of very different heights, so counting parts cannot land in the right place.
      await p.goto(url + '/?local=1');
      await p
        .locator('input[type=file]')
        .first()
        .setInputFiles(await strip([1100, 2600, 700, 1900]));
      await p.locator('#stage[data-ready] .strip canvas').first().waitFor();
      const box = () =>
        p.locator('.strip').evaluate((el) => ({
          top: el.scrollTop,
          range: el.scrollHeight - el.clientHeight,
          width: el.firstElementChild.getBoundingClientRect().width,
        }));
      const { range, width } = await box();
      for (const [part, before] of [
        [2, 1100],
        [3, 3700],
        [4, 4400],
        [1, 0],
      ]) {
        await contents(p, touch);
        await p
          .locator('.toc button')
          .nth(part - 1)
          .click();
        const { top } = await steady(box);
        const start = Math.min(range, (before * width) / 400);
        assert(Math.abs(top - start) <= 1.5, `part ${part} at ${top}, begins at ${start}`);
        await p.locator('.controls .hud.top').waitFor();
      }
      await p.locator('.chip', { hasText: /^Back to \d+%$/ }).waitFor({ state: 'attached' });
    }
  },

  async 'epub worker delivery and lost chapters'({ start, context, browser }) {
    const p = await context(desktop);
    await p.addInitScript(() => {
      const post = ServiceWorker.prototype.postMessage;
      ServiceWorker.prototype.postMessage = function (message, ...rest) {
        if (message?.path?.startsWith('/render-epub/')) {
          top.sentBytes = Object.prototype.toString.call(message.bytes) === '[object ArrayBuffer]';
          // Acknowledge the upload but leave the requested address without an entry.
          if (top.delivery === 'missing') message.path = '/render-epub/' + crypto.randomUUID();
        }
        return post.call(this, message, ...rest);
      };
      // WebKit can receive the 200 headers but never finish loading the body.
      const src = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, 'src');
      Object.defineProperty(HTMLIFrameElement.prototype, 'src', {
        ...src,
        set(url) {
          if (top.delivery === 'stalled' && url.includes('/render-epub/'))
            this.addEventListener('load', (e) => e.stopImmediatePropagation(), { capture: true, once: true });
          return src.set.call(this, url);
        },
      });
    });
    await shelf(p, await start());
    await p.waitForFunction(() => !!navigator.serviceWorker.controller);
    for (const delivery of ['missing', 'stalled', 'normal']) {
      await p.evaluate((delivery) => {
        window.delivery = delivery;
        window.sentBytes = false;
      }, delivery);
      const [response] = await Promise.all([
        p.waitForResponse((r) => r.url().includes('/render-epub/')),
        open(p, EPUB),
      ]);
      assert.equal(response.status(), delivery === 'missing' ? 404 : 200);
      assert(await p.evaluate(() => window.sentBytes));
      const chapters = await book(p).evaluate(async () => {
        await window.readwanRenderer.whenPreloaded();
        return window.readwanRenderer.current.view.renderer.getContents().map(({ doc }) => ({
          title: doc.querySelector('h1')?.textContent,
          url: doc.URL,
          policy: doc.head.querySelector('meta[http-equiv="Content-Security-Policy"]')?.content,
          sandbox: doc.defaultView.frameElement.getAttribute('sandbox'),
        }));
      });
      assert.deepEqual(chapters.map((c) => c.title), ['Cetology', 'Notes']);
      for (const chapter of chapters) {
        assert(delivery === 'normal' ? chapter.url.includes('/render-epub/') : chapter.url.startsWith('blob:'));
        assert.equal(chapter.policy, PUBLICATION_CSP);
        assert.equal(chapter.sandbox, browser === webkit ? 'allow-same-origin allow-scripts' : 'allow-same-origin');
      }
      if (delivery === 'normal') {
        assert.equal(chapters[0].url, response.url());
        assert.equal(response.headers()['content-security-policy'], PUBLICATION_CSP + "; frame-ancestors 'self'");
      }
      await back(p);
    }
  },

  async 'epub pages'({ start, context }) {
    const url = await start();
    for (const [i, device] of [phone, desktop].entries()) {
      const touch = !!device.hasTouch;
      const p = await context(device);
      await shelf(p, url);
      await open(p, EPUB);
      const label = () =>
        p
          .locator('.scrub-label')
          .evaluate((el) => [el.firstElementChild, el.lastElementChild].map((e) => e.textContent));
      const next = () => book(p).evaluate(() => window.readwanRenderer.current.view.next());
      // The second device resumes at the end, where the first one stopped.
      const start = await label();
      if (i) {
        assert.match(start[0], /^Page \d+ of \d+/);
        assert.match(start[1], /100%$/);
      } else {
        assert.match(start[0], /^Page 1 of \d+ · Cetology$/);
        assert.match(start[1], /0%$/);
      }
      if (!i) {
        await next();
        await until(
          () => stage(p),
          (s) => +s.fraction > 0,
          'the page to turn',
        );
      }
      await contents(p, touch);
      await p.locator('#restart').click();
      await until(
        label,
        ([page, left]) => /^Page 1 of \d+ · Cetology$/.test(page) && /0%$/.test(left),
        'the first page',
      );
      await p.locator('.panel').waitFor({ state: 'hidden' });
      await steady(label);
      await back(p, touch);
      await p.locator('nav').getByText('Reading', { exact: true }).click();
      const row = p.locator('.now').locator('article, li').filter({ hasText: EPUB });
      assert.match(await row.textContent(), /0% read|Page 1 of \d+/);
      assert.doesNotMatch(await row.textContent(), /[1-9]\d*% read/);

      // From the first page, across the chapter boundary, to the last.
      await open(p, EPUB);
      const seen = [];
      const chapters = new Set();
      for (let turn = 0; turn < 60; turn++) {
        const [page] = await steady(label);
        seen.push(Number(page.match(/^Page (\d+) of \d+/)?.[1]));
        chapters.add(
          await book(p).evaluate(() => window.readwanRenderer.current.view.renderer.getContents()[0].index),
        );
        if (+(await stage(p)).fraction === 1) break;
        await next();
      }
      assert.equal(seen[0], 1);
      assert.equal(chapters.size, 2, 'Cetology and Notes');
      assert(
        // Every screen has a number of its own, one after the other.
        seen.every((n, i) => !i || n === seen[i - 1] + 1),
        seen.join(' '),
      );
      assert(seen.at(-1) > 1, seen.join(' '));
      assert.match((await label())[1], /100%$/);
    }
  },

  async 'shelf and sandbox'({ start, context, browser }) {
    const url = await start({ args: ['--kobo-enabled'] });
    const p = await context(phone);
    await shelf(p, url);
    const caps = await p.evaluate(async () => (await fetch('/api/capabilities')).json());
    assert.equal(caps.koboSyncEnabled, false);
    const cover = p.locator('.shelf li').filter({ hasText: WEBTOON }).locator('.cover');
    await cover.locator('img').waitFor();
    const { width, height } = await cover.boundingBox();
    assert(Math.abs(width / height - 2 / 3) < 0.02, `${width} by ${height}`);
    await p.locator('nav').getByText('Account', { exact: true }).click();
    await p.getByText('Connect an e-reader or app').click();
    assert.equal(await p.locator('[data-key=kobo]').count(), 0);
    const account = await p.locator('[data-key=back]').boundingBox(),
      choices = await p.locator('.card').boundingBox();
    assert(choices.y - account.y - account.height >= 16);
    await p.locator('nav').getByText('Reading', { exact: true }).click();
    await open(p, MANGA);
    await controls(p, true);
    assert.match(await p.locator('.scrub-label span').first().textContent(), /^Page 1 of \d+$/);
    assert.equal(await p.locator('.scrub-label span').last().textContent(), '0%');
    await back(p, true);
    // Only WebKit needs the looser frame. Scripts stay off in both through the content policy.
    await open(p, EPUB);
    const tokens = await book(p).evaluate(() =>
      window.readwanRenderer.current.view.renderer
        .getContents()[0]
        .doc.defaultView.frameElement.getAttribute('sandbox'),
    );
    assert.equal(tokens, browser === webkit ? 'allow-same-origin allow-scripts' : 'allow-same-origin');
    await back(p, true);
    await p.evaluate(() => navigator.serviceWorker.ready.then(() => true));
    await p.evaluate(() => {
      document.body.dataset.offline = 'true';
      window.dispatchEvent(new Event('offline'));
    });
    await p.locator('.stamp').waitFor();
    const mark = await p.locator('.masthead h1').boundingBox(),
      stamp = await p.locator('.stamp').boundingBox();
    assert(stamp.x - mark.x - mark.width >= 12, 'space between the name and the Offline label');
    assert(mark.height < 45 && stamp.height < 45, 'each on one line, beside a long button');
  },
};

/** A book with what a publisher adds: shared and imported styles, a scrambled font, a picture. */
async function styledBook() {
  const { zipSync } = await import('fflate');
  const id = 'urn:uuid:12345678-1234-1234-1234-123456789abc';
  const folder = '../design-system/fonts/';
  const font = Uint8Array.from(readFileSync(folder + 'atkinson-400-normal.woff2'));
  const key = createHash('sha1').update(id).digest();
  for (let i = 0; i < 1040; i++) font[i] ^= key[i % key.length];
  const page = (name, body) =>
    `<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><head><title>${name}</title><link rel="stylesheet" href="style.css"/><script>parent.ran = 1</script></head><body>${body}</body></html>`;
  const chapter = (n) =>
    page(
      'Part ' + n,
      `<h1>Part ${n}</h1><p>Words &lt;b&gt;as they are&lt;/b&gt; <a epub:type="noteref" href="two.xhtml#n">1</a></p><a id="empty"/><p>After <img src="art.jpg" alt="Art" onload="parent.ran = 1"/></p>`,
    );
  const files = {
    mimetype: 'application/epub+zip',
    'META-INF/container.xml':
      '<container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="book.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
    'META-INF/encryption.xml':
      '<encryption xmlns="urn:oasis:names:tc:opendocument:xmlns:container" xmlns:enc="http://www.w3.org/2001/04/xmlenc#"><enc:EncryptedData><enc:EncryptionMethod Algorithm="http://www.idpf.org/2008/embedding"/><enc:CipherData><enc:CipherReference URI="odd.woff2"/></enc:CipherData></enc:EncryptedData></encryption>',
    'book.opf': `<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>Styled</dc:title><dc:identifier id="id">${id}</dc:identifier><dc:language>en</dc:language></metadata><manifest><item id="nav" properties="nav" href="nav.xhtml" media-type="application/xhtml+xml"/><item id="one" href="one.xhtml" media-type="application/xhtml+xml"/><item id="two" href="two.xhtml" media-type="application/xhtml+xml"/><item id="three" href="three.xhtml" media-type="application/xhtml+xml"/><item id="css" href="style.css" media-type="text/css"/><item id="more" href="more.css" media-type="text/css"/><item id="font" href="odd.woff2" media-type="font/woff2"/><item id="art" href="art.jpg" media-type="image/jpeg"/></manifest><spine><itemref idref="one"/><itemref idref="two"/><itemref idref="three"/></spine></package>`,
    'nav.xhtml': page('Contents', '<nav epub:type="toc"><ol><li><a href="one.xhtml">One</a></li></ol></nav>'),
    'one.xhtml': chapter(1),
    'two.xhtml': chapter(2),
    'three.xhtml': chapter(3),
    'style.css':
      '@import url("more.css"); @font-face{font-family:Odd;src:url(odd.woff2)} h1{font-family:Odd!important}',
    'more.css': 'h1{letter-spacing:7px}',
    'odd.woff2': font,
    'art.jpg': readFileSync('../design-system/art/covers/moby-dick.jpg'),
  };
  const zipped = Object.fromEntries(Object.entries(files).map(([name, data]) => [name, Buffer.from(data)]));
  return {
    name: 'Styled.epub',
    mimeType: 'application/epub+zip',
    buffer: Buffer.from(zipSync(zipped, { level: 0 })),
  };
}
/** The connection goes away in the middle of a book, and the rest of it looks the same. */
async function lostWhileReading({ start, context }, temporary) {
  const p = await context(phone, { temporary });
  await p.goto((await start()) + '/?local=1');
  const looks = () =>
    book(p).evaluate(async () => {
      const [{ doc, index }] = window.readwanRenderer.current.view.renderer.getContents();
      // The reader's own typeface wins, so nothing on the page asks for this one.
      const face = [...doc.fonts].find((face) => face.family.includes('Odd'));
      await face?.load().catch(() => {});
      const [art] = doc.images;
      return {
        index,
        words: doc.querySelector('p').textContent,
        spacing: getComputedStyle(doc.querySelector('h1')).letterSpacing,
        font: face?.status,
        art: art.complete && art.naturalWidth > 0,
        note: doc.querySelector('a').getAttributeNS('http://www.idpf.org/2007/ops', 'type'),
        // An empty anchor stays empty. Read as HTML it would swallow the rest of the page.
        anchor: doc.getElementById('empty').childNodes.length,
        scripts: doc.scripts.length + Number('ran' in window),
      };
    });
  const right = (index) => ({
    index,
    words: 'Words <b>as they are</b> 1',
    spacing: '7px',
    font: 'loaded',
    art: true,
    note: 'noteref',
    anchor: 0,
    scripts: 0,
  });
  const at = async (index, what) => {
    let last;
    await until(
      async () => JSON.stringify((last = await looks().catch((e) => e.message))),
      (now) => now === JSON.stringify(right(index)),
      what,
    ).catch(() => assert.deepEqual(last, right(index), what));
  };
  const go = (index) => book(p).evaluate((_, index) => window.readwanRenderer.current.view.goTo(index), index);
  await add(p, await styledBook(), () => at(0, 'the first part'));
  await p.context().setOffline(true);
  // The second part may have been made ready before. The third was not.
  for (const index of [1, 2, 0]) {
    await go(index);
    await at(index, `part ${index + 1} without a connection`);
  }
  await go(2);
  // The middle of this page has a picture.
  await p.locator('.reveal').evaluate((el) => el.click());
  await back(p, true);
  await open(p, 'Styled');
  await at(2, 'the book opened again');
  await p.context().setOffline(false);
  for (const index of [1, 0]) {
    await go(index);
    await at(index, `part ${index + 1} with the connection back`);
  }
}

/** A phone starts guided. Larger screens can choose the same detected panels. */
async function foundPanels({ start, context }, device) {
  const answers = {};
  const url = await start({ answers });
  const p = await context(device);
  const { hasTouch: touch, viewport } = device;
  const { next, prev } = sides(COMIC, viewport);
  const at = (want) =>
    until(
      () => stage(p),
      (now) => Object.entries(want).every(([key, value]) => now[key] === value),
      JSON.stringify(want),
    );
  const chips = () => p.locator('.turns .chip').count();
  const look = async () => {
    await controls(p, touch);
    await p.locator('.aa').click();
    await p.locator('.swatches').waitFor();
  };
  const swap = async (on) => {
    await controls(p, touch);
    await p.locator('#guided').click();
    await p.locator(`#guided[aria-checked=${on}]`).waitFor({ state: 'attached' });
  };
  const close = () => p.locator('.panel header button').click();

  await shelf(p, url);
  // A cover is often one picture, with no panels to go through.
  const id = await p.evaluate(
    async (title) =>
      (await (await fetch('/api/library')).json()).items.find((b) => b.title === title).editionId,
    COMIC,
  );
  let found = 0;
  answers[`/api/editions/${id}/manifest`] = (status, body) => {
    const json = JSON.parse(body);
    const [cover] = json.chapters[0].pages;
    found = cover.panels.length;
    delete cover.panels;
    return [status, JSON.stringify(json)];
  };
  await open(p, COMIC);
  assert(found > 1, 'the server found panels of its own');
  await at({ guided: String(viewport.width < 700), page: '0', panel: 'null' });
  assert.equal(await chips(), 0);
  await press(p, ...next, touch);
  if (viewport.width >= 700) {
    await at({ guided: 'false', page: '1', panel: 'null' });
    await swap(true);
    await press(p, ...middle(p), touch);
    await p.locator('.controls').waitFor({ state: 'detached' });
  }
  await at({ guided: 'true', page: '1', panel: '0' });
  const first = await steady(() => picture(p));
  await press(p, ...next, touch);
  await at({ page: '1', panel: '1' });
  const second = await steady(() => picture(p));
  assert(apartBy(first, second) > 4, 'the next panel looks different');

  // Another theme is not another place.
  await look();
  assert.equal(await p.locator('#spread').count(), 0);
  for (const theme of ['oled-dark', 'paper']) {
    await p.locator(`.swatches [value=${theme}]`).click();
    await p.locator(`.swatches [value=${theme}][aria-pressed=true]`).waitFor();
    await at({ guided: 'true', page: '1', panel: '1' });
  }
  await close();
  await shows(p, second, 'the same panel in another theme and back, ' + viewport.width);

  // What was chosen is kept.
  await swap(false);
  await at({ guided: 'false', page: '1', panel: 'null' });
  await look();
  // Two pages side by side is only a question for whole pages, where there is room.
  assert.equal(await p.locator('#spread').count(), viewport.width === phone.viewport.width ? 0 : 1);
  await close();
  await back(p, touch);
  await open(p, COMIC);
  await at({ guided: 'false', page: '1', panel: 'null' });
  await press(p, ...prev, touch);
  await at({ page: '0' });
  await press(p, ...next, touch);
  await at({ page: '1' });
  assert.equal(await chips(), 0);
  await back(p, touch);
  await open(p, COMIC);
  await swap(true);
  await at({ guided: 'true', page: '1', panel: '0' });
  await shows(p, first, 'the first panel again, ' + viewport.width);
}

for (const [name, device] of Object.entries({ phone, tablet, desktop }))
  walks[`panels from the server, ${name}`] = (tools) => foundPanels(tools, device);
for (const window of ['private', 'ordinary'])
  walks[`lost while reading, ${window} window`] = (tools) => lostWhileReading(tools, window === 'private');
for (const title of Object.keys(readings))
  for (const window of ['private', 'ordinary'])
    walks[`saved offline, ${window} window, ${title}`] = (tools) =>
      savedThenOffline(tools, title, window === 'private');

/**
 * Stands in front of a server and changes some of its answers. Playwright can do that too, but in
 * WebKit it does not see the requests of a page that has a service worker.
 */
async function between(url, answers, proxies) {
  const proxy = createServer((req, res) => {
    const refuse = (status) =>
      res.writeHead(status, { 'Content-Type': 'text/html' }).end('<h1>' + status + ' Bad Gateway</h1>');
    if (answers.down) return refuse(answers.down);
    const path = req.url.split('?')[0];
    if (answers.hold?.(path)) return;
    const change = answers[path] ?? (path.endsWith('/file') ? answers.file : undefined);
    const headers = { ...req.headers, ...(change && { 'accept-encoding': 'identity' }) };
    const onward = request(url + req.url, { method: req.method, headers }, async (reply) => {
      if (!change) {
        res.writeHead(reply.statusCode, reply.rawHeaders);
        return reply.pipe(res);
      }
      const [status, body] = change(reply.statusCode, Buffer.concat(await reply.toArray()).toString());
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }).end(body);
    });
    onward.on('error', () => refuse(502));
    req.pipe(onward);
  });
  proxies.push(proxy);
  await once(proxy.listen(0, '127.0.0.1'), 'listening');
  return 'http://127.0.0.1:' + proxy.address().port;
}

async function strip(heights, name = 'Parts.cbz', info = '') {
  const { zipSync } = await import('fflate');
  const pages = {};
  for (const [i, height] of heights.entries())
    pages[`${i + 1}.jpg`] = await sharp({
      create: { width: 400, height, channels: 3, background: { r: 60 * i, g: 120, b: 200 - 40 * i } },
    })
      .jpeg()
      .toBuffer();
  if (info) pages['ComicInfo.xml'] = Buffer.from(`<ComicInfo><Manga>${info}</Manga></ComicInfo>`);
  return {
    name,
    mimeType: 'application/zip',
    buffer: Buffer.from(zipSync(pages, { level: 0 })),
  };
}

// --- Running them ------------------------------------------------------------

async function walk(browser, name) {
  const id = `${browser.name()} ${name}`,
    slug = id.replaceAll(/\W+/g, '-');
  const contexts = [],
    windows = [],
    servers = [],
    proxies = [],
    errors = [];
  const start = async ({ data, library, password, answers, args = [], env = {} } = {}) => {
    if (!data) cpSync(join(temp, 'data'), (data = join(temp, `${slug}-${servers.length}`)), { recursive: true });
    const { child, url } = await serve(
      [
        '--bind',
        '127.0.0.1:0',
        '--data-dir',
        data,
        '--library-dir',
        library ?? join(temp, 'library'),
        ...args,
      ],
      password ? { ...env, READWAN_PASSWORD: password } : env,
    );
    servers.push(child);
    return answers ? between(url, answers, proxies) : url;
  };
  /** A second address for a server, with answers of its own. */
  start.through = (url, answers) => between(url, answers, proxies);
  const halt = () => stop(servers.at(-1));
  const context = async (device, { temporary = false } = {}) => {
    let c;
    if (temporary) {
      const window = await browser.launch();
      windows.push(window);
      c = await window.newContext(device);
    } else
      c = await browser.launchPersistentContext(join(temp, `${slug}-profile-${contexts.length}`), {
        ...device,
        headless: true,
      });
    contexts.push(c);
    return prepared(c.pages()[0] ?? (await c.newPage()));
  };
  const prepared = (p) => {
    p.setDefaultTimeout(45000);
    p.on('pageerror', (e) => errors.push(e.message));
    return p;
  };
  /** One more tab in the window of a page. */
  context.another = async (p) => prepared(await p.context().newPage());
  const began = Date.now();
  try {
    await walks[name]({ start, context, browser, halt });
    assert.deepEqual(errors, []);
    console.log(`PASS ${id} (${Math.round((Date.now() - began) / 1000)}s)`);
    return true;
  } catch (e) {
    console.log(`FAIL ${id}`, e, errors);
    const p = contexts.at(-1)?.pages()[0];
    const shot = join(process.env.READWAN_E2E_LOG_DIR ?? tmpdir(), slug + '.png');
    await p?.screenshot({ path: shot }).then(
      () => console.log(shot),
      () => {},
    );
    return false;
  } finally {
    await Promise.all(contexts.map((c) => c.close()));
    await Promise.all(windows.map((w) => w.close()));
    for (const proxy of proxies) proxy.close().closeAllConnections();
    await Promise.all(servers.map(stop));
  }
}
try {
  if (!existsSync(bin) || !process.env.READWAN_BUILT) build();
  await fill(join(temp, 'library'), join(temp, 'data'));
  const wanted = new RegExp(process.argv[2] ?? '');
  const queue = [chromium, webkit].flatMap((browser) =>
    Object.keys(walks)
      .filter((name) => wanted.test(`${browser.name()} ${name}`))
      .map((name) => [browser, name]),
  );
  assert(queue.length, 'No walk matches ' + wanted);
  const results = [];
  await Promise.all(
    Array.from({ length: Number(process.env.READWAN_E2E_WORKERS ?? 4) }, async () => {
      while (queue.length) results.push(await walk(...queue.shift()));
    }),
  );
  console.log(`${results.filter(Boolean).length} of ${results.length} walks passed`);
  if (results.includes(false)) process.exitCode = 1;
} finally {
  rmSync(temp, { recursive: true, force: true });
}
