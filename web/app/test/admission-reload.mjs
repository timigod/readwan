// Run after building the app. READWAN_TRY_DEMO points to the optional five-book try pack.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join, basename } from 'node:path';
import { chromium, webkit } from 'playwright';
import sharp from 'sharp';
import { host } from '../e2e/stand-in.mjs';

const demo = 'dist/assets/demo/';
const epub = readFileSync(demo + 'moby-dick.epub');
const comic = readFileSync(demo + 'low-orbit.cbz');
const pdf = readFileSync(demo + 'walden.pdf');
const damaged = Buffer.concat([pdf.subarray(0, 80), pdf.subarray(-38)]);
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
const phone = { width: 393, height: 852 };
const pack = process.env.READWAN_TRY_DEMO;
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
  if (!(await p.locator('body.controls').count())) await p.locator('.reveal').evaluate((b) => b.click());
  await p.locator('#back').click();
  await p.locator(shelf).waitFor();
  assert.equal(new URL(p.url()).hash, '#library');
  assert.equal(await p.evaluate(() => history.state?.readwanView), undefined);
}
async function permutations(p, order) {
  await local(p);
  for (const ext of order) {
    await add(p, 'Whale.' + ext, epub);
    await prose(p);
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
  await leave(p);
  await records(p, true);
  await p.reload();
  await p.locator('.shelf .format').filter({ hasText: 'Comic' }).waitFor();
  await add(p, 'Correct.epub', epub);
  await prose(p);
  await p.reload();
  await prose(p);
}
async function papers(p) {
  await local(p);
  assert.equal(damaged.length, 118);
  await add(p, 'Damaged.pdf', damaged);
  await p.locator('.notice').filter({ hasText: 'Could not read Damaged.pdf' }).waitFor();
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(await records(p), { rows: [], stored: [] });
    assert.equal(await p.locator('[data-book]').count(), 0);
    if (!i) {
      await p.reload();
      await p.locator(shelf).waitFor();
    }
  }
  await add(p, 'Control.pdf', pdf);
  await p
    .locator(stage + ' .pdf-sheet canvas')
    .first()
    .waitFor();
  assert.match(await p.locator('.scrub-label').textContent(), /Page 1 of 4/);
  assert.deepEqual(
    (await records(p)).rows.map((b) => b.format),
    ['pdf'],
  );
  await p.reload();
  await p
    .locator(stage + ' .pdf-sheet canvas')
    .first()
    .waitFor();
  await leave(p);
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
      for (const [width, height] of [
        [393, 852],
        [402, 874],
        [1280, 860],
      ])
        await check('reload ' + width, (p) => lifecycle(p, width), { width, height });
      await check('direct URL and sheet', direct);
      await check('interrupted write, restart and Escape precedence', interrupted);
      await check('PDF', papers);
      for (const ext of ['zip', 'cbz']) await check('comic ' + ext, (p) => pictures(p, ext));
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
