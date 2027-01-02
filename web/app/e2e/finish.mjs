// One check for each promise of the front door and of the reader, on a library made of answers and on
// the samples. Nothing here needs a server. `node e2e/finish.mjs [browser] [name]` runs a part of it.
import { host, answer, library, book, work, unit, SEA } from './stand-in.mjs';
import { toLibrary } from './harness.mjs';
import { check } from './check.mjs';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';
import { PDFDocument, StandardFonts } from 'pdf-lib';
import { strToU8, zipSync } from 'fflate';

const SIZES = { phone: [390, 844], tablet: [768, 1024], desktop: [1280, 820] };
const WAIT = Number(process.env.READWAN_E2E_WAIT ?? 24000);
const shots = process.env.READWAN_SCREENSHOT_DIR;
const site = await host();

/* ---------- books made for this ---------- */

const PARAGRAPHS = [
  'The harbour lay quiet under a thin winter fog, and nobody on the quay had yet lit a lamp. ',
  'Along the wall the fishermen mended their nets with extraordinary patience, counting every knot. ',
  'A notwithstanding wind came round the lighthouse and carried the smell of tar across the water. ',
];
const page = (body, title) =>
  `<?xml version="1.0" encoding="utf-8"?><html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><head><title>${title}</title></head><body>${body}</body></html>`;
/** Three chapters, each many screens long, with a note in the first. */
function novel() {
  const chapters = [1, 2, 3].map((n) => [
    `c${n}.xhtml`,
    page(
      `<h1>Chapter ${n}</h1>${Array.from({ length: 30 }, (_, i) => `<p>${n === 1 && i === 1 ? 'The keeper wrote it down.<a epub:type="noteref" href="notes.xhtml#n1"><sup>1</sup></a> ' : ''}Part ${n}.${i}. ${PARAGRAPHS.join('')}</p>`).join('')}`,
      'Chapter ' + n,
    ),
  ]);
  const files = {
    mimetype: 'application/epub+zip',
    'META-INF/container.xml':
      '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="book.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
    'book.opf': `<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="id"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="id">finish</dc:identifier><dc:title>The Keeper</dc:title><dc:language>en</dc:language><meta property="dcterms:modified">2026-01-01T00:00:00Z</meta></metadata><manifest><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/><item id="notes" href="notes.xhtml" media-type="application/xhtml+xml"/>${chapters.map(([file], i) => `<item id="c${i}" href="${file}" media-type="application/xhtml+xml"/>`).join('')}</manifest><spine>${chapters.map((_, i) => `<itemref idref="c${i}"/>`).join('')}<itemref idref="notes" linear="no"/></spine></package>`,
    'nav.xhtml': page(
      `<nav epub:type="toc"><ol>${chapters.map(([file], i) => `<li><a href="${file}">Chapter ${i + 1}</a></li>`).join('')}</ol></nav>`,
      'Contents',
    ),
    'notes.xhtml': page(
      '<aside epub:type="footnote" id="n1"><p>He kept the first of these books for forty years. <a href="c1.xhtml">↩</a></p></aside>',
      'Notes',
    ),
    ...Object.fromEntries(chapters),
  };
  const packed = zipSync(
    Object.fromEntries(Object.entries(files).map(([name, text]) => [name, strToU8(text)])),
  );
  return { name: 'The Keeper.epub', mimeType: 'application/epub+zip', buffer: Buffer.from(packed) };
}
/** A paper with notices in front of its first chapter, and no outline. */
async function paper() {
  const file = await PDFDocument.create();
  const font = await file.embedFont(StandardFonts.TimesRoman);
  const add = (lines) => {
    const sheet = file.addPage([420, 620]);
    lines.forEach((line, i) => sheet.drawText(line, { x: 40, y: 560 - i * 20, size: 12, font }));
  };
  add(['On Tides']);
  add(['The Project Gutenberg eBook of On Tides', 'Copyright 1914. All rights reserved.']);
  add(['Contents', 'I. The moon', 'II. The shore']);
  for (let n = 1; n < 6; n++)
    add([
      'Chapter ' + n,
      ...Array.from({ length: 20 }, () => 'The moon draws the water after it, twice in every day and night.'),
    ]);
  return { name: 'On Tides.pdf', mimeType: 'application/pdf', buffer: Buffer.from(await file.save()) };
}

/* ---------- moving around ---------- */

const text = (locator) => locator.innerText().then((words) => words.replace(/\s+/g, ' ').trim());
const tab = (p, name) => p.locator('nav').getByText(name, { exact: true }).click();
const epub = (p) => p.frames().find((f) => f.url() === 'about:srcdoc');
const box = (locator) => locator.boundingBox();
async function until(read, what, seconds = 15) {
  let last;
  for (const end = Date.now() + seconds * 1000; Date.now() < end;) {
    if ((last = await read())) return last;
    await new Promise((resolve) => setTimeout(resolve, 60));
  }
  throw Error('Timed out: ' + what);
}
async function controls(p) {
  if (!(await p.locator('body.controls').count())) {
    if (epub(p)) await p.getByRole('button', { name: 'Show controls' }).evaluate((el) => el.click());
    else {
      const { width, height } = p.viewportSize();
      await p.mouse.click(width / 2, height / 2);
    }
  }
  await p.locator('.controls .hud.top').waitFor();
}
async function rest(p) {
  if (await p.locator('body.controls').count())
    if (epub(p)) await p.getByRole('button', { name: /controls$/ }).evaluate((el) => el.click());
    else {
      const { width, height } = p.viewportSize();
      await p.mouse.click(width / 2, height / 2);
    }
  await p.waitForFunction(() => !document.body.matches('.controls'));
}
/** The book is open, and the controls that came with it have left by themselves. */
async function settled(p) {
  await p.locator('#stage[data-ready]').waitFor();
  await p.locator('.hud.top').waitFor({ state: 'attached' });
  await p.waitForFunction(() => !document.body.matches('.controls'));
}
async function demo(p, title) {
  await p.goto(site.origin + '/?demo=1');
  await toLibrary(p);
  await p.locator('.shelf strong').getByText(title, { exact: true }).first().click();
  await settled(p);
}
async function local(p, file) {
  await p.goto(site.origin + '/?local=1');
  await tab(p, 'Library');
  await p.locator('input[type=file]').first().setInputFiles(file);
  await settled(p);
}
const folio = (p) => p.locator('.folio').textContent();
const pageOf = async (p) => Number((await folio(p)).match(/^(\d+) of \d+$/)?.[1]);

/* ---------- the checks ---------- */

