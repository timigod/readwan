// Run after building the app. READWAN_TRY_DEMO points to the optional five-book try pack.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join, basename } from 'node:path';
import { chromium, webkit } from 'playwright';
import sharp from 'sharp';
import { unzipSync, zipSync, strToU8, strFromU8 } from 'fflate';
import { PDFDocument, PDFName, PDFString } from 'pdf-lib';
import { panelPdf } from '../e2e/panel-pdf.mjs';
import { answer, host, library } from '../e2e/stand-in.mjs';
import { serve } from '../../landing/scripts/serve.mjs';
import { jpegScans, admittedPaint, rejectedPaint, noInk, realInk, blankLeaves, invalidLeaves, damagedPages, indirectPdf } from './pdf-fixtures.mjs';

const scans = await jpegScans();
const demo = 'dist/assets/demo/';
const epub = readFileSync(demo + 'moby-dick.epub');
const comic = readFileSync(demo + 'low-orbit.cbz');
const pdf = readFileSync(demo + 'walden.pdf');
const damaged = Buffer.concat([pdf.subarray(0, 80), pdf.subarray(-38)]);
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
const phone = { width: 393, height: 852 };
const tryDir = process.env.READWAN_TRY_DEMO;
const pack = tryDir && (existsSync(join(tryDir, 'books.json')) ? tryDir : join(tryDir, 'assets/demo'));
const site = await host();
const stage = '#stage[data-ready]';
const shelf = 'nav [href="#library"][aria-current=page]';

