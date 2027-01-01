import { createServer } from 'node:http';
import { bin, books, build, fill, serve, stop, toLibrary } from './harness.mjs';
import { friendWalk } from './friends.mjs';
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';
import { check } from './check.mjs';
const temp = mkdtempSync(join(tmpdir(), 'rw-m1-'));
const password = randomUUID(),
  children = [];
const webhook = createServer((req, res) => {
  req.resume();
  res.writeHead(204).end();
});
webhook.listen(0, '127.0.0.1');
await once(webhook, 'listening');
const library = join(temp, 'library');
async function server(friends = false, origin = 'https://books.example.org', instance = 'local', port = '0') {
  const args = ['--bind', '127.0.0.1:' + port, '--data-dir', join(temp, friends ? 'friends' : instance)];
  if (friends) args.push('--mode', 'friends', '--public-url', origin, '--vapid-public-key', 'auto');
  else args.push('--library-dir', library, '--opds-enabled');
  if (friends || instance.includes('1280'))
    args.push('--request-webhook-url', 'http://127.0.0.1:' + webhook.address().port + '/receive');
  const { child, url } = await serve(args, friends ? {} : { READWAN_PASSWORD: password });
  children.push(child);
  return url;
}
async function run(browser, viewport, url, friends) {
  const name = browser.name() + '-' + viewport.width;
  const context = await browser.launchPersistentContext(join(temp, name), { viewport, headless: true });
  const p = context.pages()[0] ?? (await context.newPage());
  p.setDefaultTimeout(24000);
  const errors = [],
    calls = [];
  p.on('console', (msg) => {
    if (msg.type() === 'error') {
      if (
        /^Failed to load resource: .*401/.test(msg.text()) &&
        ['/api/account', '/books/foo'].includes(new URL(msg.location().url).pathname)
      ) {
        console.log('Expected authentication refusal', new URL(msg.location().url).pathname);
        return;
      }
      errors.push(msg.text().slice(0, 160));
      console.log('console', errors.at(-1), msg.location().url.slice(0, 90));
    }
  });
  p.on('pageerror', (e) => {
    errors.push(e.message);
    console.log('page', e.name, e.message, e.stack?.slice(0, 450));
  });
  p.on('request', (r) => {
    const path = new URL(r.url()).pathname;
    if (path.startsWith('/api/')) calls.push(path);
  });
  const click = (text) => p.getByText(text, { exact: true }).first().click();
  const wait = (selector) => p.locator(selector).first().waitFor({ state: 'visible' });
  const controls = async () => {
    if (!(await p.locator('.controls').count())) await p.mouse.click(viewport.width / 2, viewport.height / 2);
    await wait('.hud.top');
  };
  const back = async () => {
    // The opening controls can disappear between the visibility check and the click.
    if (!(await p.locator('body.controls').count())) await p.mouse.click(28, 22);
    await p.locator('#back').click({ timeout: 3500 }).catch(async error => {
      if (error.name !== 'TimeoutError') throw error;
      if (!(await p.locator('body.reader').count())) return;
      await p.locator('.hud.top').waitFor({ state: 'hidden' });
      await p.mouse.click(28, 22);
      await p.locator('#back').click();
    });
    await toLibrary(p);
  };
  const open = async (title) => {
    await p.locator('.shelf strong').getByText(title, { exact: true }).first().click();
    await wait('#stage[data-ready]');
    await check(p);
  };
  try {
    console.log(name, 'gate');
    await p.goto(friends + '/books/foo');
    await wait('.plate');
    await check(p);
    assert.deepEqual(calls, ['/api/auth/capabilities']);
    await p.goto(url + '/books/foo');
    await p.locator('#password').fill(password);
    await click('Sign in');
    await toLibrary(p);
    await check(p);
    await click('Account');
    await wait('#devices .setting');
    await check(p);
    assert.equal(await p.locator('[data-key=friends]').count(), 0);
    assert.equal(await p.locator('[data-key=requests]').count(), Number(viewport.width === 1280));
    if (viewport.width === 1280) {
      await click('Requests');
      await p.getByLabel('Title', { exact: true }).fill('Test request');
      const created = p.waitForResponse(
        (r) => r.url().endsWith('/api/requests') && r.request().method() === 'POST',
      );
      await p.getByRole('button', { name: 'Ask for a title' }).click();
      assert.equal((await created).status(), 201);
      await wait('select');
      await p.locator('select').selectOption('approved');
      await p.waitForFunction(() => document.querySelector('option[selected]')?.value === 'approved');
      await check(p);
      await p.locator('[data-key=back]').click();
    }
    await click('Connect an e-reader or app');
    await click('Other apps');
    await check(p);
    assert.equal(await p.locator('.steps [data-app-label]').count(), 1);
    await click('Create app password');
    await wait('.copy');
    await check(p);
    await click('Library');
    await wait('.search');
    await p.locator('.search input').fill('Harbour');
    assert.equal(await p.locator('.shelf li').count(), 1);
    await p.locator('.search input').fill('');
    await click('Books');
    assert.equal(await p.locator('.shelf li').count(), 2);
    await click('All');
    console.log(name, 'manga');
    await open(books[0]);
    await wait('.paged');
    await p.keyboard.press('ArrowLeft');
    await wait('#stage[data-page="1"]');
    await controls();
    await p.locator('.aa').click();
    await check(p);
    // The one switch for it is in the bar under the page.
    assert.equal(await p.locator('.panel #guided').count(), 0);
    await p.locator('.panel header button').click();
    await controls();
    await p.locator('#guided').click();
    await wait('#stage[data-guided=true]');
    await p.evaluate(() => document.activeElement.blur());
    if (await p.locator('#stage[data-panel="0"]').count()) {
      await p.keyboard.press('ArrowLeft');
      await wait('#stage[data-panel="1"]');
    }
    await controls();
    await p.locator('.hud .title').click();
    await click('Save offline');
    await wait('#save:disabled');
    await p.waitForFunction(async () => {
      const root = await navigator.storage.getDirectory();
      const dir = await root.getDirectoryHandle('readwan');
      for await (const [name] of dir.entries()) if (name.length === 64) return true;
    });
    await p.locator('.panel header button').click();
    await back();
    await p.waitForFunction(async () => {
      const s = await (await fetch('/api/sync/state')).json();
      return s.progress.some((row) => row.resumeLocator.canonical === 'p:1');
    });
    await p.goto(url + '/signin.html', { waitUntil: 'commit' });
    await toLibrary(p);
    await p.reload();
    await toLibrary(p);
    await open(books[0]);
    await wait('#stage[data-page="1"]');
    await back();
    console.log(name, 'webtoon');
    await open(books[1]);
    await wait('.strip canvas');
    // The next segment is decoded before scrolling. Count layout reads after
    // mounting so a progress callback can't silently reintroduce forced layout.
    await p.locator('.strip canvas').nth(1).waitFor();
    const expected = await p.locator('.strip').evaluate((s) => {
      // What comes after the last picture is not a part of the story.
      const range = s.querySelector('.column').offsetHeight - s.clientHeight;
      const top = Math.min(600, Math.floor(range / 2));
      s.dataset.reads = '0';
      for (const key of ['scrollHeight', 'clientHeight']) {
        const read = Object.getOwnPropertyDescriptor(Element.prototype, key).get;
        Object.defineProperty(s, key, {
          configurable: true,
          get() {
            s.dataset.reads = String(+s.dataset.reads + 1);
            return read.call(s);
          },
        });
      }
      s.scrollTop = top;
      return top / range;
    });
    assert(expected > 0);
    await p.waitForFunction(
      (f) => Math.abs(+document.querySelector('#stage').dataset.fraction - f) < 0.001,
      expected,
    );
    assert.equal(await p.locator('.strip').getAttribute('data-reads'), '0');
    await p.locator('.strip').evaluate((s) => {
      delete s.clientHeight;
      delete s.scrollHeight;
      s.scrollTop = s.scrollHeight;
    });
    await p.waitForFunction(() => +document.querySelector('#stage').dataset.fraction === 1);
    // Two back-to-back programmatic scrolls can coalesce scrollend. The
    // engine protects against accidental taps for up to SCROLL_STUCK_MS (1s).
    await p.waitForTimeout(1100);
    await p.waitForFunction(
      async (title) => {
        const { items } = await (await fetch('/api/library')).json();
        return items.find((b) => b.title === title)?.progress?.resumeLocator.fraction === 1;
      },
      books[1],
      { polling: 100 },
    );
    await back();
    console.log(name, 'comic');
    await open(books[2]);
    if (Math.min(viewport.width, viewport.height) >= 700) {
      await wait('#stage[data-guided=false]');
      await controls();
      await p.locator('#guided').click();
    }
    await wait('#stage[data-guided=true][data-panel="0"]');
    await controls();
    await p.locator('#guided').click();
    await wait('#stage[data-guided=false][data-panel=null]');
    await p.evaluate(() => document.activeElement.blur());
    await p.keyboard.press('ArrowRight');
    await wait('#stage[data-page="1"]');
    await back();
    console.log(name, 'epub');
    await open(books[3]);
    const ctrl = p.frames().find((f) => f.url() === 'about:srcdoc');
    assert(ctrl);
    await ctrl.evaluate(() => window.readwanRenderer.whenPreloaded());
    assert.equal(
      await ctrl.evaluate(() => window.readwanRenderer.current.view.renderer.getContents().length),
      2,
    );
    assert(p.frames().some((f) => f.url().includes('/render-epub/')));

    await ctrl.evaluate(() =>
      window.readwanRenderer.current.view.renderer.getContents()[0].doc.querySelector('a').click(),
    );
    await ctrl.locator('#note-scrim').waitFor({ state: 'visible' });
    await ctrl.waitForFunction(() =>
      document
        .querySelector('#note foliate-view')
        ?.renderer.getContents()[0]
        ?.doc.body.innerText.includes('Lamatins'),
    );
    await ctrl.locator('#note-scrim').click({ position: { x: 6, y: 110 } });
    await ctrl.evaluate(() => {
      const doc = window.readwanRenderer.current.view.renderer.getContents()[0].doc;
      const range = doc.createRange();
      range.selectNodeContents(doc.querySelectorAll('p')[1]);
      doc.getSelection().removeAllRanges();
      doc.getSelection().addRange(range);
    });
    await wait('.inks');
    await p.locator('#note').click();
    await p.locator('#pop textarea').fill('Test note');
    await click('Save note');
    await p.waitForFunction(async () => {
      const state = await (await fetch('/api/sync/state')).json();
      return state.annotations.some(
        (a) => a.body === 'Test note' && JSON.parse(a.anchor).cfiRange && a.quote,
      );
    });
    await ctrl.waitForFunction(() =>
      window.readwanRenderer.current.view.renderer.getContents()[0].overlayer.element.querySelector('rect'),
    );
    await ctrl.evaluate(() =>
      window.readwanRenderer.current.view.renderer.getContents()[0].doc.getSelection().removeAllRanges(),
    );
    // Single tap on an inline image does not hijack reading; double tap opens zoom.
    await ctrl.evaluate(async () => {
      const { view } = window.readwanRenderer.current;
      const [{ index, doc }] = view.renderer.getContents();
      const img = doc.querySelector('img');
      await view.renderer.goTo({ index, anchor: () => img });
      const r = img.getBoundingClientRect();
      const opts = {
        bubbles: true,
        isPrimary: true,
        button: 0,
        pointerType: 'touch',
        clientX: r.left + r.width / 2,
        clientY: r.top + r.height / 2,
      };
      img.dispatchEvent(new PointerEvent('pointerdown', opts));
      img.dispatchEvent(new PointerEvent('pointerup', opts));
    });
    await p.waitForTimeout(320);
    assert.equal(await ctrl.locator('dialog[open] img').count(), 0);
    await ctrl.evaluate(async () => {
      const { view } = window.readwanRenderer.current;
      const [{ index, doc }] = view.renderer.getContents();
      const img = doc.querySelector('img');
      await view.renderer.goTo({ index, anchor: () => img });
      const r = img.getBoundingClientRect();
      const opts = {
        bubbles: true,
        isPrimary: true,
        button: 0,
        pointerType: 'touch',
        clientX: r.left + r.width / 2,
        clientY: r.top + r.height / 2,
      };
      img.dispatchEvent(new PointerEvent('pointerdown', opts));
      img.dispatchEvent(new PointerEvent('pointerup', opts));
      await new Promise((done) => setTimeout(done, 60));
      img.dispatchEvent(new PointerEvent('pointerdown', opts));
      img.dispatchEvent(new PointerEvent('pointerup', opts));
    });
    await ctrl.locator('dialog[open] img').waitFor();
    await ctrl.locator('dialog button').click();
    await ctrl.evaluate(async () => {
      await window.readwanRenderer.current.view.goTo(0);
      await window.readwanRenderer.current.view.next();
    });
    await p.waitForFunction(() => +document.querySelector('#stage').dataset.fraction > 0);
    assert(
      await ctrl.evaluate(async () => {
        const view = window.readwanRenderer.current.view;
        // The chapter after this one is laid out ahead of time, as soon as there is time for it.
        for (const end = performance.now() + 10000; view.renderer.getContents().length < 2;) {
          if (performance.now() > end) throw Error('Nothing was laid out ahead of time');
          await new Promise(requestAnimationFrame);
        }
        const next = view.renderer.getContents()[1].doc;
        await view.goTo('note.xhtml');
        const current = view.renderer.getContents()[0];
        return current.doc === next && current.index === 1 && current.doc.body.innerText.includes('Lamatins');
      }),
    );
    await back();
    console.log(name, 'pdf');
    await open(books[4]);
    await wait('.pdf-sheet canvas:not(.preview)');
    await wait('.textLayer span');
    assert(
      await p
        .locator('.pdf-sheet canvas:not(.preview)')
        .evaluateAll((nodes) => nodes.every((c) => c.width <= 1024 && c.height <= 1024)),
    );
    await controls();
    await p.locator('.aa').click();
    await p.locator('#crop').click();
    await wait('#crop[aria-checked=true]');
    await p.getByLabel('Larger').click();
    await wait('output');
    await p.waitForFunction(() => document.querySelector('output')?.value === '125%');
    // The short sample can fit all four cropped pages on a tall screen.
    await p.locator('#crop').click();
    await wait('#crop[aria-checked=false]');
    await p.locator('.panel header button').click();
    await p.locator('#pdf').evaluate((s) => (s.scrollTop = s.scrollHeight));
    await p.waitForFunction(() => Number(document.querySelector('#stage').dataset.page) > 0);
    await back();
    console.log(name, 'offline');
    await p.evaluate(async () => {
      await navigator.serviceWorker.ready;
      // Samples are cached on demand. Fetch the books and covers before going offline.
      const samples = await (await fetch('/assets/demo/books.json')).json();
      for (const { file, cover } of samples) {
        for (const path of [file, cover]) {
          const response = await fetch(path);
          if (!response.ok || !(await response.arrayBuffer()).byteLength) throw Error(path);
        }
      }
    });
    await stop(children.at(-1));
    if (browser === chromium) await context.setOffline(true);
    await p.goto(url + '/?cold=1', { waitUntil: 'domcontentloaded' });
    await toLibrary(p);
    await open(books[0]);
    await wait('#stage[data-page="1"]');
    await p.keyboard.press('ArrowRight');
    await wait('#stage[data-page="0"]');
    await back();
    const startDemo = calls.length;
    await p.goto(url + '/?demo=1');
    await toLibrary(p);
    await open(books[0]);
    await wait('.paged');
    if (viewport.width === 390) {
      for (const [i, selector] of [
        [1, '.strip canvas'],
        [2, '.paged'],
        [3, 'iframe'],
        [4, '.pdf-sheet canvas:not(.preview)'],
      ]) {
        await p.locator('.demo button').nth([1, 2, 3, 0, 4][i]).click();
        await wait('#stage[data-ready]');
        await wait(selector);
        await check(p);
      }
    }
    await back();
    await p.evaluate(async () => {
      const file = new File([await (await fetch('/assets/demo/low-orbit.cbz')).blob()], 'My comic.zip');
      const dataTransfer = new DataTransfer();
      dataTransfer.items.add(file);
      document.dispatchEvent(new DragEvent('drop', { dataTransfer, bubbles: true, cancelable: true }));
    });
    await wait('#stage[data-ready]');
    await back();
    assert.equal(calls.length, startDemo);
    await p.goto(url + '/?local=1');
    await toLibrary(p);
    await p.locator('input[type=file]').first().setInputFiles('dist/assets/demo/moonlit-laundry.cbz');
    await wait('.strip canvas');
    await back();
    assert.equal(calls.length, startDemo);
    await server(false, undefined, name + '-data', new URL(url).port);
    if (browser === chromium) await context.setOffline(false);
    await p.goto(url);
    await toLibrary(p);
    await p.waitForFunction(async () => {
      const state = await (await fetch('/api/sync/state')).json();
      return state.progress.some(
        (row) =>
          row.resumeLocator.canonical === 'p:0' &&
          row.furthestLocator.canonical === 'p:1' &&
          row.resumeExplicit,
      );
    });
    await p.evaluate(() =>
      fetch('/api/account/logout', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      }).then(() => true),
    );
    await p.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await wait('.plate');
    await p.waitForFunction(
      async () =>
        !localStorage.getItem('readwan-locked') &&
        !(await caches.keys()).length &&
        !(await indexedDB.databases()).some((x) => x.name.startsWith('readwan')) &&
        (await (async () => {
          const root = await navigator.storage.getDirectory();
          for await (const [key] of root.entries()) if (key === 'readwan') return false;
          return true;
        })()),
    );
    assert.deepEqual(errors, []);
    console.log(name, 'PASS');
  } catch (e) {
    console.log(
      'state',
      await p.evaluate(() => [
        document.body.className,
        document.querySelector('#stage')?.outerHTML.slice(0, 100),
        document.body.innerText.slice(0, 170),
      ]),
      p.frames().map((f) => f.url().split('#')[0].slice(0, 85)),
    );
    await p.screenshot({ path: join(process.env.READWAN_E2E_LOG_DIR ?? tmpdir(), name + '.png') });
    throw e;
  } finally {
    await context.close();
  }
}
try {
  build();
  if (!process.argv[2] || process.argv[2] === 'friends') await friendWalk({ temp, bin, server });
  if (process.argv[2] !== 'friends') {
    await fill(library, join(temp, 'local'));
    const friends = await server(true);
    for (const browser of [chromium, webkit])
      for (const [width, height] of [
        [390, 844],
        [768, 1024],
        [1280, 820],
      ]) {
        if (process.argv[2] && !new RegExp(process.argv[2]).test(browser.name() + '-' + width)) continue;
        const instance = browser.name() + '-' + width + '-data';
        cpSync(join(temp, 'local'), join(temp, instance), { recursive: true });
        const url = await server(false, undefined, instance);
        try {
          await run(browser, { width, height }, url, friends);
        } catch (e) {
          process.exitCode = 1;
          console.error(e);
        }
        await stop(children.at(-1));
      }
  }
} finally {
  webhook.close();
  for (const child of children) await stop(child);
  rmSync(temp, { recursive: true, force: true });
}