const at = (fraction, completed = false) => ({
  resumeLocator: { canonical: 'p:2', fraction },
  completed,
  updatedAt: Date.now(),
});
const checks = {
  async 'reader Back returns to Library after Find and the Reading title reopens the book'({ visit }) {
    const p = await visit('phone', library(), '/#find');
    await p.locator('.finder input').waitFor();
    await tab(p, 'Library');
    await p.locator('nav [href="#library"][aria-current=page]').waitFor();
    await p.locator('input[type=file]').first().setInputFiles(novel());
    await p.locator('#stage[data-ready] iframe').waitFor();
    await p.evaluate(() => history.back());
    await p.locator('.shelf [data-book]').first().waitFor();
    assert.equal(new URL(p.url()).hash, '#library');
    await tab(p, 'Find');
    await p.locator('.finder input').waitFor();
    await tab(p, 'Library');
    await p.locator('.shelf [data-book]').first().tap();
    await p.locator('#stage[data-ready] iframe').waitFor();
    await p.evaluate(() => history.back());
    await p.locator('nav [href="#library"][aria-current=page]').waitFor();
    assert.equal(new URL(p.url()).hash, '#library');
    await p.goBack();
    await p.locator('.finder input').waitFor();
    assert.equal(new URL(p.url()).hash, '#find');
    await tab(p, 'Reading');
    const title = p.locator('.hero h2').getByRole('link', { name: 'The Keeper' });
    await title.tap();
    await p.locator('#stage[data-ready] iframe').waitFor();
    await p.goBack();
    await title.waitFor();
    assert.equal(new URL(p.url()).hash, '#reading');
  },

  async 'offline unsaved books explain how to open them from Reading and Library'({ visit }) {
    const p = await visit('phone', library({ books: [
      book('saved', 'Harbour Cat', 'manga', { storage: 'opfs', progress: at(0.3) }),
      book('remote', 'Low Orbit', 'comic'),
    ] }));
    await p.context().setOffline(true);
    await p.locator('.stamp').getByText('Offline').waitFor();
    for (const [id, selector] of [['reading', '.also'], ['library', '.shelf']]) {
      if (id === 'library') await tab(p, 'Library');
      await p.locator(selector + ' [data-book="remote"]').tap();
      await p.getByText('Connect to open this book.', { exact: true }).waitFor();
      assert.equal(new URL(p.url()).hash, '#' + id);
      assert.equal(await p.locator('#stage').count(), 0);
    }
  },

  async 'On the way returns to its tab and dismisses only stopped requests on this device'({ visit }) {
    const requests = ['cancelled', 'failed', 'ready', 'queued'].map((stageCode) => ({
      id: stageCode, title: 'Book ' + stageCode, workId: stageCode, formatFamily: 'book',
      stage: stageCode, stageCode, updatedAt: Date.now(), canCancel: stageCode === 'queued',
    }));
    const world = library({ requests, books: [book('on-shelf', 'Low Orbit', 'comic')] });
    const p = await visit('phone', world);
    for (const [name, control] of [
      ['Find', '[data-key=requests]'], ['Reading', '#coming [data-key=requests]'],
      ['Library', '[data-requests]'], ['Account', '[data-key=arrivals]'],
    ]) {
      await tab(p, name);
      await p.locator(control).first().tap();
      const back = p.locator('.return');
      await p.locator('#requests h4').filter({ hasText: 'Book queued' }).waitFor();
      assert.equal(await text(back), name);
      if (name === 'Find') {
        for (const id of ['cancelled', 'failed']) await p.locator('[data-key="dismiss ' + id + '"]').tap();
        await p.reload();
        await p.locator('#requests h4').filter({ hasText: 'Book ready' }).waitFor();
      }
      assert.deepEqual((await p.locator('#requests h4').allTextContents()).sort(), ['Book queued', 'Book ready']);
      assert.equal(await p.locator('[data-key^="dismiss "]').count(), 0);
      await back.tap();
      await p.locator('#requests').waitFor({ state: 'detached' });
      assert.equal(new URL(p.url()).hash, '#' + name.toLowerCase());
    }
    assert(!world.calls.some(({ call }) => call.startsWith('DELETE ')));
  },

  async 'each tab has a job of its own'({ visit }) {
    const world = library({
      books: [
        book('b1', 'Harbour Cat', 'manga', { art: 'harbour-cat', progress: at(0.3) }),
        book('b2', 'Walden', 'epub', { art: 'walden' }),
        book('b3', 'Low Orbit', 'comic', { art: 'low-orbit' }),
      ],
      works: SEA,
    });
    const p = await visit('phone', world);
    await p.locator('.hero').waitFor();
    assert.equal(await p.locator('.shelf').count(), 0, 'the whole shelf is not under Reading');
    assert.deepEqual(await p.locator('nav .tab span:not(.sr)').allTextContents(), [
      'Reading',
      'Library',
      'Find',
      'Account',
    ]);
    await check(p);
    await toLibrary(p);
    assert.equal(await p.locator('.shelf li').count(), 3);
    await tab(p, 'Find');
    await p.locator('.finder input').waitFor();
    assert.equal(await p.locator('.finder button.button').count(), 0, 'there is no Search button');
    // Without anything to look in, there is no tab for it.
    const plain = await visit('phone', undefined, '/?demo=1');
    await plain.locator('nav').waitFor();
    assert.deepEqual(await plain.locator('nav .tab span:not(.sr)').allTextContents(), [
      'Reading',
      'Library',
      'Settings',
    ]);
  },

  async 'an empty shelf says where to begin'({ visit }) {
    const p = await visit('phone', library());
    await p.getByRole('button', { name: 'Find books' }).waitFor();
    await p.locator('input[type=file]').first().waitFor({ state: 'attached' });
    await check(p);
  },

  async 'a file chosen while the shelf is drawn again still opens'({ visit }) {
    const p = await visit('phone', undefined, '/?local=1');
    await tab(p, 'Library');
    await p.locator('.empty input[type=file]').waitFor({ state: 'attached' });
    const input = await p.locator('input[type=file]').first().elementHandle();
    await tab(p, 'Reading');
    await until(() => input.evaluate((el) => !el.isConnected), 'the shelf to be drawn again');
    await input.setInputFiles(novel());
    await p.locator('#stage[data-ready]').waitFor();
  },

  async 'found titles keep the order of the server'({ visit }) {
    const world = library({ works: SEA });
    const p = await visit('phone', world);
    await tab(p, 'Find');
    await p.locator('.finder input').fill('sea');
    await p.locator('#found[aria-busy=false] .catalog-grid li').first().waitFor();
    const { query } = world.calls.find(({ call }) => call === 'GET discover');
    assert.equal(query.lang, 'en');
    const titles = await p.locator('#found h3').allTextContents();
    // Duplicate rows with the same server workKey merge in place, keeping server rank order.
    const once = SEA.filter(({ title }) => title !== 'Moby Dick');
    assert.deepEqual(
      titles,
      once.map(({ title }) => title),
    );
    const cards = await p
      .locator('#found li')
      .evaluateAll((all) => all.slice(0, 3).map((li) => Math.round(li.getBoundingClientRect().top)));
    assert.equal(new Set(cards).size, 1, 'three in a row');
    // A long title ends after two lines, so rows stay even.
    const lines = await p
      .locator('#found h3')
      .evaluateAll((all) =>
        all.map((el) => el.offsetHeight / parseFloat(getComputedStyle(el.firstChild).lineHeight)),
      );
    assert(Math.max(...lines) < 2.2, lines.join());
    // One line under each title. Measure labels separately from the typeset jackets.
    const second = await p
      .locator('#found .by')
      .evaluateAll((all) => all.map((el) => [el.getClientRects().length, el.getBoundingClientRect().height]));
    assert.equal(new Set(second.map(([, height]) => Math.round(height))).size, 1, 'one even line');
    const least = await p
      .locator('#found')
      .evaluate((root) =>
        Math.min(
          ...[...root.querySelectorAll('*:not(.plate, .plate *)')]
            .filter((el) => [...el.childNodes].some((n) => n.nodeType === 3 && n.nodeValue.trim()))
            .map((el) => parseFloat(getComputedStyle(el).fontSize)),
        ),
      );
    assert(Number.isFinite(least) && least >= 11, `${least}px`);
    const jackets = await p.locator('#found .plate').evaluateAll((plates) =>
      plates.map((plate) => {
        const { width, height } = plate.getBoundingClientRect();
        return { width, height };
      }),
    );
    assert.equal(jackets.length, titles.length);
    for (const { width, height } of jackets)
      assert(width > 0 && Math.abs(height - width * 1.5) < 1, `fallback cover ${width} x ${height}`);
    for (const [family, many] of [
      ['', 11],
      ['book', 4],
      ['manga', 3],
      ['webtoon', 1],
      ['comic', 3],
    ])
      assert.match(
        await p.locator(`.filters button[value="${family}"]`).textContent(),
        new RegExp(` ${many}$`),
      );
    await check(p);
  },

  async 'catalogues without downloads explain the missing action and credit each source once'({ visit }) {
    const sources = Array.from({ length: 16 }, (_, i) => ({ name: 'Open Library', url: 'https://openlibrary.org/works/' + i }));
    const title = work('whale', 'Moby-Dick', 'book', { creators: ['Herman Melville'], sources, partial: true });
    const p = await visit('phone', library({ works: [title], caps: { acquireEnabled: false } }));
    await tab(p, 'Find');
    await p.locator('.finder input').fill('moby');
    await p.locator('#found .plate').waitFor();
    assert.match(await p.locator('#found .plate').textContent(), /Moby-Dick.*Herman Melville/);
    await p.locator('#found h3 button').click();
    await p.locator('dialog').getByText('Connect a download source on the server to get books from Find.').waitFor();
    const links = p.locator('dialog footer .credits a');
    assert.deepEqual(await links.allTextContents(), ['Open Library']);
    assert.equal(await links.first().getAttribute('href'), sources[0].url);
    await p.locator('dialog .partial').getByText('Some details could not be loaded.').waitFor();
    assert.equal(await p.locator('dialog [data-key=ask]').count(), 0);
  },

  async 'partial details keep the search credit, cover and Add action'({ visit }) {
    const card = work('novel', 'Moby-Dick', 'book', {
      creators: ['Herman Melville'], art: 'moby-dick', workId: null,
    });
    const world = library({
      works: [card],
      details: { 'k-novel': work('novel', card.title, 'book', { partial: true }) },
    });
    const p = await visit('phone', world);
    await tab(p, 'Find');
    await p.locator('.finder input').fill('moby');
    await p.locator('#found h3 button').click();
    await p.locator('dialog.work .partial').waitFor();
    await p.locator('dialog.work .by').getByText('Herman Melville').waitFor();
    await p.locator('dialog.work .bookplate img').waitFor();
    await p.locator('dialog.work').getByRole('button', { name: 'Add to library' }).click();
    await until(() => world.requests.length, 'request created');
    assert.equal(world.requests[0].workId, 'w-novel');
  },

  async 'mobile installation is available in Account after an unobstructed launch'({ visit }) {
    const p = await visit('phone', library(), '/', undefined, {
      userAgent: 'Mozilla/5.0 (iPhone) Version/18.1 Mobile/15E148 Safari/604.1',
    });
    assert.equal(await p.locator('.install-gate').count(), 0);
    await tab(p, 'Account');
    await p.locator('[data-key=install]').click();
    await p.locator('dialog.install-gate[open]').waitFor();
    await p.locator('.install-later').click();
    await p.locator('.install-gate').waitFor({ state: 'detached' });
  },

  async 'Find shows the publication day in a volume row'({ visit }) {
    const comic = work('series', 'Low Orbit', 'comic', { unitCount: 1 });
    const p = await visit('phone', library({
      works: [comic],
      details: { 'k-series': { ...comic, editions: [unit('volume', 1, { releaseDate: '2011-09-16T07:00:00Z' })] } },
    }), '/#find');
    await p.locator('.finder input').fill('low orbit');
    await p.locator('#found h3 button').click();
    const date = p.locator('dialog #parts [data-part] small').first();
    await date.waitFor();
    assert.match(await date.textContent(), /^16 Sept? 2011$/);
  },

  async 'Find labels clear the printed author on narrow covers'({ visit }) {
    const p = await visit('phone', library({ works: [
      work('first', 'Frankenstein', 'book', { creators: ['Mary Shelley'], alreadyOwned: true }),
      work('second', 'Frankenstein Collection', 'manga', { creators: ['Junji Ito'], onTheWay: true }),
    ] }), '/#find');
    await p.locator('.finder input').fill('frankenstein');
    await p.locator('#found .tag').nth(1).waitFor();
    await p.evaluate(() => document.fonts.ready);
    for (const width of [320, 393]) {
      await p.setViewportSize({ width, height: 852 });
      const labels = await p.locator('#found .framed').evaluateAll(frames => frames.map(frame => {
        const tag = frame.querySelector('.tag');
        const author = frame.querySelector('.plate small').getBoundingClientRect();
        return [tag.textContent, author.height > 0 && author.bottom < tag.getBoundingClientRect().top];
      }));
      assert.deepEqual(labels.sort(), [['In library', true], ['On the way', true]], String(width));
      if (shots) {
        mkdirSync(shots, { recursive: true });
        await p.screenshot({ path: join(shots, p.context().browser().browserType().name() + '-labels-' + width + '.png') });
      }
    }
  },

  async 'Find keeps readable covers through slow images and missing artwork'({ visit }) {
    const world = library({ works: [
      work('one', 'Absolute Batman Incorporated', 'comic', { art: 'low-orbit', creators: ['Grant Morrison'] }),
      work('two', "Hitchhiker's Guide", 'book', { art: 'missing', creators: ['Douglas Adams'] }),
      work('three', 'Moby Dick', 'book', { creators: ['Herman Melville'] }),
    ] });
    const p = await visit('phone', world);
    await p.setViewportSize({ width: 393, height: 852 });
    const gate = Promise.withResolvers();
    await p.route('**/discover/cover/*', async (route) => {
      await gate.promise;
      if (route.request().url().endsWith('/missing')) await route.fulfill({ status: 404 });
      else await route.fallback();
    });
    const shot = async (stage) => {
      if (shots) {
        mkdirSync(shots, { recursive: true });
        await p.screenshot({ path: join(shots, p.context().browser().browserType().name() + '-' + stage + '.png') });
      }
    };
    const checkPlates = async (scope, count) => {
      const plates = p.locator(scope + ' .plate strong');
      assert.equal(await plates.count(), count);
      const problems = await plates.evaluateAll((titles) => titles.flatMap((title) => {
        const errors = [];
        if (title.scrollWidth > title.clientWidth || title.scrollHeight > title.clientHeight + 1)
          errors.push('overflow: ' + title.textContent);
        for (const match of title.textContent.matchAll(/\S+/g)) {
          const range = new Range();
          range.setStart(title.firstChild, match.index);
          range.setEnd(title.firstChild, match.index + match[0].length);
          if (range.getClientRects().length !== 1) errors.push(match[0]);
        }
        return errors;
      }));
      assert.deepEqual(problems, []);
      assert(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    };
    await tab(p, 'Find');
    await p.locator('.finder input').fill('books');
    await p.locator('#found .plate').first().waitFor();
    await p.evaluate(() => document.fonts.ready);
    await checkPlates('#found', 3);
    assert.deepEqual(await p.locator('#found img').evaluateAll((imgs) =>
      imgs.map((img) => getComputedStyle(img).opacity)), ['0', '0']);
    await shot('cold');
    await p.locator('#found h3 button').nth(1).click();
    await p.locator('dialog .plate').waitFor();
    await checkPlates('dialog', 1);
    await shot('sheet');
    gate.resolve();
    await p.locator('dialog .cover img').waitFor({ state: 'detached' });
    await checkPlates('dialog', 1);
    await p.keyboard.press('Escape');
    await p.locator('#found img.ready').waitFor();
    await p.waitForFunction(() => getComputedStyle(document.querySelector('#found img.ready')).opacity === '1');
    assert.equal(await p.locator('#found img').count(), 1);
    await checkPlates('#found', 3);
    await shot('settled');
  },

  async 'Find keeps an absent format searchable without promising zero'({ visit }) {
    const world = library();
    world.search = (format, say) => say({ works: SEA.filter((w) => format ? w.formatFamily === format : w.formatFamily !== 'comic') });
    const p = await visit('tablet', world);
    await tab(p, 'Find');
    await p.locator('.finder input').fill('sea');
    await p.locator('#found h3').first().waitFor();
    const comics = p.locator('.filters button[value=comic]');
    assert.equal(await comics.textContent(), 'Comics');
    await comics.click();
    await p.locator('#found h3').getByText('Low Orbit').waitFor();
    assert.equal(await comics.textContent(), 'Comics 3');
  },

  async 'Find expands a single comic in All to the full format page'({ visit }) {
    const world = library();
    const comics = SEA.filter((w) => w.formatFamily === 'comic');
    world.search = (format, say) => say({ works: format ? comics : comics.slice(0, 1) });
    const p = await visit('tablet', world);
    await tab(p, 'Find');
    await p.locator('.finder input').fill('sea');
    await p.locator('#found h3').first().waitFor();
    const control = p.locator('.filters button[value=comic]');
    assert.equal(await control.textContent(), 'Comics 1');
    await control.click();
    await p.locator('#found h3').nth(2).waitFor();
    assert.equal(await control.textContent(), 'Comics 3');
  },

  async 'series parts use their declared units before the file format'({ visit }) {
    const series = { series: 'Low Orbit', art: 'low-orbit' };
    const p = await visit('phone', library({ books: [
      book('one', 'Low Orbit 1', 'comic', { ...series, seriesOrdinal: 1, unitKind: 'volume' }),
      book('two', 'Low Orbit 2', 'comic', { ...series, seriesOrdinal: 2 }),
      book('three', 'Low Orbit 3', 'comic', { ...series, seriesOrdinal: 3, unitKind: 'volume', unitLabel: 'Finale' }),
    ] }));
    await tab(p, 'Library');
    await p.locator('.stack .cap').click();
    const parts = p.locator('#series .part-row [data-book] strong');
    await parts.first().waitFor();
    assert.deepEqual(await parts.allTextContents(), ['Vol. 1', 'Issue #2', 'Finale']);
  },

  async 'Saved offline excludes the unread volume still on the server'({ visit }) {
    const series = { series: 'Harbour Cat', art: 'harbour-cat' };
    const p = await visit('phone', library({ books: [
      book('one', 'Harbour Cat 1', 'manga', { ...series, storage: 'opfs',
        progress: { completed: true, updatedAt: 1, resumeLocator: { fraction: 1, canonical: 'p:24' } } }),
      book('two', 'Harbour Cat 2', 'manga', series),
    ] }));
    await tab(p, 'Library');
    await p.locator('.stack .count').waitFor();
    await p.locator('select[data-pick=status]').selectOption('saved');
    await p.locator('.stack').getByText('1 of 2 saved').waitFor();
    assert.equal(await p.locator('.stack .count').count(), 0);
    assert.equal(await p.locator('.stack .pile[data-book=two]').count(), 0);
    for (const [status, id] of [['finished', 'one'], ['unread', 'two']]) {
      await p.locator('select[data-pick=status]').selectOption(status);
      await p.locator('.stack .cap').click();
      const parts = p.locator('#series .part-row [data-book]');
      await parts.first().waitFor();
      assert.deepEqual(await parts.evaluateAll(rows => rows.map(r => r.dataset.book)), [id]);
      await p.locator('#series [data-key=all-parts]').click();
      assert.equal(await parts.count(), 2);
      await p.locator('dialog.series > header button').click();
    }
  },

  async 'catalogues that are silent are named calmly'({ visit }) {
    const world = library();
    let partial = true;
    world.search = (_, say) =>
      say({
        works: SEA.filter(({ formatFamily }) => formatFamily !== 'comic'),
        providers: [],
        partial,
        failedFamilies: partial ? ['comic'] : [],
      });
    const p = await visit('phone', world);
    await tab(p, 'Find');
    await p.locator('.finder input').fill('sea');
    const said = p.locator('.partial');
    await said.getByText('Comic catalogues did not answer.', { exact: true }).waitFor();
    await check(p);
    await p.locator('.filters button[value=comic]').click();
    await p.getByText('Could not look up comics', { exact: true }).waitFor();
    assert.equal(await p.getByText(/look up books/).count(), 0);
    await p.locator('.filters button[value="manga"]').click();
    assert.equal(await said.isVisible(), false, 'manga was answered in full');
    await p.locator('.filters button[value=""]').click();
    partial = false;
    await said.getByRole('button', { name: 'Try again' }).click();
    await said.waitFor({ state: 'hidden' });
    assert.equal(world.calls.filter(({ call }) => call === 'GET discover').at(-1).query.fresh, '1');
  },

  async 'hidden books come back after a reload'({ visit }) {
    const world = library({
      books: [
        book('b1', 'Harbour Cat', 'manga', { art: 'harbour-cat' }),
        book('b2', 'Walden', 'epub', { art: 'walden' }),
      ],
    });
    const p = await visit('phone', world);
    await toLibrary(p);
    await p.locator('.shelf li', { hasText: 'Walden' }).locator('button.manage').click();
    await p.getByRole('button', { name: 'Hide from my shelf' }).click();
    await p.locator('.notice').getByText('Hidden from your shelf.').waitFor();
    assert.equal(await p.locator('.shelf li').count(), 1);
    await p.reload();
    await toLibrary(p);
    assert.equal(await p.locator('.shelf li').count(), 1);
    await p.locator('select[data-pick=status]').selectOption('hidden');
    await p.locator('.shelf strong').getByText('Walden', { exact: true }).waitFor();
    assert(world.calls.some(({ call, query }) => call === 'GET library' && query.status === 'hidden'));
    await check(p);
    await p.getByRole('button', { name: 'Show again Walden' }).click();
    await p.locator('.notice').getByText('Walden is back on your shelf.').waitFor();
    await until(async () => (await p.locator('.shelf li').count()) === 2, 'both on the shelf');
    assert.equal(world.hidden.size, 0);
  },

  async 'a request made from one binding shows on all of them'({ visit }) {
    const ferry = work('ferry', 'Night Ferry', 'manga', { art: 'night-ferry', latestUnit: 3 });
    const world = library({
      details: {
        'k-ferry': {
          ...ferry,
          follow: null,
          defaultUnit: 'volume',
          editions: [
            unit('volume', 1, { workId: 'w-omnibus', activeRequestId: 'r9' }),
            unit('volume', 2, { workId: 'w-omnibus' }),
          ],
        },
      },
      // Asked for under another binding of the same story.
      requests: [
        {
          id: 'r9',
          workId: 'w-omnibus',
          workKey: 'k-ferry',
          title: 'Night Ferry',
          formatFamily: 'manga',
          span: { kind: 'volume', start: 1, end: 1 },
          stage: 'Downloading',
          phase: 'downloading',
          percent: 40,
          updatedAt: Date.now(),
          canCancel: true,
          accountId: 'me',
        },
      ],
    });
    const p = await visit('phone', world);
    await tab(p, 'Find');
    await p.locator('.finder input').fill('ferry');
    await p.locator('#found').getByRole('button', { name: 'Night Ferry', exact: true }).click();
    const sheet = p.locator('dialog.work');
    const first = sheet.locator('[data-part="Vol. 1"]');
    await first.getByText('On the way').waitFor();
    await first.locator('[data-transfer=r9]').waitFor();
    assert.equal(await first.getByRole('button').count(), 0, 'it cannot be asked for twice');
    // One thing to press, one switch, and the parts under it.
    assert((await sheet.locator('.facts .button').count()) <= 1);
    assert.equal(await sheet.getByRole('switch', { name: 'Follow new releases' }).count(), 1);
    await check(p);
  },

  async 'only a release that can be had is offered'({ visit }) {
    const copy = (candidateId, title, more = {}) => ({
      candidateId,
      title,
      tier: 'M3',
      language: 'en',
      bytes: 9e7,
      ...more,
    });
    const salt = work('salt', 'The Salt Road', 'comic', { onTheWay: true });
    const world = library({
      works: [salt],
      details: {
        'k-salt': { ...salt, editions: [unit('issue', 3, { activeRequestId: 'r1' })] },
      },
      requests: [
        {
          id: 'r1',
          workId: 'w-salt',
          title: 'The Salt Road',
          formatFamily: 'comic',
          span: { kind: 'issue', start: 3, end: 3 },
          stage: 'Needs attention',
          stageCode: 'needs_attention',
          reason: 'No copy in English was found yet.',
          updatedAt: Date.now(),
          canCancel: true,
          canRetry: true,
          accountId: 'me',
        },
      ],
      candidates: {
        r1: {
          revision: 4,
          candidates: [
            copy('a', 'Salt Road 003 (2016)', { current: true, eligible: true }),
            copy('b', 'Salt Road 003 (French)', { eligible: false, reason: 'In another language' }),
            copy('c', 'Salt Road 003 (Digital)', { eligible: true }),
          ],
        },
      },
    });
    const p = await visit('phone', world);
    await tab(p, 'Find');
    await p.locator('.finder input').fill('salt');
    await p.locator('#found .tag').getByText('Needs attention').waitFor();
    await p.locator('#found h3 button').click();
    await p.locator('dialog.work #parts .tag').getByText('Needs attention').waitFor();
    await p.keyboard.press('Escape');
    await tab(p, 'Account');
    await p.locator('[data-key=arrivals]').getByText('1 needs attention').waitFor();
    await p.locator('[data-key=arrivals]').click();
    await p.locator('#requests h2').getByText('Needs attention').waitFor();
    assert.equal(await p.locator('#requests h2').getByText('On the way').count(), 0);
    const row = p.locator('#requests .arrival');
    await row.getByText('No copy in English was found yet.').waitFor();
    await row.getByRole('button', { name: 'Try again' }).waitFor();
    await row.getByRole('button', { name: 'Pick another release' }).click();
    const rows = p.locator('#copies .setting');
    await rows.first().waitFor();
    assert.deepEqual(await rows.evaluateAll((all) => all.map((el) => el.dataset.state)), [
      'current',
      'refused',
      'open',
    ]);
    assert.equal(await p.locator('#copies .setting button').count(), 1);
    await rows.nth(1).getByText('In another language').waitFor();
    await check(p);
    await p.locator('#copies .setting button').click();
    await p.locator('.notice').getByText('Getting that copy.').waitFor();
    assert.deepEqual(world.calls.find(({ call }) => call.endsWith('/grab')).sent, {
      candidateId: 'c',
      revision: 4,
    });
  },

  async 'a change made to an older copy is refused'({ visit }) {
    const world = library({
      books: [
        book('b1', 'Walden', 'epub', { art: 'walden', manifestRevision: 3 }),
        book('b2', 'Harbour Cat', 'manga', { art: 'harbour-cat', manifestRevision: 7 }),
      ],
    });
    const p = await visit('phone', world);
    await toLibrary(p);
    const manage = (title) => p.locator('.shelf li', { hasText: title }).locator('button.manage').click();
    const told = p.locator('.notice').getByText('This book changed elsewhere. Reloaded the latest.');
    await manage('Walden');
    await p.getByRole('button', { name: 'Edit info & cover' }).click();
    // Meanwhile someone else gave it another name.
    Object.assign(world.books[0], { manifestRevision: 4, title: 'Walden; or, Life in the Woods' });
    await p.locator('form.edit [name=title]').fill('Walden Pond');
    await p.locator('form.edit .button').click();
    await told.waitFor();
    const edit = world.calls.find(({ call }) => call === 'PATCH owner/editions/b1');
    assert.equal(edit.sent.expectedRevision, 3);
    assert.equal(world.books[0].title, 'Walden; or, Life in the Woods');
    await p.locator('.shelf strong').getByText('Walden; or, Life in the Woods', { exact: true }).waitFor();
    // Deleting asks for the same.
    await manage('Harbour Cat');
    world.books[1].manifestRevision = 8;
    await p.getByRole('button', { name: /^Delete from library/ }).click();
    await p.locator('dialog').last().getByRole('button', { name: 'Delete from library' }).click();
    await until(
      () =>
        world.calls.some(
          ({ call, query }) => call === 'DELETE owner/editions/b2' && query.expected_revision === '7',
        ),
      'the revision to be sent',
    );
    await told.waitFor();
    assert.equal(world.books.length, 2);
  },

  async 'covers fill a wide screen'({ visit }) {
    const names = [
      'harbour-cat',
      'walden',
      'low-orbit',
      'night-ferry',
      'book-of-tea',
      'middlemarch',
      'frankenstein',
      'salt-road',
    ];
    const books = names.map((art, i) => book('b' + i, art.replaceAll('-', ' '), 'epub', { art }));
    for (const [size, least, most] of [
      ['tablet', 148, 170],
      ['desktop', 173, 197],
    ]) {
      const p = await visit(size, library({ books, works: SEA }));
      await toLibrary(p);
      const wide = await until(async () => (await box(p.locator('.shelf .cover').first()))?.width, 'a cover');
      assert(wide >= least && wide <= most, `${size}: a cover on the shelf is ${wide}px`);
      await check(p);
      await tab(p, 'Find');
      await p.locator('.finder input').fill('sea');
      await p.locator('#found[aria-busy=false] .catalog-grid li').first().waitFor();
      const found = await until(
        async () => (await box(p.locator('#found .cover').first()))?.width,
        'a cover',
      );
      assert(found >= least && found <= most, `${size}: a cover that was found is ${found}px`);
      await check(p);
    }
  },

  async 'every screen of a book has its own number'({ visit }) {
    const p = await visit('phone', undefined, '/?local=1');
    await local(p, novel());
    await rest(p);
    const numbers = [await pageOf(p)];
    for (let i = 0; i < 9; i++) {
      await p.keyboard.press('ArrowRight');
      numbers.push(
        await until(async () => ((n) => n !== numbers.at(-1) && n)(await pageOf(p)), 'the next number'),
      );
    }
    assert.deepEqual(
      numbers,
      Array.from({ length: 10 }, (_, i) => numbers[0] + i),
    );
    const names = [];
    for (let i = 0; i < 3; i++) {
      await controls(p);
      await p.locator('#mark').click();
      await p.locator('#mark.on-mark').waitFor();
      await rest(p);
      await p.keyboard.press('ArrowLeft');
      await until(async () => (await pageOf(p)) === numbers.at(-1) - i - 1, 'the page before');
    }
    await controls(p);
    await p.locator('.hud .title').click();
    await p.locator('[data-tab=Bookmarks]').click();
    for (const row of await p.locator('.mark-row > button:first-child').all()) names.push(await text(row));
    assert.equal(new Set(names).size, 3, names.join(' | '));
    for (const name of names) assert.match(name, /^Page \d+ · Chapter 1 · \S.+/);
    await check(p);
  },

  async 'contents and search say where someone is'({ visit }) {
    const p = await visit('phone', undefined, '/?local=1');
    await local(p, novel());
    await controls(p);
    await p.locator('.hud .title').click();
    const panel = p.locator('.panel');
    await panel.locator('.toc [aria-current]').getByText('Chapter 1').waitFor();
    // The chapters come first. What can be done with the book is under them.
    assert((await box(panel.locator('.toc'))).y < (await box(panel.locator('#restart'))).y);
    await check(p);
    await panel.locator('header button').click();
    await p.locator('#find').click();
    await p.keyboard.type('patience');
    const hits = panel.locator('.toc button, .hits button, li button').filter({ has: p.locator('mark') });
    await hits.first().waitFor();
    assert.equal(await text(hits.first().locator('strong')), 'Chapter 1');
    const words = new Set((PARAGRAPHS.join(' ') + ' Part').split(/[^A-Za-z]+/));
    for (const hit of (await hits.allInnerTexts()).slice(0, 8)) {
      const snippet = hit.split('\n').at(-1);
      assert.match(snippet, /patience/);
      for (const word of snippet.split(/[^A-Za-z]+/).filter(Boolean))
        assert(words.has(word), `“${word}” in “${snippet}”`);
    }
    await check(p);
  },

  async 'a page that scrolls keeps its number clear'({ visit }) {
    for (const size of Object.keys(SIZES)) {
      const p = await visit(size, undefined, '/?local=1');
      await p.evaluate(() => localStorage.setItem('flow', 'scrolled'));
      await local(p, novel());
      await rest(p);
      for (let i = 0; i < 3; i++) {
        const [number, stage] = [
          await box(p.locator('.folio')),
          await box(p.locator('#stage iframe').first()),
        ];
        // Prose ends where the strip with the number begins.
        assert(
          stage.y + stage.height <= number.y + 1,
          `${size}: ${stage.y + stage.height} under ${number.y}`,
        );
        await p.keyboard.press('Space');
        await p.waitForTimeout(250);
      }
    }
  },

  async 'a note stands beside its mark'({ visit }) {
    for (const size of ['phone', 'desktop']) {
      const p = await visit(size, undefined, '/?local=1');
      await local(p, novel());
      await rest(p);
      const f = epub(p);
      const mark = await f.evaluate(() => {
        const { doc } = window.readwanRenderer.current.view.renderer.getContents()[0];
        const link = doc.querySelector('a[href*=notes]');
        const [at, around] = [
          link.getBoundingClientRect(),
          doc.defaultView.frameElement.getBoundingClientRect(),
        ];
        const hit = doc.defaultView.getComputedStyle(link, '::after');
        return {
          x: around.x + at.x + at.width / 2,
          top: around.y + at.y,
          bottom: around.y + at.bottom,
          wide: parseFloat(hit.width),
          high: parseFloat(hit.height),
        };
      });
      assert(mark.wide >= 36 && mark.high >= 36, `a finger has ${mark.wide} by ${mark.high}`);
      await p.mouse.click(mark.x + 6, mark.bottom + 2);
      const note = f.locator('#note.shown');
      await note.waitFor();
      const [stage, at] = [await box(p.locator('#stage iframe').first()), await box(note)];
      const y = at.y - stage.y;
      assert(
        Math.min(Math.abs(y - mark.bottom), Math.abs(y + at.height - mark.top)) <= 24,
        `${size}: the note is at ${y}, its mark at ${mark.top}`,
      );
      assert(at.height < 220, 'as tall as its words');
      assert.equal(await text(note.locator('h2')), 'Note');
      const said = await f.evaluate(
        () => document.querySelector('#note foliate-view').renderer.getContents()[0].doc.body.innerText,
      );
      assert.match(said, /^\s*He kept the first of these books for forty years\.\s*$/);
      // The page behind it stays as it is.
      assert.equal(
        await f.locator('#note-scrim').evaluate((el) => getComputedStyle(el).backgroundColor),
        'rgba(0, 0, 0, 0)',
      );
      await note.getByRole('button', { name: 'Close' }).click();
      await f.locator('#note-scrim').waitFor({ state: 'hidden' });
    }
  },

  async 'words are broken only in justified text'({ visit }) {
    const p = await visit('phone', undefined, '/?local=1');
    await local(p, novel());
    const breaks = () =>
      epub(p).evaluate(() => {
        const { doc } = window.readwanRenderer.current.view.renderer.getContents()[0];
        const style = doc.defaultView.getComputedStyle(doc.querySelector('p'));
        return [style.textAlign, style.hyphens || style.webkitHyphens];
      });
    const [align, hyphens] = await breaks();
    assert.notEqual(align, 'justify');
    assert.equal(hyphens, 'none');
    await controls(p);
    await p.locator('.aa').click();
    await p.locator('.panel').getByRole('button', { name: 'Justified' }).click();
    await until(async () => (await breaks()).join() === 'justify,auto', 'justified text with broken words');
  },

  async 'appearance leaves the page in sight'({ visit }) {
    const p = await visit('phone', undefined, '/?local=1');
    await local(p, novel());
    await controls(p);
    await p.locator('.aa').click();
    await p.waitForTimeout(400);
    const { height, y } = await box(p.locator('.panel'));
    assert(height <= 844 * 0.48, `${height}px of 844`);
    assert(y + height >= 843, 'it stands at the foot');
    await check(p);
  },

  async 'the samples have one bar, and it leaves with the controls'({ visit }) {
    const p = await visit('phone', undefined, '/?demo=1');
    await demo(p, 'Low Orbit');
    const bar = p.locator('.demo');
    await controls(p);
    await until(async () => (await box(bar)).y >= 0, 'the bar over the page');
    // A second tap at the same spot can double-tap out of Guided View.
    const { width, height } = p.viewportSize();
    await p.mouse.click(width / 2, height / 3);
    await until(
      () =>
        bar.evaluate((el) => getComputedStyle(el).opacity === '0' || el.getBoundingClientRect().bottom <= 0),
      'the bar to leave',
    );
    await controls(p);
    await until(async () => (await box(bar)).y >= 0, 'the bar to come back');
    // Full of panels, and with one switch for them.
    assert.equal(await p.locator('[role=switch][aria-label="Guided view"]').count(), 1);
    await p.locator('.aa').click();
    assert.equal(
      await p
        .locator('.panel')
        .getByText(/guided|panel by panel/i)
        .count(),
      0,
    );
    await p.locator('.panel header button').click();
    assert.equal(await p.locator('.turns .chip').count(), 0);
    // What is not being read is covered by the page, in every light theme.
    const cover = await p
      .locator('.shades')
      .evaluate((el) => [
        getComputedStyle(el).opacity,
        getComputedStyle(el.querySelector('i')).backgroundColor,
      ]);
    assert.equal(cover[0], '1');
    assert.doesNotMatch(cover[1], /rgba\(.*, 0(?:\.\d+)?\)/);
  },

  async 'the end has a place of its own'({ visit }) {
    for (const title of ['Harbour Cat', 'Low Orbit', 'Moby-Dick']) {
      const p = await visit('phone', undefined, '/?demo=1');
      await demo(p, title);
      await rest(p);
      const forward = title === 'Harbour Cat' ? 'ArrowLeft' : 'ArrowRight';
      const end = p.locator('#end');
      await until(
        async () => {
          if (await end.isVisible()) return true;
          await p.keyboard.press(forward);
          await p.waitForTimeout(140);
        },
        `the end of ${title}`,
        30,
      );
      // It covers all of the screen, so nothing of the last page is behind it.
      await until(async () => {
        const { x, y, width, height } = await box(end);
        return [x, y, width, height].map(Math.round).join() === '0,0,390,844';
      }, 'the end to cover the screen');
      assert.equal(await p.getByText('Keep reading').count(), 0);
      await end.getByRole('button', { name: 'Back to Library' }).waitFor();
      await check(p);
      await p.keyboard.press(forward === 'ArrowLeft' ? 'ArrowRight' : 'ArrowLeft');
      await end.waitFor({ state: 'hidden' });
    }
    // Where it scrolls, the end comes after the last picture and never over it.
    for (const [title, scroller, last] of [
      ['Moonlit Laundry', '.strip', '.column'],
      ['Field Notes', '#pdf', '.pdf-sheet:last-of-type, [data-page]:last-of-type'],
    ]) {
      const p = await visit('phone', undefined, '/?demo=1');
      await demo(p, title);
      await p.locator(scroller).evaluate((el) => (el.scrollTop = el.scrollHeight));
      const fin = p.locator(scroller + ' .fin');
      await fin.getByRole('button', { name: 'Back to Library' }).waitFor();
      const under = await p.locator(scroller).evaluate((el, last) => {
        const art = [...el.querySelectorAll(last)].at(-1).getBoundingClientRect();
        return el.querySelector('.fin').getBoundingClientRect().top - art.bottom;
      }, last);
      assert(under >= -1, `${title}: the end begins ${under}px after the last page`);
      await check(p);
    }
  },

  async 'the way back is not on the page'({ visit }) {
    const p = await visit('phone', undefined, '/?local=1');
    await local(p, novel());
    await controls(p);
    await p.locator('.hud .title').click();
    await p.locator('.toc button').getByText('Chapter 3').click();
    const chip = p.locator('.chip', { hasText: /^Back to p\. \d+$/ });
    await rest(p);
    await chip.waitFor();
    const [pill, words] = [
      await until(() => box(chip), 'the pill to settle'),
      await epub(p).evaluate(() => {
        const { view } = window.readwanRenderer.current;
        const { doc } = view.renderer.getContents()[0];
        const top = doc.defaultView.frameElement.getBoundingClientRect().top;
        return Math.max(...[...view.lastLocation.range.getClientRects()].map((r) => r.bottom)) + top;
      }),
    ];
    assert(pill.y >= words - 1, `the pill at ${pill.y} is over words that end at ${words}`);
    await chip.click();
    await until(async () => (await pageOf(p)) === 1, 'the page before the jump');
  },

  async 'a paper without an outline opens on page one, at a width to read'({ visit }) {
    for (const [size, least, most] of [
      ['phone', 370, 390],
      ['desktop', 545, 565],
    ]) {
      const p = await visit(size, undefined, '/?local=1');
      await local(p, await paper());
      await p.locator('.pdf-sheet canvas:not(.preview)').first().waitFor();
      assert.equal(await p.locator('#stage').getAttribute('data-page'), '0', 'first page');
      const sheet = p.locator('.pdf-sheet').first();
      await p.waitForFunction(() => getComputedStyle(document.querySelector('.pdf-page')).transform === 'none');
      const { x, y, width, height } = await box(sheet);
      assert(width >= least && width <= most, `${size}: ${width}px`);
      const [vw, vh] = SIZES[size];
      assert(x >= -1 && Math.abs(x + width / 2 - vw / 2) < 1, `${size}: horizontal fit`);
      assert(y >= -1 && Math.abs(y + height / 2 - vh / 2) < 1, `${size}: vertical fit`);
      await controls(p);
      assert.match(await text(p.locator('.scrub-label span').first()), /^Page 1 of 8/);
      if (size === 'desktop') {
        await p.locator('.aa').click();
        const step = async (name, zoom) => {
          await p.locator('.panel').getByRole('button', { name }).click();
          const actual = await sheet.evaluate((el) => parseFloat(el.style.width));
          assert(Math.abs(actual - width * zoom) < 1, `${zoom}x: ${actual}px from ${width}px`);
        };
        for (let zoom = 1.25; zoom <= 4; zoom += 0.25) await step('Larger', zoom);
        await step('Larger', 4);
        for (let zoom = 3.75; zoom >= 1; zoom -= 0.25) await step('Smaller', zoom);
        await p.locator('.panel header button').click();
      }
      await rest(p);
      await p.keyboard.press('ArrowLeft');
      await p.waitForFunction(() => document.querySelector('#stage').dataset.page === '0');
    }
  },

  async 'print is dark at night, and pictures are not turned over'({ visit }) {
    const p = await visit('phone', undefined, '/?local=1', 'oled-dark');
    await local(p, await paper());
    const canvas = p.locator('.printed canvas:not(.preview)').first();
    await canvas.waitFor();
    assert.match(await canvas.evaluate((el) => getComputedStyle(el).filter), /invert\(1\)/);
    // The first page of a manga is its cover.
    await demo(p, 'Harbour Cat');
    await rest(p);
    assert.equal(await p.locator('.brace.night-ink').count(), 0);
    // Beside a strip on a wide screen there is only the black of the page.
    const wide = await visit('desktop', undefined, '/?demo=1', 'oled-dark');
    await demo(wide, 'Moonlit Laundry');
    await wide.locator('.side').first().waitFor({ state: 'attached' });
    for (const side of await wide.locator('.side').all()) assert.equal(await side.isVisible(), false);
  },

  async 'the samples answer without a server'({ visit }) {
    const p = await visit('phone', undefined, '/?demo=1');
    const asked = [];
    p.on('request', (r) => new URL(r.url()).pathname.startsWith('/api/') && asked.push(r.url()));
    const SAMPLE = 'Sample answer · Connect a model on your server to ask anything';
    // A panel that is held can be read out and explained.
    await demo(p, 'Low Orbit');
    await rest(p);
    await p.mouse.move(195, 422);
    await p.mouse.down();
    await p.waitForTimeout(600);
    await p.mouse.up();
    const pop = p.locator('#pop');
    await pop.getByText('Explain panel', { exact: true }).waitFor();
    await pop.getByText('Read text', { exact: true }).click();
    await p.locator('.slip').getByText(SAMPLE, { exact: true }).first().waitFor();
    for (const title of ['Harbour Cat', 'Moonlit Laundry', 'Low Orbit', 'Moby-Dick', 'Field Notes']) {
      await demo(p, title);
      await controls(p);
      await p.locator('.ask-page').click();
      const slip = p.locator('.slip');
      await slip.locator('.suggest').first().click();
      await slip.getByText(SAMPLE, { exact: true }).first().waitFor();
      assert.match(await text(slip.locator('header .quiet')), /^No spoilers past/);
      await check(p);
      await p.keyboard.press('Escape');
    }
    assert.deepEqual(asked, []);
  },

  async 'a word that is not known can be asked about'({ visit }) {
    const p = await visit('phone', undefined, '/?demo=1');
    await demo(p, 'Moby-Dick');
    await rest(p);
    const word = await epub(p).evaluate(() => {
      const { view } = window.readwanRenderer.current;
      const { doc } = view.renderer.getContents()[0];
      const range = doc.createRange();
      const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) {
        const at = walker.currentNode.data.search(/\b[a-z]{5,}\b/);
        const parent = walker.currentNode.parentElement;
        if (at < 0 || !parent.closest('p')) continue;
        range.setStart(walker.currentNode, at);
        range.setEnd(walker.currentNode, at + 5);
        doc.getSelection().removeAllRanges();
        doc.getSelection().addRange(range);
        return true;
      }
    });
    assert(word);
    const card = p.locator('#pop');
    await card.waitFor();
    const points = await card.getAttribute('data-points');
    assert(['up', 'down'].includes(points), 'it points at the word');
    assert.equal(await card.evaluate((el) => getComputedStyle(el).overflow), 'visible');
    for (const button of await card.locator('.inks button').all()) {
      const { height } = await box(button);
      assert(height >= 36 && height <= 44, `${height}px`);
    }
    // The same selection reported again leaves the card alone, so a tap on it is never lost.
    const first = await card.locator('#note').elementHandle();
    await epub(p).evaluate(() => {
      const { doc } = window.readwanRenderer.current.view.renderer.getContents()[0];
      doc.dispatchEvent(new Event('selectionchange'));
    });
    await p.waitForTimeout(500);
    assert(await first.evaluate((el) => el.isConnected), 'the card was drawn again');
    await check(p);
    await p.keyboard.press('Escape');
    // An empty margin says what can be kept there.
    await controls(p);
    await p.locator('.hud .title').click();
    await p.locator('[data-tab=Margin]').click();
    assert.equal(await p.getByText('Nothing here yet').count(), 0);
    await p
      .locator('.panel')
      .getByText(/Select a few words to ask about them or write a note\./)
      .waitFor();
    await check(p);
  },

  async 'guided view returns to the same panel'({ visit }) {
    for (const size of ['phone', 'desktop']) {
      const p = await visit(size, undefined, '/?demo=1');
      await demo(p, 'Low Orbit');
      await rest(p);
      if (size === 'desktop') {
        await p.locator('#stage[data-guided=false]').waitFor();
        await controls(p);
        await p.locator('#guided').click();
      }
      await p.locator('#stage[data-guided=true]').waitFor();
      await p.keyboard.press('ArrowRight');
      await p.waitForTimeout(180);
      await p.keyboard.press('ArrowRight');
      await p.waitForTimeout(180);
      const before = await p.locator('#stage').evaluate((el) => ({
        page: el.dataset.page,
        panel: el.dataset.panel,
      }));
      assert(Number(before.panel) >= 1, `${size}: expected panel >= 1, got ${JSON.stringify(before)}`);
      await controls(p);
      await p.locator('#guided').click();
      await p.locator('#stage[data-guided=false]').waitFor();
      await p.locator('#guided').click();
      await p.locator('#stage[data-guided=true]').waitFor();
      const after = await p.locator('#stage').evaluate((el) => ({
        page: el.dataset.page,
        panel: el.dataset.panel,
      }));
      assert.deepEqual(after, before, `${size}: guided toggle did not return to the same panel`);
      if (size === 'phone') {
        // Double-tapping out of Guided View shows the full page and lets swipes turn pages cleanly.
        const box = await p.locator('#stage').boundingBox();
        const cx = box.x + box.width / 2;
        const cy = box.y + box.height / 2;
        await p.mouse.dblclick(cx, cy);
        await p.locator('#stage[data-guided=false][data-panel=null]').waitFor();
        await p.waitForTimeout(260);
        await p.mouse.move(box.x + box.width * 0.8, cy);
        await p.mouse.down();
        await p.mouse.move(box.x + box.width * 0.2, cy, { steps: 6 });
        await p.mouse.up();
        await p.locator('#stage[data-page="1"][data-guided=false]').waitFor();
        await controls(p);
        assert.equal(await p.locator('#guided').getAttribute('aria-checked'), 'false');
        await p.locator('#guided').click();
        await p.locator('#stage[data-guided=true][data-page="1"]').waitFor();
      }
    }
  },

  async 'search shows chapter titles and lands on the passage'({ visit }) {
    const p = await visit('phone', undefined, '/?local=1');
    await local(p, novel());
    await controls(p);
    await p.locator('#find').click();
    await p.locator('.panel input[type=search]').fill('Part 3.15');
    const hit = p.locator('.panel .toc button').first();
    await hit.waitFor();
    const label = await text(hit);
    assert.match(label, /Chapter 3/);
    assert.doesNotMatch(label, /\bp\.\s*\d+\b/i);
    await hit.click();
    await p.locator('.panel').waitFor({ state: 'hidden' });
    await until(
      () =>
        epub(p).evaluate(() => {
          const { view } = window.readwanRenderer.current;
          return view.lastLocation?.range?.toString()?.includes('Part 3.15')
            || view.renderer.getContents().some(({ doc, index }) =>
              index === view.lastLocation?.section?.current && doc.body.innerText.includes('Part 3.15'),
            );
        }),
      'search hit to land in Chapter 3',
    );
    await until(() => epub(p).evaluate(() => window.readwanRenderer.current.view.renderer
      .getContents().some(({ overlayer }) => !!overlayer?.element.querySelector('rect'))), 'match highlight');
    await controls(p);
    await p.locator('#find').click();
    assert.equal(await p.locator('.panel input[type=search]').inputValue(), 'Part 3.15');
    assert.equal(await text(hit), label);
    await p.goBack();
    await p.locator('.panel').waitFor({ state: 'hidden' });
    assert(await p.locator('#stage').isVisible());
    await p.goBack();
    await p.locator('nav').waitFor();
  },

  async 'tab survives reload and each startup request can fail offline'({ visit }) {
    const p = await visit('phone', library());
    await p.locator('nav').getByText('Library', { exact: true }).click();
    const hash = new URL(p.url()).hash;
    assert.equal(hash.toLowerCase(), '#library');
    for (const endpoint of ['auth/capabilities', 'account', 'capabilities', 'library']) {
      const path = '**/api/' + endpoint;
      await p.route(path, route => route.fulfill({ status: 503 }));
      await p.reload();
      await p.locator('nav').waitFor();
      assert.equal(new URL(p.url()).hash, hash);
      assert.equal(await p.locator('body').getAttribute('data-offline'), 'true', endpoint);
      await p.unroute(path);
    }
  },

  async 'epub opens only with a rendered chapter'({ visit }) {
    for (const persistent of [false, true]) {
      const p = await visit('phone', undefined, '/?local=1');
      // Interrupt the chapter navigation after the controller has already opened the archive.
      await p.addInitScript((persistent) => {
        if (window === top) return;
        const src = Object.getOwnPropertyDescriptor(HTMLIFrameElement.prototype, 'src');
        Object.defineProperty(HTMLIFrameElement.prototype, 'src', {
          ...src,
          set(url) {
            if (this.getAttribute('part') === 'filter' && url.startsWith('blob:')) {
              top.interrupted = (top.interrupted ?? 0) + 1;
              if (persistent || top.interrupted === 1) return this.dispatchEvent(new Event('load'));
            }
            return src.set.call(this, url);
          },
        });
      }, persistent);
      await p.goto(site.origin + '/?local=1');
      await tab(p, 'Library');
      await p.locator('input[type=file]').first().setInputFiles(novel());
      if (persistent) {
        await p.getByText('This file could not be opened.', { exact: true }).waitFor();
        assert.equal(await p.locator('#stage').count(), 0);
      } else {
        await p.locator('#stage[data-ready]').waitFor();
        assert.equal(await p.locator('#stage > iframe').evaluate((frame) =>
          frame.contentWindow.readwanRenderer.current.view.renderer.getContents()[0]?.doc.body.querySelector('h1')?.textContent,
        ), 'Chapter 1');
      }
      assert(await p.evaluate(() => window.interrupted >= 2));
    }
  },

  async 'epub page counts agree after font change and reopen'({ visit }) {
    const p = await visit('phone', undefined, '/?local=1');
    await local(p, novel());
    await controls(p);
    await p.locator('.hud .title').click();
    await p.locator('.toc button').getByText('Chapter 2', { exact: true }).click();
    await p.locator('.panel').waitFor({ state: 'hidden' });
    // The controller relocates first. Its message updates the visible folio separately.
    const chapterPage = () => p.evaluate(() => {
      const view = document.querySelector('#stage > iframe').contentWindow.readwanRenderer.current.view;
      const { section, location } = view.lastLocation;
      const { doc, index } = view.renderer.getContents()[0];
      if (section.current !== 1 || index !== 1 || doc.fonts.status !== 'loaded') return;
      if (document.activeElement.closest('.panel')) return;
      const page = location.current + 1;
      if (document.querySelector('.folio').textContent === `${page} of ${location.total}`) return page;
    });
    let before = await until(chapterPage, 'the jump to chapter two');
    assert(before > 1);
    for (let i = 0; i < 2; i++) {
      await p.keyboard.press('ArrowRight');
      await until(async () => (await chapterPage()) === before + 1, 'the next page');
      before++;
    }
    await controls(p);
    await p.locator('.aa').click();
    await p.locator('.panel').getByRole('button', { name: 'Larger' }).click();
    await p.locator('.panel').getByRole('button', { name: 'Newsreader' }).click();
    await p.locator('.panel header button').click();
    await p.waitForTimeout(450);
    const inside = await until(async () => {
      const label = (await folio(p))?.trim() ?? '';
      return /^\d+ of \d+$/.test(label) ? label : '';
    }, 'settled folio after appearance change');
    await controls(p);
    await p.locator('#back').click();
    await p.locator('nav').waitFor();
    await tab(p, 'Reading');
    const heroText = await text(p.locator('.hero'));
    assert(heroText.includes(`Page ${inside}`), `hero "${heroText}" did not match "Page ${inside}"`);
    await p.locator('.hero button, .hero a').first().click();
    await settled(p);
    await p.waitForTimeout(300);
    const reopened = (await folio(p))?.trim() ?? '';
    assert.equal(reopened, inside, `reopened folio "${reopened}" differed from "${inside}"`);
  },
};