async function local(p) {
  await p.goto(site.origin + '/?local=1#library');
  await p.locator(shelf).waitFor();
}
async function add(p, name, buffer) {
  const mimeType = name.endsWith('.pdf')
    ? 'application/pdf'
    : name.endsWith('.epub')
      ? 'application/epub+zip'
      : 'application/zip';
  await p.locator('input[type=file]').first().setInputFiles({ name, buffer, mimeType });
}
async function records(p, seedJacket = false) {
  return p.evaluate(async (seed) => {
    const read = (req) =>
      new Promise((resolve, reject) => {
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
    const db = await read(indexedDB.open('readwan-shelf'));
    try {
      const files = db.transaction('files', 'readwrite').objectStore('files');
      const rows = (await read(files.get('local'))) ?? [];
      if (seed) {
        Object.assign(rows[0], {
          format: 'comic',
          pageCount: 1,
          geometry: [{ width: 50, height: 80 }],
          described: true,
        });
        await read(files.put(rows, 'local'));
      }
      const stored = (await read(files.getAllKeys())).filter((key) => key.length === 64);
      try {
        const dir = await (await navigator.storage.getDirectory()).getDirectoryHandle('readwan');
        for await (const name of dir.keys()) stored.push(name);
      } catch {}
      return { rows, stored };
    } finally {
      db.close();
    }
  }, seedJacket);
}
async function prose(p) {
  await p
    .locator(stage + ' iframe')
    .first()
    .waitFor();
  await p
    .locator('.scrub-label')
    .filter({ hasText: /Cetology/ })
    .waitFor({ state: 'attached' });
  assert.equal(await p.locator('canvas.paged').count(), 0);
  assert.ok((await p.locator('.scrub-label').textContent()).match(/of [1-9]\d+/));
  const { rows } = await records(p);
  assert.deepEqual(
    rows.map((b) => [b.editionId, b.format, b.geometry]),
    [['local-' + digest(epub), 'epub', undefined]],
  );
}
async function leave(p) {
  // Opening controls may be just about to disappear on a resumed book.
  const back = p.locator('#back');
  if (await p.locator('body.controls').count()) {
    await back.click({ timeout: 2000 }).catch(error => {
      if (error.name !== 'TimeoutError') throw error;
    });
  }
  if (await p.locator('body.reader:not(.controls)').count()) {
    await p.locator('.hud.top').waitFor({ state: 'hidden' });
    await p.mouse.click(28, 22);
    // The controls can reappear during the click, putting Back under the pointer.
    await p.locator('body.controls #back, ' + shelf).first().waitFor();
    if (await p.locator('body.controls #back').count()) await back.click();
  }
  await p.locator(shelf).waitFor();
  assert.equal(new URL(p.url()).hash, '#library');
  assert.equal(await p.evaluate(() => history.state?.readwanView), undefined);
}
// WebKit reports an interrupted blob load if the document goes away while
// the reader is still loading its adjacent chapter or deriving a cover.
async function adjacentChapter(p) {
  await p.waitForFunction(
    () => document.querySelector('#stage iframe')?.contentWindow?.readwanRenderer?.current?.view?.renderer?.getContents().length === 2,
  );
}
async function described(p, index = 0) {
  // waitForFunction treats a Promise as truthy even when the first database read resolves false.
  await p.evaluate(async (index) => {
    const db = await new Promise((resolve, reject) => {
      const open = indexedDB.open('readwan-shelf');
      open.onsuccess = () => resolve(open.result);
      open.onerror = () => reject(open.error);
    });
    try {
      const deadline = performance.now() + 50_000;
      while (performance.now() < deadline) {
        const rows = db.transaction('files').objectStore('files').get('local');
        const done = await new Promise((resolve, reject) => {
          rows.onsuccess = () => resolve(rows.result?.[index]?.described);
          rows.onerror = () => reject(rows.error);
        });
        if (done) return;
        await new Promise(requestAnimationFrame);
      }
      throw Error('The shelf did not finish reading the publication');
    } finally {
      db.close();
    }
  }, index);
}
async function interruptedDescription(p) {
  await local(p);
  // The reader parses its own copy inside the frame. Fail only the shelf's first container read.
  await p.evaluate(() => {
    const parse = DOMParser.prototype.parseFromString;
    DOMParser.prototype.parseFromString = function (text, type) {
      if (type === 'text/xml' && text.includes('<rootfile ')) {
        DOMParser.prototype.parseFromString = parse;
        throw new DOMException('Interrupted metadata read', 'AbortError');
      }
      return parse.call(this, text, type);
    };
  });
  // The most recent book is described first. Completion of the next one fences the failed attempt.
  await p.locator('input[type=file]').first().setInputFiles([
    { name: 'First.epub', buffer: epub, mimeType: 'application/epub+zip' },
    { name: 'Second.epub', buffer: Buffer.from(zipSync(unzipSync(epub))), mimeType: 'application/epub+zip' },
  ]);
  await p.locator(stage + ' iframe').first().waitFor();
  await adjacentChapter(p);
  await described(p, 1);
  const [pending, complete] = (await records(p)).rows;
  assert.deepEqual([pending.title, pending.described, complete.title], ['Second', false, 'Moby-Dick']);
  await p.reload();
  await p.locator(stage + ' iframe').first().waitFor();
  await adjacentChapter(p);
  await described(p);
  const [recovered] = (await records(p)).rows;
  assert.deepEqual([recovered.title, recovered.creator], ['Moby-Dick', 'Herman Melville']);
}
async function permutations(p, order) {
  await local(p);
  for (const ext of order) {
    await add(p, 'Whale.' + ext, epub);
    await prose(p);
    await adjacentChapter(p);
    await described(p);
    await p.goBack();
    await p.locator(shelf).waitFor();
    await p.reload();
    await p.locator(shelf).waitFor();
    assert.equal(await p.locator('[data-book]').count(), 1);
  }
}
async function repair(p) {
  await local(p);
  await add(p, 'Whale.epub', epub);
  await prose(p);
  // Let the initial controls fade before revealing them again. Otherwise the
  // opening timer can hide Back between the visibility check and the click.
  await p.waitForFunction(() => !document.body.classList.contains('controls'));
  await leave(p);
  await records(p, true);
  await p.reload();
  await p.locator('.shelf .format').filter({ hasText: 'Comic' }).waitFor();
  await add(p, 'Correct.epub', epub);
  await prose(p);
  await adjacentChapter(p);
  await p.reload();
  await prose(p);
}
// Fire teardown while pdfWorker() awaits its bytes. Keep the old document alive
// long enough to observe any recovery before actually reloading it.
async function interruptPdf(p, event) {
  await p.evaluate((event) => {
    const read = Response.prototype.arrayBuffer;
    Response.prototype.arrayBuffer = async function () {
      const bytes = await read.call(this);
      if (this.url.includes('/pdf.worker.')) {
        Response.prototype.arrayBuffer = read;
        window.interruptedAt = location.hash;
        dispatchEvent(new Event(event));
      }
      return bytes;
    };
  }, event);
}
async function pdfTeardown(p) {
  await p.goto(site.origin + '/?demo=1#library');
  await p.locator(shelf).waitFor();
  await interruptPdf(p, 'beforeunload');
  await p.locator('[data-book="demo-walden"]').first().click();
  await p.waitForFunction(() => window.interruptedAt && !document.body.dataset.format);
  assert.equal(await p.evaluate(() => window.interruptedAt), '#read/demo-walden');
  assert.equal(new URL(p.url()).hash, '#read/demo-walden');
  assert.equal(await p.locator('.notice').count(), 0);
  await p.reload();
  await p.locator(stage + ' .pdf-sheet canvas').first().waitFor();
  assert.equal(new URL(p.url()).hash, '#read/demo-walden');
  assert.equal(await p.locator('.notice').count(), 0);

  await local(p);
  await interruptPdf(p, 'pagehide');
  await p.locator('input[type=file]').first().setInputFiles(
    ['First.pdf', 'Second.pdf'].map((name) => ({ name, buffer: pdf, mimeType: 'application/pdf' })),
  );
  await p.waitForFunction(() => window.interruptedAt === '#library');
  assert.deepEqual(await records(p), { rows: [], stored: [] });
  assert.equal(new URL(p.url()).hash, '#library');
  assert.equal(await p.locator('.notice').count(), 0);
}
async function checking(p) {
  await local(p);
  // Hold the worker fetch so that a fast machine still tests the pending state.
  await p.evaluate(() => {
    const read = Response.prototype.arrayBuffer;
    Response.prototype.arrayBuffer = async function () {
      if (this.url.includes('/pdf.worker.')) {
        Response.prototype.arrayBuffer = read;
        await new Promise(resolve => { window.finishRead = resolve; });
      }
      return read.call(this);
    };
  });
  await add(p, 'Retry.pdf', damaged);
  await p.locator('.checking[role=status]').filter({ hasText: 'Checking Retry' }).waitFor();
  await p.waitForFunction(() => !!window.finishRead);
  assert.deepEqual(await records(p), { rows: [], stored: [] });
  await p.evaluate(() => window.finishRead());
  await p.locator('.notice').filter({ hasText: 'Could not read Retry.pdf' }).waitFor();
  assert.equal(await p.locator('.checking').count(), 0);
  assert.deepEqual(await records(p), { rows: [], stored: [] });
  await add(p, 'Retry.pdf', pdf);
  await p.locator(stage + ' .pdf-sheet canvas').first().waitFor();
  await p.locator('.checking').waitFor({ state: 'detached' });
  assert.deepEqual((await records(p)).rows.map(row => row.contentHash), [digest(pdf)]);
  await described(p);
}

async function papers(p) {
  await local(p);
  assert.equal(damaged.length, 118);
  const mixed = await PDFDocument.create();
  const page = mixed.addPage();
  page.drawText('Ink before a broken stream');
  const streams = page.node.Contents();
  const c = mixed.context;
  const broken = c.register(c.stream(new Uint8Array(16), { Filter: 'FlateDecode' }));
  streams.push(broken);
  mixed.addPage().drawText('Another page');
  const badArray = Buffer.from(await mixed.save());
  c.delete(broken);
  const missing = Buffer.from(await mixed.save());
  for (const [name, bytes] of [
    ...scans.invalid, ['Damaged.pdf', damaged], ...damagedPages(pdf), ...noInk, ...rejectedPaint, ...invalidLeaves, ['Array.pdf', badArray], ['Missing.pdf', missing],
  ]) {
    await add(p, name, bytes);
    await p.locator('.notice').filter({ hasText: 'Could not read ' + name }).waitFor();
    assert.equal(await p.locator('.checking').count(), 0);
    assert.deepEqual(await records(p), { rows: [], stored: [] });
    await p.reload();
    await p.locator(shelf).waitFor();
    assert.deepEqual(await records(p), { rows: [], stored: [] });
    assert.equal(await p.locator('[data-book]').count(), 0);
    console.log('PASS', p.context().browser().browserType().name(), 'refused', name);
  }
  await add(p, 'Walden.pdf', pdf);
  await p
    .locator(stage + ' .pdf-sheet canvas')
    .first()
    .waitFor();
  assert.match(await p.locator('.scrub-label').textContent(), /Page 1 of 4/);
  assert.deepEqual(
    (await records(p)).rows.map((b) => b.format),
    ['pdf'],
  );
  await described(p);
  await p.reload();
  await p
    .locator(stage + ' .pdf-sheet canvas')
    .first()
    .waitFor();
  await leave(p);
}
async function openPdf(p, bytes, pages) {
  await local(p);
  const calculus = pages === 292;
  await add(p, calculus ? 'Calculus.pdf' : 'Indirect.pdf', bytes);
  if (calculus) await p.locator('.checking').filter({ hasText: 'Checking Calculus' }).waitFor();
  await p.locator(stage + ' .pdf-sheet canvas').first().waitFor({ timeout: calculus ? 150_000 : 50_000 });
  await p.locator('.checking').waitFor({ state: 'detached' });
  if (calculus) assert.match(await p.locator('.scrub-label').textContent(), /Page 8 of 292/);
  await described(p);
  assert.deepEqual((await records(p)).rows.map((b) => [b.contentHash, b.pageCount]), [[digest(bytes), pages]]);
  await p.reload();
  await p.locator(stage + ' .pdf-sheet canvas').first().waitFor();
  await leave(p);
}
async function checkPublication(p, name, bytes, format, title = name.slice(0, name.lastIndexOf('.')), creator, count) {
  await local(p);
  await add(p, name, Buffer.from(bytes));
  const surface = format === 'pdf' ? ' .pdf-sheet canvas' : format === 'epub' ? ' iframe' : ' canvas.paged';
  const ready = async () => {
    await p.locator(stage + surface).first().waitFor();
    // WebKit cancels outstanding blob reads on navigation. Wait for the actual
    // chapter or page artwork, including on the second open after reload.
    if (format === 'epub') await adjacentChapter(p);
    if (surface === ' canvas.paged') await drawn(p);
    const sample = { 'BlackJPEG.pdf': 0, 'RedJPEG.pdf': 255, 'IndirectJPEG.pdf': 0 }[name];
    if (sample !== undefined) {
      const [red, green, blue, alpha] = await p.locator(stage + surface).first().evaluate((canvas) =>
        [...canvas.getContext('2d').getImageData(canvas.width / 2, canvas.height / 2, 1, 1).data]);
      assert.ok(Math.abs(red - sample) < 5 && green < 5 && blue < 5 && alpha === 255,
        name + ' reader pixel ' + [red, green, blue, alpha]);
    }
  };
  await ready();
  await described(p);
  const verify = async () => {
    const { rows } = await records(p);
    assert.equal(rows.length, 1);
    const [book] = rows;
    assert.deepEqual([book.title, book.creator, book.format], [title, creator, format], name);
    if (count) assert.equal(book.pageCount, count);
    if (format === 'pdf') assert.equal(book.contentHash, digest(bytes), name);
  };
  await verify();
  await p.reload();
  await ready();
  await verify();
  await leave(p);
  await p.locator('.shelf [data-book]').filter({ hasText: title }).first().waitFor();
}

async function publications(check) {
  const raw = unzipSync(epub);
  raw['book.opf'] = strToU8(strFromU8(raw['book.opf']).replace('<dc:title>Moby-Dick</dc:title>', '')
    .replace('<dc:creator>Herman Melville</dc:creator>', ''));
  const stated = zipSync({
    ...unzipSync(comic),
    'ComicInfo.xml': strToU8('<ComicInfo><Title>Notes</Title><Writer>Jo Park</Writer><Manga>Yes</Manga></ComicInfo>'),
  });
  const credited = await PDFDocument.create();
  credited.addPage().drawText('Opening page');
  credited.setTitle('Sea');
  credited.setAuthor('Jo Park');
  const original = process.env.READWAN_NULL_PDF;
  const direct = original ? readFileSync(original) : blankLeaves.find(([name]) => name === 'Direct null.pdf')[1];
  const cases = [
    ['Blue Lock - Volume 2.pdf', direct, 'pdf', undefined, undefined, 2],
    ['Star Wars - Heir to the Empire.pdf', indirectPdf(), 'pdf', undefined, undefined, 1],
    ['Harry Potter - Chamber of Secrets.epub', zipSync(raw), 'epub'],
    ...['One Piece - Volume 1', 'The Hobbit - An Unexpected Journey', 'History of Manga - Part 1',
      'Webtoon - Part 1', '海 - 第二巻'].map((name) => [name + '.cbz', comic, 'comic']),
    ['Unrelated - Name.cbz', stated, 'manga', 'Notes', 'Jo Park'],
    ['Unrelated - Name.epub', epub, 'epub', 'Moby-Dick', 'Herman Melville'],
    ['Unrelated - Name.pdf', Buffer.from(await credited.save()), 'pdf', 'Sea', 'Jo Park'],
    ...[...realInk, ...admittedPaint].map(([name, bytes]) => [name, bytes, 'pdf', undefined, undefined, 1]),
    ...scans.valid.map(([name, bytes, count]) => [name, bytes, 'pdf', undefined, undefined, count]),
    ['Moon Panels.pdf', await panelPdf(), 'pdf', undefined, undefined, 4],
    ...blankLeaves.map(([name, bytes]) => [name, bytes, 'pdf', undefined, undefined, 2]),
  ];
  for (let i = 0; i < cases.length; i += 3) {
    await Promise.all(cases.slice(i, i + 3).map(([name, ...args]) =>
      check('publication ' + name, (p) => checkPublication(p, name, ...args))));
  }
}

async function opening(p) {
  await local(p);
  const blank = await PDFDocument.create();
  blank.addPage();
  blank.addPage().drawText('The first words');
  const tail = blank.addPage();
  tail.node.set(PDFName.of('Contents'), blank.context.obj([
    blank.context.register(blank.context.flateStream('  \n')),
    blank.context.register(blank.context.stream('')),
  ]));
  const bytes = Buffer.from(await blank.save());
  await add(p, 'Blank first.pdf', bytes);
  await p.locator(stage + '[data-page="0"] .pdf-sheet canvas').first().waitFor();
  assert.match(await p.locator('.scrub-label').textContent(), /Page 1 of 3/);
  await described(p);
  await p.reload();
  await p.locator(stage + ' .pdf-sheet canvas').first().waitFor();
  assert.deepEqual((await records(p)).rows.map((b) => [b.contentHash, b.pageCount]), [[digest(bytes), 3]]);
  await leave(p);

  const doc = await PDFDocument.create();
  const c = doc.context;
  const pages = Array.from({ length: 24 }, (_, i) => {
    const page = doc.addPage([400, 600]);
    page.drawText(i < 18 ? 'Chapter one: The license grant' : 'Chapter two: Assignment',
      { x: 30, y: 510, size: 16 });
    page.drawText('Substantive text, page ' + (i + 1), { x: 30, y: 450, size: 12 });
    return page;
  });
  const root = c.nextRef(), first = c.nextRef(), last = c.nextRef();
  c.assign(root, c.obj({ Type: 'Outlines', First: first, Last: last, Count: 2 }));
  for (const [ref, name, num, link] of [
    [first, 'License', 0, { Next: last }], [last, 'Assignment', 18, { Prev: first }],
  ]) c.assign(ref, c.obj({
    Title: PDFString.of(name), Parent: root, Dest: [pages[num].ref, PDFName.of('Fit')], ...link,
  }));
  doc.catalog.set(PDFName.of('Outlines'), root);
  await add(p, 'Contract.pdf', Buffer.from(await doc.save()));
  await p.locator(stage + ' .pdf-sheet canvas').first().waitFor();
  assert.match(await p.locator('.scrub-label').textContent(), /Page 1 of 24/);
  await leave(p);

  const calculus = '../landing/dist-try/assets/demo/calculus-made-easy.pdf';
  if (existsSync(calculus)) {
    await add(p, 'Calculus.pdf', readFileSync(calculus));
    await p.locator('.checking').filter({ hasText: 'Checking Calculus' }).waitFor();
    await p.locator(stage + ' .pdf-sheet canvas').first().waitFor({ timeout: 150_000 });
    await p.locator('.checking').waitFor({ state: 'detached' });
    assert.match(await p.locator('.scrub-label').textContent(), /Page 8 of 292/);
    await leave(p);
  }
}

const tab = (p, id) => p.locator('nav [href="#' + id + '"][aria-current=page]').waitFor();
const hash = (p, id) => p.evaluate((id) => { location.hash = id; }, id);

async function routes(p) {
  await answer(p.context(), library());
  await p.goto(site.origin + '/#reading');
  await tab(p, 'reading');
  for (const id of ['library', 'find', 'account', 'reading']) {
    await hash(p, id);
    await tab(p, id);
  }
  await p.goBack();
  await tab(p, 'account');
  await p.goForward();
  await tab(p, 'reading');
  await p.goto(site.origin + '/?demo=1#library');
  await tab(p, 'library');
  await hash(p, 'read/demo-moby-dick');
  await p.locator(stage + ' iframe').waitFor();
  await p.reload();
  await p.locator(stage + ' iframe').waitFor();
  await leave(p);
  await p.goForward();
  await p.locator(stage + ' iframe').waitFor();
  await hash(p, 'account');
  await tab(p, 'account');
  await p.goBack();
  await p.locator(stage + ' iframe').waitFor();
  await p.keyboard.press('Escape');
  await tab(p, 'library');
}

async function tryRoutes(p) {
  const demoSite = await serve('../landing/dist-try');
  try {
    await p.goto(demoSite.url + '/#library');
    await tab(p, 'library');
    assert.equal(p.url(), demoSite.url + '/?demo=1#library');
    await p.goto(demoSite.url + '/');
    await tab(p, 'reading');
    assert.equal(p.url(), demoSite.url + '/?demo=1#reading');
  } finally {
    await demoSite.close();
  }
}

async function drawn(p) {
  for (let attempt = 0; attempt < 30; attempt++) {
    const image = await p.screenshot({ clip: { x: 90, y: 260, width: 210, height: 300 } });
    if ((await sharp(image).stats()).channels[0].stdev > 10) return;
    await p.waitForTimeout(200);
  }
  assert.fail('No comic artwork on screen');
}

async function pictures(p, ext) {
  await local(p);
  await add(p, 'Comic.' + ext, comic);
  await p.locator(stage + ' canvas.paged').waitFor();
  assert.match(await p.locator('.scrub-label').textContent(), /Page 1 of 2/);
  await drawn(p);
  await p.keyboard.press('ArrowRight');
  await p.locator(stage + '[data-page="1"]').waitFor();
  await drawn(p);
  await p.reload();
  await p.locator(stage + '[data-page="1"] canvas.paged').waitFor();
  await drawn(p);
  await leave(p);
}
async function direct(p) {
  // Tab restoration can keep the URL without the old history entries.
  await p.goto(site.origin + '/?demo=1#read/demo-moby-dick');
  await p.locator(stage + ' iframe').waitFor();
  await p.locator('.hud .title').evaluate((button) => button.click());
  await p.locator('.panel:visible').waitFor();
  await p.reload();
  await p.locator(stage + ' iframe').waitFor();
  assert.equal(await p.locator('.panel:visible').count(), 0);
  assert.equal(new URL(p.url()).hash, '#read/demo-moby-dick');
  await leave(p);
  await p.goto(site.origin + '/?demo=1&missing=1#read/missing');
  await p.locator(shelf).waitFor();
  assert.equal(new URL(p.url()).hash, '#library');
}

async function interrupted(p) {
  await p.goto(site.origin + '/?demo=1#read/demo-moby-dick');
  const frame = p.locator(stage + ' iframe');
  await frame.click();
  const controller = p.frames().find((f) => f.url() === 'about:srcdoc');
  await controller.evaluate(() =>
    window.readwanRenderer.current.view.renderer.getContents()[0].doc.querySelector('a').click(),
  );
  await controller.locator('#note.shown').waitFor();
  await p.keyboard.press('Escape');
  await controller.locator('#note-scrim').waitFor({ state: 'hidden' });
  await p.locator('.hud .title').evaluate((button) => button.click());
  await p.locator('.panel:visible').waitFor();
  assert.equal(await p.evaluate(() => document.activeElement.tagName), 'IFRAME');
  await p.keyboard.press('Escape');
  await p.locator('.panel:visible').waitFor({ state: 'hidden' });
  assert.equal(new URL(p.url()).hash, '#read/demo-moby-dick');

  // Force the old page to remain in IndexedDB even on a fast machine.
  await p.evaluate(() => {
    const transaction = IDBDatabase.prototype.transaction;
    IDBDatabase.prototype.transaction = function (stores, mode, ...rest) {
      if (mode === 'readwrite' && stores.includes('progress')) throw Error('Interrupted progress write');
      return transaction.call(this, stores, mode, ...rest);
    };
  });
  await p.keyboard.press('ArrowRight');
  await p.locator('.folio').filter({ hasText: /^2 of / }).waitFor({ state: 'attached' });
  const key = 'readwan-pending:' + JSON.stringify(['demo', 'demo-moby-dick']);
  const pending = await p.evaluate((key) => localStorage.getItem(key), key);
  assert.ok(pending);
  // A first chapter fetch can also fail during WebKit reload. The next attempt
  // must still open the saved location, even though the book has a valid start.
  await p.addInitScript(() => {
    if (location.href !== 'about:srcdoc') return;
    const fetch = window.fetch;
    window.fetch = async (...args) => {
      if (String(args[0]).startsWith('blob:')) {
        window.fetch = fetch;
        throw new TypeError('Interrupted chapter fetch');
      }
      return fetch(...args);
    };
  });
  await p.reload();
  await frame.waitFor();
  await p.waitForFunction((key) => localStorage.getItem(key) === null, key);
  assert.match(await p.locator('.folio').textContent(), /^2 of /);

  // Even a leftover snapshot with a later wall clock cannot undo Start over.
  await p.locator('.hud .title').evaluate((button) => button.click());
  await p.locator('#restart').click();
  await p.locator('.folio').filter({ hasText: /^1 of / }).waitFor({ state: 'attached' });
  await leave(p);
  await p.evaluate(({ key, pending }) => {
    localStorage.setItem(key, JSON.stringify({ ...JSON.parse(pending), updatedAt: Date.now() + 1000 }));
  }, { key, pending });
  await p.locator('[data-book="demo-moby-dick"]').first().click();
  await frame.waitFor();
  // A fresh layout can be saving its own page-one locator after the old epoch was discarded.
  await p.waitForFunction((key) => localStorage.getItem(key) === null, key);
  assert.match(await p.locator('.folio').textContent(), /^1 of /);
}

async function lifecycle(p, width) {
  if (pack)
    await p.route('**/assets/demo/*', async (route) => {
      const path = join(pack, basename(new URL(route.request().url()).pathname));
      if (existsSync(path)) await route.fulfill({ path });
      else await route.continue();
    });
  const target = pack ? 'try-frankenstein' : 'demo-moby-dick';
  const title = pack ? 'Frankenstein' : 'Moby-Dick';
  await p.goto(site.origin + '/?demo=1#library');
  const card = p.locator('[data-book="' + target + '"]').first();
  await card.click();
  await p.locator(stage + ' iframe').waitFor();
  await p.waitForFunction(() => /\d+ of \d+/.test(document.querySelector('.folio')?.textContent));
  const folio = () => p.locator('.folio').textContent();
  const before = await folio();
  if (width < 600) {
    await p.waitForFunction(() => !document.body.classList.contains('controls'));
    await p.touchscreen.tap(width - 48, 410);
  } else await p.keyboard.press('ArrowRight');
  await p.waitForFunction((n) => document.querySelector('.folio').textContent !== n, before);
  const after = await folio();
  assert.equal(parseInt(after), parseInt(before) + 1);
  assert.equal(new URL(p.url()).search + new URL(p.url()).hash, '?demo=1#read/' + target);
  await p.reload();
  await p.locator(stage + ' iframe').waitFor();
  await p.waitForFunction((n) => document.querySelector('.folio').textContent === n, after);
  assert.equal(await p.locator('.hud .title strong').textContent(), title);
  assert.equal(new URL(p.url()).search + new URL(p.url()).hash, '?demo=1#read/' + target);
  if (process.env.SCREENS)
    await p.screenshot({
      path: join(
        process.env.SCREENS,
        p.context().browser().browserType().name() + '-' + width + '-reopened.png',
      ),
    });
  await leave(p);
  await p.reload();
  await p.locator(shelf).waitFor();
  assert.equal(new URL(p.url()).hash, '#library');
  assert.equal(await p.locator('#stage').count(), 0);
  for (const method of ['Escape', 'Back']) {
    await card.click();
    await p.locator(stage).waitFor();
    if (method === 'Escape') {
      await p.locator(stage + ' iframe').click();
      assert.equal(await p.evaluate(() => document.activeElement.tagName), 'IFRAME');
      await p.keyboard.press(method);
    } else await p.goBack();
    await p.locator(shelf).waitFor();
    assert.equal(new URL(p.url()).hash, '#library');
  }
  console.log(title, before, '->', after, 'restored, Library / Escape / Back clean');
}

try {
  for (const engine of [chromium, webkit]) {
    if (process.argv[2] && engine.name() !== process.argv[2]) continue;
    const browser = await engine.launch();
    async function check(name, run, viewport = phone) {
      if (process.argv[3] && !new RegExp(process.argv[3]).test(name)) return;
      const p = await browser.newPage({
        viewport,
        hasTouch: viewport.width < 600,
        serviceWorkers: pack && name.startsWith('reload') ? 'block' : 'allow',
      });
      p.setDefaultTimeout(50_000);
      const errors = [];
      p.on('pageerror', (err) => errors.push(err.message));
      try {
        await run(p);
        assert.deepEqual(errors, []);
        console.log('PASS', engine.name(), name);
      } catch (error) {
        console.error(
          'FAIL',
          engine.name(),
          name,
          p.url(),
          await p
            .locator('body')
            .innerText()
            .then((t) => t.slice(0, 400)),
          errors,
        );
        throw error;
      } finally {
        await p.close();
      }
    }
    try {
      await publications(check);
      for (const [width, height] of [
        [393, 852],
        [402, 874],
        [1280, 860],
      ])
        await check('reload ' + width, (p) => lifecycle(p, width), { width, height });
      await check('direct URL and sheet', direct);
      await check('interrupted write, restart and Escape precedence', interrupted);
      await check('PDF', papers);
      await check('PDF feedback, refusal and retry', checking);
      await check('PDF teardown during open and import', pdfTeardown);
      await check('PDF indirect length, comments and same-line objects', (p) =>
        openPdf(p, indirectPdf({ separator: ' ', comment: ' % comment\n' }), 1));
      const calculus = process.env.READWAN_CALCULUS_PDF;
      if (calculus) await check('PDF Calculus Open and reload', (p) => openPdf(p, readFileSync(calculus), 292));
      await check('PDF blank opening, License and Calculus', opening);
      await check('hash routes and reader history', routes);
      if (existsSync('../landing/dist-try/assets/try.js')) await check('try pack hash routes', tryRoutes);
      for (const ext of ['zip', 'cbz']) await check('comic ' + ext, (p) => pictures(p, ext));
      await check('interrupted EPUB description', interruptedDescription);
      await check('legacy repair', repair);
      for (const order of [
        'zip cbz epub',
        'zip epub cbz',
        'cbz zip epub',
        'cbz epub zip',
        'epub zip cbz',
        'epub cbz zip',
      ])
        await check(order, (p) => permutations(p, order.split(' ')));
    } finally {
      await browser.close();
    }
  }
} finally {
  await site.close();
}
