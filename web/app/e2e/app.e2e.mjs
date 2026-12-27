import { createServer } from 'node:http';
import { friendWalk } from './friends.mjs';
import { execFileSync, spawn } from 'node:child_process';
import { cpSync, mkdtempSync, mkdirSync, copyFileSync, rmSync, readFileSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { tmpdir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { zipSync, unzipSync } from 'fflate';
import { writeFileSync } from 'node:fs';
import { chromium, webkit } from 'playwright';
import { checkFriendCopyForBannedJargon } from '../../../packages/core/interaction-contract.ts';
process.chdir(resolve(import.meta.dirname, '..'));
const temp = mkdtempSync(join(tmpdir(), 'rw-m1-')),
  dist = resolve('dist'),
  bin = resolve('../../target/debug/readwan');
const env = {
  ...process.env,
  RUSTUP_HOME: '/home/bo/.rustup',
  CARGO_HOME: '/home/bo/.cargo',
  PATH: '/home/bo/.cargo/bin:' + process.env.PATH,
  CARGO_BUILD_JOBS: '4',
};
process.env.PLAYWRIGHT_BROWSERS_PATH = '/home/bo/.cache/ms-playwright';
const password = randomUUID(),
  children = [];
const webhook = createServer((req, res) => {
  req.resume();
  res.writeHead(204).end();
});
webhook.listen(0, '127.0.0.1');
await once(webhook, 'listening');
const books = ['Harbour Cat', 'Moonlit Laundry', 'Low Orbit', 'Moby-Dick', 'Field Notes'];
const files = ['harbour-cat.cbz', 'moonlit-laundry.cbz', 'low-orbit.cbz', 'moby-dick.epub', 'walden.pdf'];
const library = join(temp, 'library');
async function stop(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const command = execFileSync('ps', ['-o', 'pid,ppid,cmd', '-p', String(child.pid)], { encoding: 'utf8' });
  assert(command.includes(bin));
  child.kill('SIGTERM');
  await once(child, 'exit');
}
async function server(friends = false, origin = 'https://books.example.org', instance = 'local', port = '0') {
  const args = [
    '--bind',
    '127.0.0.1:' + port,
    '--data-dir',
    join(temp, friends ? 'friends' : instance),
    '--web-dir',
    dist,
  ];
  if (friends) args.push('--mode', 'friends', '--public-url', origin);
  else {
    args.push('--library-dir', library, '--opds-enabled');
    if (instance.includes('1280'))
      args.push('--request-webhook-url', 'http://127.0.0.1:' + webhook.address().port + '/receive');
  }
  const child = spawn(bin, ['serve', ...args], {
    env: friends ? env : { ...env, READWAN_PASSWORD: password },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  children.push(child);
  const line = await Promise.race([
    once(child.stdout, 'data').then(([buf]) => String(buf)),
    once(child, 'exit').then(() => {
      throw Error('Server stopped');
    }),
  ]);
  return line.match(/http:\/\/127.0.0.1:\d+/)[0];
}
async function check(p) {
  const { text, width, contrast, problems } = await p.evaluate(() => {
    const themes = ['paper', 'warm', 'sepia', 'oled-dark'];
    const out = { problems: [], contrast: {}, readings: 0 };
    const rgba = (text) => {
      const n = text.startsWith('color(srgb')
        ? text.match(/[\d.]+/g).map((v, i) => (i < 3 ? v * 255 : +v))
        : (text.match(/[\d.]+/g) ?? [0, 0, 0, 0]).map(Number);
      return [n[0], n[1], n[2], n[3] ?? 1];
    };
    const over = (top, under) =>
      top
        .slice(0, 3)
        .map((v, i) => v * top[3] + under[i] * (1 - top[3]))
        .concat(1);
    const light = (c) => {
      const [r, g, b] = c.slice(0, 3).map((v) => {
        v /= 255;
        return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const ratio = (a, b) => {
      const x = light(a),
        y = light(b);
      return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
    };
    const name = (el) =>
      `${el.tagName.toLowerCase()}${el.className && typeof el.className === 'string' ? `.${el.className.split(' ')[0]}` : ''} "${(el.getAttribute('aria-label') || el.textContent).trim().slice(0, 32)}"`;
    const chain = (el) => {
      const list = [];
      for (let e = el; e; e = e.parentElement) list.push(e);
      return list;
    };
    const visible = (el) => {
      const r = el.getBoundingClientRect(),
        s = getComputedStyle(el);
      return (
        r.width > 1 &&
        r.height > 1 &&
        s.visibility !== 'hidden' &&
        !el.closest('.sr, .reveal, [hidden]') &&
        r.right > 0 &&
        r.left < innerWidth
      );
    };

    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT),
      texts = new Set();
    while (walker.nextNode()) {
      const el = walker.currentNode.parentElement;
      if (walker.currentNode.data.trim() && !el.closest('script, style, #pdf, .paged, .strip') && visible(el))
        texts.add(el);
    }
    const before = document.documentElement.dataset.theme;
    for (const theme of themes) {
      document.documentElement.dataset.theme = theme;
      let worst = { ratio: 99 };
      for (const el of texts) {
        if (
          el.closest('[data-theme]') !== document.documentElement &&
          el.closest('[data-theme]').dataset.theme !== theme
        )
          continue;
        const parents = chain(el);
        let ground = [255, 255, 255, 1];
        for (const e of [...parents].reverse())
          ground = over(rgba(getComputedStyle(e).backgroundColor), ground);
        const ink = rgba(getComputedStyle(el).color);
        ink[3] *= parents.reduce((a, e) => a * (e.matches('.hud') ? 1 : +getComputedStyle(e).opacity), 1);
        const value = ratio(over(ink, ground), ground);
        out.readings++;
        if (value < worst.ratio) worst = { ratio: value, at: name(el) };
        if (value < 7) out.problems.push(`${theme} contrast ${value.toFixed(2)} on ${name(el)}`);
      }
      out.contrast[theme] = worst;
    }
    document.documentElement.dataset.theme = before;

    const body = document.body.cloneNode(true);
    const allowed = body.querySelectorAll('[data-app-label]');
    if (allowed.length > 1 || (allowed.length && !allowed[0].matches('.steps strong')))
      out.problems.push('Misplaced app label');
    allowed.forEach((e) => e.remove());
    const text =
      body.textContent +
      Array.from(body.querySelectorAll('[aria-label],[placeholder]'))
        .map((e) => (e.ariaLabel || '') + (e.placeholder || ''))
        .join(' ');
    const probe = document.createElement('div');
    document.body.append(probe);
    const ratios = [];
    for (const theme of ['paper', 'warm', 'sepia', 'oled-dark']) {
      probe.dataset.theme = theme;
      const lum = (role) => {
        probe.style.color = 'var(--' + role + ')';
        const [r, g, b] = getComputedStyle(probe)
          .color.match(/\d+/g)
          .map((v) => v / 255)
          .map((x) => (x <= 0.04045 ? x / 12.92 : ((x + 0.055) / 1.055) ** 2.4));
        return 0.2126 * r + 0.7152 * g + 0.0722 * b;
      };
      for (const [a, b] of ['page', 'well', 'sheet']
        .flatMap((surface) => [
          ['ink', surface],
          ['ink-2', surface],
        ])
        .concat([
          ['on-cloth', 'cloth'],
          ['on-label', 'label'],
        ]))
        ratios.push((0.05 + Math.max(lum(a), lum(b))) / (0.05 + Math.min(lum(a), lum(b))));
    }
    probe.remove();
    return {
      text,
      problems: out.problems,
      width: Math.max(
        ...[document.documentElement, ...document.querySelectorAll('.scroll,.panel,.wrap')].map(
          (el) => el.scrollWidth - el.clientWidth,
        ),
      ),
      contrast: Math.min(...ratios),
    };
  });
  assert.deepEqual(problems, []);
  assert(!text.includes('\u2014'));
  assert.deepEqual(checkFriendCopyForBannedJargon(text), []);
  assert(width <= 1, 'horizontal overflow ' + width);
  assert(contrast >= 7, 'contrast ' + contrast);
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
    await controls();
    await p.locator('#back').click();
    await wait('.shelf');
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
    await wait('.shelf');
    await check(p);
    await click('Devices');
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
    await click('Connect another device');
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
    await wait('#guided');
    {
      await p.locator('#guided').click();
      await wait('#stage[data-guided=true]');
    }
    await p.locator('.panel header button').click();
    await p.evaluate(() => document.activeElement.blur());
    if (await p.locator('#stage[data-panel="0"]').count()) {
      await p.keyboard.press('ArrowLeft');
      await wait('#stage[data-panel="1"]');
    }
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
    await wait('.shelf');
    await p.reload();
    await wait('.shelf');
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
      const range = s.scrollHeight - s.clientHeight;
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
    await ctrl.locator('#note-scrim').click({ position: { x: 10, y: 10 } });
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
    await ctrl.evaluate(() => {
      const doc = window.readwanRenderer.current.view.renderer.getContents()[0].doc;
      doc.querySelector('img').dispatchEvent(new PointerEvent('pointerup', { bubbles: true }));
    });
    await ctrl.locator('dialog[open] img').waitFor();
    await ctrl.locator('dialog button').click();
    await ctrl.evaluate(() => window.readwanRenderer.current.view.next());
    await p.waitForFunction(() => +document.querySelector('#stage').dataset.fraction > 0);
    assert(
      await ctrl.evaluate(async () => {
        const view = window.readwanRenderer.current.view;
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
    await p.evaluate(() => navigator.serviceWorker.ready.then(() => true));
    await stop(children.at(-1));
    if (browser === chromium) await context.setOffline(true);
    await p.goto(url + '/?cold=1', { waitUntil: 'domcontentloaded' });
    await wait('.shelf');
    await open(books[0]);
    await wait('#stage[data-page="1"]');
    await p.keyboard.press('ArrowRight');
    await wait('#stage[data-page="0"]');
    await back();
    const startDemo = calls.length;
    await p.goto(url + '/?demo=1');
    await wait('.shelf');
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
    await wait('.shelf');
    await p.locator('input[type=file]').first().setInputFiles('dist/assets/demo/moonlit-laundry.cbz');
    await wait('.strip canvas');
    await back();
    assert.equal(calls.length, startDemo);
    await server(false, undefined, name + '-data', new URL(url).port);
    if (browser === chromium) await context.setOffline(false);
    await p.goto(url);
    await wait('.shelf');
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
    await p.screenshot({ path: join(process.env.BB_THREAD_STORAGE ?? tmpdir(), name + '.png') });
    throw e;
  } finally {
    await context.close();
  }
}
try {
  execFileSync('cargo', ['build', '-p', 'readwan-server'], { cwd: '../..', env, stdio: 'inherit' });
  if (!process.argv[2] || process.argv[2] === 'friends') await friendWalk({ temp, bin, server, check });
  if (process.argv[2] !== 'friends') {
    for (const [i, file] of files.entries()) {
      const dir = join(library, ['Manga', 'Webtoons', 'Comics', 'Books', 'Books'][i]);
      mkdirSync(dir, { recursive: true });
      const target = join(dir, books[i] + '.' + file.split('.').pop());
      const src = dist + '/assets/demo/' + file;
      if (i < 3) {
        const pages = {};
        for (const [key, bytes] of Object.entries(unzipSync(readFileSync(src))))
          pages[key.replace('webp', 'jpg')] = await sharp(bytes).resize(520).jpeg().toBuffer();
        writeFileSync(target, zipSync(pages, { level: 0 }));
      } else copyFileSync(src, target);
    }
    execFileSync(bin, ['import', library, '--library-dir', library, '--data-dir', join(temp, 'local')], {
      stdio: 'inherit',
    });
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