/* ---------- running them ---------- */

const [onlyBrowser, onlyName] = process.argv.slice(2);
const queue = [chromium, webkit]
  .filter((kind) => !onlyBrowser || kind.name() === onlyBrowser)
  .flatMap((kind) => Object.keys(checks).map((name) => [kind, name]))
  .filter(([, name]) => !onlyName || new RegExp(onlyName).test(name));
assert(queue.length, 'Nothing has that name');
const total = queue.length;
let passed = 0;
const open = new Map();
async function run(kind, name) {
  const began = Date.now(),
    contexts = [],
    errors = [];
  const visit = async (size, world, path = '/', theme, options) => {
    const [width, height] = SIZES[size];
    const context = await open.get(kind).newContext({
      viewport: { width, height },
      ...(size !== 'desktop' && { hasTouch: true }),
      ...options,
      serviceWorkers: 'block',
    });
    contexts.push(context);
    if (theme) await context.addInitScript((theme) => localStorage.setItem('readwan-theme', theme), theme);
    if (world) await answer(context, world);
    const p = await context.newPage();
    p.setDefaultTimeout(WAIT);
    p.on('pageerror', (e) => errors.push(e.message));
    await p.goto(site.origin + path);
    await p.locator('nav').waitFor();
    return p;
  };
  try {
    await checks[name]({ visit });
    assert.deepEqual(errors, []);
    passed++;
    console.log(`PASS ${kind.name()} ${name} (${Math.round((Date.now() - began) / 1000)}s)`);
  } catch (e) {
    console.log(`FAIL ${kind.name()} ${name}`, e, errors);
    if (shots) {
      mkdirSync(shots, { recursive: true });
      const file = `${kind.name()} ${name}`.replaceAll(/\W+/g, '-') + '.png';
      await contexts
        .at(-1)
        ?.pages()[0]
        ?.screenshot({ path: join(shots, file) })
        .catch(() => {});
    }
  } finally {
    await Promise.all(contexts.map((context) => context.close()));
  }
}
try {
  for (const kind of new Set(queue.map(([kind]) => kind))) open.set(kind, await kind.launch());
  await Promise.all(
    Array.from({ length: Number(process.env.READWAN_E2E_WORKERS ?? 4) }, async () => {
      while (queue.length) await run(...queue.shift());
    }),
  );
} finally {
  await Promise.all([...open.values()].map((browser) => browser.close()));
  site.close();
}
console.log(`${passed} of ${total} checks passed`);
process.exit(passed === total ? 0 : 1);
