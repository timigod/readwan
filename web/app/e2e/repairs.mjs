// One walk for each defect that once reached a reader. Every walk has its own server, library
// state and browser profile, so they run side by side.
// Usage: node e2e/repairs.mjs [pattern matched against "browser walk"]
import { bin, bookPath, books, build, fill, serve, stop } from './harness.mjs';
import { cpSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { createServer, request } from 'node:http';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';

const temp = mkdtempSync(join(tmpdir(), 'rw-repairs-'));
const [MANGA, WEBTOON, COMIC, EPUB, PDF] = books;
const desktop = { viewport: { width: 1280, height: 820 } },
  phone = { viewport: { width: 390, height: 844 }, hasTouch: true },
  tablet = { viewport: { width: 820, height: 1180 }, hasTouch: true };

// --- Moving around -----------------------------------------------------------

async function shelf(p, url) {
  await p.goto(url);
  await p.locator('.shelf').waitFor();
}
async function open(p, title) {
  await p.locator('.shelf strong').getByText(title, { exact: true }).first().click();
  await p.locator('#stage[data-ready]').waitFor();
}
const press = (p, x, y, touch) => (touch ? p.touchscreen.tap(x, y) : p.mouse.click(x, y));
const middle = (p) => [p.viewportSize().width / 2, p.viewportSize().height / 2];
async function controls(p, touch) {
  if (!(await p.locator('.controls').count())) await press(p, ...middle(p), touch);
  await p.locator('.controls .hud.top').waitFor();
}
async function back(p, touch) {
  await controls(p, touch);
  await p.locator('#back').click();
  await p.locator('.shelf').waitFor();
}
async function contents(p, touch) {
  await controls(p, touch);
  await p.locator('.hud .title').click();
  await p.locator('.panel .toc').waitFor();
}
const stage = (p) => p.locator('#stage').evaluate((el) => ({ ...el.dataset }));
const book = (p) => p.frames().find((f) => f.url() === 'about:srcdoc');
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
async function until(read, done, what) {
  for (let i = 0; i < 150; i++) {
    const value = await read();
    if (done(value)) return value;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw Error('Timed out: ' + what);
}
async function highlight(p, body) {
  const ctrl = book(p);
  await ctrl.evaluate(() => {
    const doc = window.readwanRenderer.current.view.renderer.getContents()[0].doc;
    const range = doc.createRange();
    range.selectNodeContents(doc.querySelectorAll('p')[1]);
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
  await ctrl.evaluate(() =>
    window.readwanRenderer.current.view.renderer.getContents()[0].doc.getSelection().removeAllRanges(),
  );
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
}

// --- Walks -------------------------------------------------------------------

const walks = {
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
      await p.locator('.shelf').waitFor();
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
    await p.locator('.shelf').waitFor();
    await gone.waitFor({ state: 'hidden' });
    // The manga is refused page by page, by the worker that decodes them.
    await p.locator('.shelf strong').getByText(MANGA, { exact: true }).click();
    await gone.waitFor();
    await p.evaluate(() => history.back());
    await p.locator('.shelf').waitFor();

    const after = await held();
    assert.deepEqual(after, before);
    assert.equal(await p.evaluate(() => localStorage.getItem('readwan-locked')), null);
    await p.locator('.shelf strong').getByText('low-orbit', { exact: true }).click();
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
    // The shelf still lists the comic, and the server no longer has it.
    answers['/api/library'] = (status, body) => {
      const json = JSON.parse(body);
      json.items.push({ ...json.items[0], editionId: 'f'.repeat(32), title: COMIC, format: 'comic' });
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
      const dialog = ctrl.locator('dialog[open]');
      const { width, height } = device.viewport;
      for (const shown of [false, true]) {
        if (shown) await p.locator('.reveal').evaluate((el) => el.click());
        assert.equal(await p.locator('.controls').count(), Number(shown));
        await press(p, ...(await steady(where)), touch);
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
      await p.keyboard.press('Escape');
      await p.locator('.controls').waitFor({ state: 'detached' });
      await press(p, ...(await steady(where)), touch);
      await dialog.locator('button').click();
      await ctrl.locator('dialog').waitFor({ state: 'detached' });
    }
  },

  async 'browser back'({ start, context }) {
    const answers = {};
    const url = await start({ answers });
    const p = await context(desktop);
    await shelf(p, url);
    const length = () => p.evaluate(() => history.length);
    const first = await length();
    for (const [title, tab] of [
      [COMIC, 'Reading'],
      [EPUB, 'Library'],
    ]) {
      await p.locator('nav').getByText(tab, { exact: true }).click();
      await open(p, title);
      assert.equal(await length(), first + 1);
      await p.evaluate(() => history.back());
      await p.locator('.shelf').waitFor();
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
    await p.reload();
    await p.locator('.shelf').waitFor();
    await until(
      () => p.evaluate(() => history.state),
      (s) => s === null,
      'the entry of the open book to be left',
    );
    await p.locator('.shelf').waitFor();
    // A book that cannot be opened leaves nothing behind either.
    answers.file = () => [500, ''];
    await p.locator('.shelf strong').getByText(PDF, { exact: true }).first().click();
    await p.getByText('This file could not be opened.').waitFor();
    await p.locator('.shelf').waitFor();
    assert.equal(await p.evaluate(() => history.state), null);
    // Switching samples stays on one entry.
    await shelf(p, url + '/?demo=1');
    const demo = await length();
    await open(p, MANGA);
    await p.locator('.demo button').getByText('Webtoon', { exact: true }).click();
    await p.locator('#stage[data-ready] .strip').waitFor();
    assert.equal(await length(), demo + 1);
    await p.evaluate(() => history.back());
    await p.locator('.shelf').waitFor();
  },

  async 'pdf place'({ start, context }) {
    const url = await start();
    for (const device of [phone, desktop]) {
      const touch = !!device.hasTouch;
      const p = await context(device);
      await shelf(p, url);
      await open(p, PDF);
      const top = () => p.locator('#pdf').evaluate((el) => el.scrollTop);
      for (const offset of [280, 900]) {
        await p.locator('#pdf').evaluate((el, y) => (el.scrollTop = y), offset);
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
          .evaluate((el) => el.scrollTop / (el.scrollHeight - el.clientHeight));
        assert(Math.abs(fraction - again.fraction) < 0.002);
      }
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
      await p.getByText(/^Back to \d+%$/).waitFor();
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
        p.locator('.scrub-label').evaluate((el) => [...el.children].map((e) => e.textContent));
      const next = () => book(p).evaluate(() => window.readwanRenderer.current.view.next());
      // The second device resumes at the end, where the first one stopped.
      assert.deepEqual(await label(), i ? [(await label())[0], '0% left'] : ['p. 1', '100% left']);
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
      await until(label, ([page, left]) => page === 'p. 1' && left === '100% left', 'the first page');
      await p.locator('.panel').waitFor({ state: 'hidden' });
      await steady(label);
      await back(p, touch);
      const row = p.locator('.now').locator('article, li').filter({ hasText: EPUB });
      assert.match(await row.textContent(), /0% read/);
      assert.doesNotMatch(await row.textContent(), /[1-9]\d*% read/);

      // From the first page, across the chapter boundary, to the last.
      await open(p, EPUB);
      const seen = [];
      const chapters = new Set();
      for (let turn = 0; turn < 60; turn++) {
        const [page] = await steady(label);
        seen.push(Number(page.match(/^p\. (\d+)$/)?.[1]));
        chapters.add(
          await book(p).evaluate(() => window.readwanRenderer.current.view.renderer.getContents()[0].index),
        );
        if (+(await stage(p)).fraction === 1) break;
        await next();
      }
      assert.equal(seen[0], 1);
      assert.equal(chapters.size, 2, 'Cetology and Notes');
      assert(
        seen.every((n, i) => n > 0 && (!i || n >= seen[i - 1])),
        seen.join(' '),
      );
      assert(seen.at(-1) > 1, seen.join(' '));
      assert.deepEqual((await label())[1], '0% left');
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
    await p.locator('nav').getByText('Devices', { exact: true }).click();
    await p.getByText('Connect another device').click();
    assert.equal(await p.locator('[data-key=kobo]').count(), 0);
    const tiles = await p.locator('.tiles').boundingBox(),
      account = await p.locator('[data-key=back]').boundingBox();
    assert(account.y - tiles.y - tiles.height >= 16);
    await p.locator('nav').getByText('Reading', { exact: true }).click();
    await open(p, MANGA);
    await controls(p, true);
    assert.equal(await p.locator('.scrub-label span').last().textContent(), '1 page left');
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
    const mark = await p.locator('.masthead .wordmark').boundingBox(),
      stamp = await p.locator('.stamp').boundingBox();
    assert(stamp.x - mark.x - mark.width >= 12, 'space between the name and the Offline label');
  },
};

/**
 * Stands in front of a server and changes some of its answers. Playwright can do that too, but in
 * WebKit it does not see the requests of a page that has a service worker.
 */
async function between(url, answers, proxies) {
  const proxy = createServer((req, res) => {
    const path = req.url.split('?')[0];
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
    onward.on('error', () => res.destroy());
    req.pipe(onward);
  });
  proxies.push(proxy);
  await once(proxy.listen(0, '127.0.0.1'), 'listening');
  return 'http://127.0.0.1:' + proxy.address().port;
}

async function strip(heights) {
  const { default: sharp } = await import('sharp');
  const { zipSync } = await import('fflate');
  const pages = {};
  for (const [i, height] of heights.entries())
    pages[`${i + 1}.jpg`] = await sharp({
      create: { width: 400, height, channels: 3, background: { r: 60 * i, g: 120, b: 200 - 40 * i } },
    })
      .jpeg()
      .toBuffer();
  return {
    name: 'Parts.cbz',
    mimeType: 'application/zip',
    buffer: Buffer.from(zipSync(pages, { level: 0 })),
  };
}

// --- Running them ------------------------------------------------------------

async function walk(browser, name) {
  const id = `${browser.name()} ${name}`,
    slug = id.replaceAll(' ', '-');
  const contexts = [],
    servers = [],
    proxies = [],
    errors = [];
  const start = async ({ data, library, password, answers, args = [] } = {}) => {
    if (!data) cpSync(join(temp, 'data'), (data = join(temp, slug)), { recursive: true });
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
      password ? { READWAN_PASSWORD: password } : {},
    );
    servers.push(child);
    return answers ? between(url, answers, proxies) : url;
  };
  const context = async (device) => {
    const c = await browser.launchPersistentContext(join(temp, `${slug}-profile-${contexts.length}`), {
      ...device,
      headless: true,
    });
    contexts.push(c);
    const p = c.pages()[0] ?? (await c.newPage());
    p.setDefaultTimeout(20000);
    p.on('pageerror', (e) => errors.push(e.message));
    return p;
  };
  const began = Date.now();
  try {
    await walks[name]({ start, context, browser });
    assert.deepEqual(errors, []);
    console.log(`PASS ${id} (${Math.round((Date.now() - began) / 1000)}s)`);
    return true;
  } catch (e) {
    console.log(`FAIL ${id}`, e, errors);
    const p = contexts.at(-1)?.pages()[0];
    const shot = join(process.env.BB_THREAD_STORAGE ?? tmpdir(), slug + '.png');
    await p?.screenshot({ path: shot }).then(
      () => console.log(shot),
      () => {},
    );
    return false;
  } finally {
    await Promise.all(contexts.map((c) => c.close()));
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
