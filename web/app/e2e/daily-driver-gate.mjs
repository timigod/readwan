// The real reader, server, catalogue matching, queue, import and removal preview.
// Only upstream services and the explicit family of a legacy PDF are fixtures.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { chromium, webkit } from 'playwright';
import { replay } from '../../../bench/replay-acquire-stub.mjs';
import { checkFriendCopyForBannedJargon } from '../../../packages/core/interaction-contract.ts';
import { build, fill, serve, stop } from './harness.mjs';
import { comic } from './catalogue.mjs';
import { panelPdf } from './panel-pdf.mjs';
import { MODELS, upstream } from './upstream.mjs';

const shots = resolve(process.env.READWAN_SCREENS ?? 'reports/daily-driver');
mkdirSync(shots, { recursive: true });
const phone = { width: 393, height: 852 };
const tablet = { width: 820, height: 1180 };
if (!process.env.READWAN_BUILT) build();

async function walk(engine) {
  const name = engine.name();
  const folder = mkdtempSync(join(tmpdir(), 'daily-reader-'));
  const library = join(folder, 'library');
  const data = join(folder, 'data');
  const log = (...args) => console.log(name, ...args);
  const errors = [];
  let server, world, up, browser, p;
  const shot = async label => {
    await p.screenshot({ path: join(shots, name + '-' + label + '.png') });
    assert.deepEqual(checkFriendCopyForBannedJargon(await p.locator('body').innerText()), [], label);
  };
  // Click the visible pixels, including when another element receives the click.
  const tap = async target => {
    const el = typeof target === 'string' ? p.locator(target) : target;
    await el.waitFor();
    await el.evaluate(node => node.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' }));
    await el.evaluate(async node => {
      await Promise.allSettled([node, node.closest('dialog')].filter(Boolean).flatMap(el => el.getAnimations()).filter(a =>
        a.effect.getComputedTiming().endTime !== Infinity).map(a => a.finished));
    });
    const rect = await el.boundingBox();
    assert(rect?.width && rect.height);
    await p.touchscreen.tap(rect.x + rect.width / 2, rect.y + rect.height / 2);
  };
  const tab = async key => {
    const link = `nav a.tab[href="#${key}"]`;
    if (!(await p.locator(link + '[aria-current=page]').count())) await tap(link);
    await p.locator(link + '[aria-current=page]').waitFor();
  };
  const ready = async format => {
    await p.locator('body.reader #stage[data-ready]').waitFor();
    assert.equal(await p.locator('body').getAttribute('data-format'), format);
  };
  // Reopen the controls by hand before using them so the opening timer cannot
  // dismiss a button between measuring it and touching the screen.
  const reveal = async () => {
    await p.locator('.hud.top').waitFor({ state: 'hidden' });
    await p.touchscreen.tap(28, 22);
    await p.locator('body.controls #back span').waitFor();
  };
  const exit = async (format, origin) => {
    await p.locator('body.controls').waitFor({ state: 'detached' });
    const at = () => p.locator('#stage').evaluate(el => [el.dataset.page, el.dataset.panel]);
    const before = await at();
    await reveal();
    assert.equal(await p.locator('#back span').innerText(), origin);
    assert.deepEqual(await at(), before, 'corner changed the reading position');
    await shot('exit-' + format + '-' + origin + '-' + p.viewportSize().width);
    await p.touchscreen.tap(28, 22);
    await p.locator('nav a.tab[aria-current=page]').waitFor();
    assert.equal(await p.locator('nav a.tab[aria-current=page] > span').innerText(), origin);
  };
  const shelfTitle = title => p.locator('.shelf .cap strong').filter({ hasText: title }).first();
  const open = async (title, format) => {
    await tab('library');
    await tap(shelfTitle(title));
    await ready(format);
  };
  try {
    mkdirSync(join(library, 'Comics'), { recursive: true });
    writeFileSync(join(library, 'Comics', 'Moon Panels.pdf'), await panelPdf());
    await fill(library, data);
    world = await replay(folder, n => comic('harbour-cat', n, '', 6));
    up = await upstream();
    server = await serve(['--bind', '127.0.0.1:0', '--data-dir', data, '--library-dir', library,
      '--acquire-enabled', '--acquire-config', world.settings, '--min-free-gib', '1'], {
      READWAN_ASK_PROVIDER: 'responses_api', READWAN_ASK_MODEL: MODELS[0].id, READWAN_ASK_URL: up.url + '/v1',
    });
    const api = async path => {
      const response = await fetch(server.url + '/api/' + path);
      assert(response.ok, path);
      return response.json();
    };
    assert.equal((await api('capabilities')).acquireEnabled, true);
    browser = await engine.launch();
    const context = await browser.newContext({ viewport: phone, hasTouch: true, isMobile: true, serviceWorkers: 'block' });
    await context.route('**/api/discover/cover/*', route =>
      route.fulfill({ path: 'dist/assets/demo/harbour-cat.jpg', contentType: 'image/jpeg' }));
    await context.route(/\/api\/library(\?.*)?$/, async route => {
      const response = await route.fetch();
      const body = await response.json();
      for (const item of body.items) if (item.title === 'Moon Panels') {
        assert.equal(item.format, 'pdf');
        item.formatFamily ??= 'comic';
      }
      await route.fulfill({ response, json: body });
    });
    p = await context.newPage();
    p.setDefaultTimeout(30000);
    p.on('pageerror', error => errors.push(error.message));
    const batches = [];
    const batchStatus = [];
    p.on('response', r => {
      if (r.url().includes('/api/acquire/intents/batch')) batchStatus.push(r.status());
    });
    p.on('request', req => {
      if (req.url().includes('/api/acquire/intents/batch')) batches.push([req.url().split('/').pop(), req.postDataJSON()]);
    });
    await p.goto(server.url + '/#find');
    await p.locator('.finder input').fill('solo levelling');
    await p.keyboard.press('Enter');
    const result = p.locator('#found .catalog-grid li').first();
    await result.locator('h3').waitFor();
    assert.equal(await result.locator('h3').innerText(), 'Solo Leveling');
    await tap(result.locator('img'));
    const detail = p.locator('dialog.work');
    await detail.locator('[data-key=range]').waitFor();
    await tap('dialog.work > header button');
    await detail.waitFor({ state: 'detached' });
    await tap(result.locator('h3'));
    await tap('dialog.work [data-key=range]');
    await tap('.range-picker button[value="5"]');
    assert.equal(await p.locator('#range-to').evaluate(el => el.selectedOptions[0].text), '5');
    await shot('range');
    await tap('[data-key=submit-range]');
    await p.locator('.range-picker').waitFor({ state: 'detached' });
    assert.deepEqual(batches[0][1].units, [1,2,3,4,5].map(number => ({ kind: 'volume', number })));
    await tap('dialog.work > header button');
    await tab('reading');
    log('UK Find, cover, title and batch range passed');
    async function waitForRequests(matches) {
      const until = Date.now() + 120000;
      for (;;) {
        const { requests } = await api('acquire/requests');
        if (matches(requests)) return requests;
        if (Date.now() > until) assert.fail(JSON.stringify(requests.map(r =>
          [r.unitStart, r.stageCode, r.stalled, r.reason])));
        await new Promise(resolve => setTimeout(resolve, 500));
      }
    }
    await waitForRequests(requests => requests.filter(r => r.editionId).length === 2 &&
      requests.some(r => r.stalled) && requests.some(r => r.phase === 'downloading' && !r.stalled) &&
      requests.some(r => r.canRetry) && [1,2,3,4].every(n => world.submitted.has(n)));
    assert(world.searches > 0);
    const card = '#coming .request-series';
    await p.locator(card + ' .cap').filter({ hasText: '3 volumes' }).waitFor();
    assert.equal(await p.locator(card).count(), 1);
    await p.locator(card).scrollIntoViewIfNeeded();
    await p.locator('.notice:visible').first().waitFor({ state: 'hidden' });
    await shot('collapsed');
    await tap(card + ' .pile img');
    await p.locator(card + ' .volumes:not([hidden])').waitFor();
    await p.locator(card + ' .why').filter({ hasText: 'Download interrupted' }).waitFor();
    await p.locator(card + ' .why').filter({ hasText: 'No matching edition found yet' }).waitFor();
    await tap(card + ' [data-key=volumes]');
    await tap(card + ' .cap strong');
    await p.locator(card + ' .volumes:not([hidden])').waitFor();
    const retried = p.waitForResponse(r => r.ok() && (r.url().endsWith('/retry') || r.url().endsWith('/batch-retry')));
    await tap(card + ' [data-key=retry-all]');
    assert((await retried).ok());
    assert.equal(batches.find(([verb]) => verb === 'batch-retry')[1].intentIds.length, 1);
    await waitForRequests(requests => requests.some(r => r.canRetry));
    await p.locator(card + ' [data-key=retry-all]:not([aria-busy=true])').waitFor();
    await p.locator(card + ' .why').filter({ hasText: 'No matching edition found yet' }).waitFor();
    await tap(card + ' [data-key=cancel-all]');
    await p.locator(card).waitFor({ state: 'detached' });
    const cancelled = batches.find(([verb]) => verb === 'batch-cancel');
    assert.equal(cancelled[1].intentIds.length, 3);
    const requests = await waitForRequests(list => list.filter(r => r.stageCode === 'cancelled').length === 3);
    assert.equal(requests.filter(r => r.editionId).length, 2);
    for (const target of ['img', 'h4']) {
      await tab('account');
      if (!await p.locator('#requests').count()) await tap('[data-key=arrivals]');
      const row = p.locator('#requests .readable').filter({ hasText: 'Vol. 2' });
      await tap(row.locator(target));
      await ready('manga');
      if (target === 'img') {
        await reveal();
        await tap('.ask-page');
        await p.locator('.suggest').filter({ hasText: 'Recap earlier volumes' }).waitFor();
        await tap('.slip [data-do=close]');
        await p.locator('.slip').waitFor({ state: 'hidden' });
        if (await p.locator('body.controls').count()) await p.touchscreen.tap(196, 420);
      }
      if (target === 'h4') {
        await p.locator('body.controls #back').waitFor();
        await p.keyboard.press('ArrowLeft');
        await p.locator('#stage[data-page="1"]').waitFor();
      }
      await exit('manga', 'Account');
    }
    log('mixed queue, cancellation, both ready-row targets and recap passed');
    await tab('find');
    await p.locator('.finder input').fill('solo levelling');
    await p.keyboard.press('Enter');
    await tap(result.locator('h3'));
    const resume = detail.locator('[data-key=open]').filter({ hasText: 'Continue Vol. 2' });
    await tap(resume);
    await ready('manga');
    await p.locator('#stage[data-page="1"]').waitFor();
    await exit('manga', 'Find');
    await tab('library');
    await tap('.filters button[value=comic]');
    await shelfTitle('Moon Panels').waitFor();
    await tap('.filters button[value=book]');
    assert.equal(await shelfTitle('Moon Panels').count(), 0);
    await tap('.filters button[value=all]');
    for (const [title, format] of [['Moby-Dick','epub'], ['Moon Panels','pdf'], ['Low Orbit','comic'],
      ['Harbour Cat','manga'], ['Moonlit Laundry','webtoon']]) {
      await open(title, format);
      if (format === 'pdf') {
        await p.locator('.views:not([hidden])').waitFor({ state: 'attached' });
        await p.keyboard.press('ArrowRight');
        await p.locator('#stage[data-panel="0"]').waitFor();
        assert.equal(await p.locator('#guided').getAttribute('aria-checked'), 'true');
      }
      if (format === 'comic') {
        await reveal();
        await tap('.hud.top .title');
        assert.equal(await p.locator('#so-far').innerText(), 'The story so far');
        await tap('#so-far');
        await p.locator('.slip .turn .a').first().waitFor();
        await tap('.slip [data-do=close]');
        await p.locator('.slip').waitFor({ state: 'hidden' });
        if (!await p.locator('body.controls').count()) await p.touchscreen.tap(28, 22);
        await tap('.ask-page');
        for (const width of [375,393]) {
          await p.setViewportSize({ width, height: phone.height });
          const bar = p.locator('.slip > header .quiet');
          for (const label of ['Allow spoilers','Hide spoilers']) {
            await bar.locator('button').filter({ hasText: label }).waitFor();
            assert(await bar.evaluate(el => {
              const [text, button] = el.children;
              const a = text.getBoundingClientRect(), b = button.getBoundingClientRect();
              return Math.abs(a.top + a.height / 2 - b.top - b.height / 2) < 1 &&
                button.scrollWidth <= button.clientWidth && text.scrollWidth <= text.clientWidth &&
                b.right <= innerWidth && a.right <= b.left;
            }), label + ' at ' + width);
            await shot('spoiler-' + width + '-' + label.split(' ')[0]);
            await tap(bar.locator('button'));
          }
        }
        await tap('.slip [data-do=close]');
        if (await p.locator('body.controls').count()) await p.touchscreen.tap(196, 420);
      }
      await exit(format, 'Library');
      log(format, 'exit passed');
    }
    await p.setViewportSize(tablet);
    await open('Moon Panels','pdf');
    await p.locator('#stage[data-page="1"] .pdf-page canvas').first().waitFor();
    await p.locator('.views:not([hidden])').waitFor({ state: 'attached' });
    assert.equal(await p.locator('#guided').getAttribute('aria-checked'), 'false');
    await exit('pdf','Library');
    await p.setViewportSize(phone);
    await tap(shelfTitle('Solo Leveling'));
    await tap('#series [data-key=remove]');
    const confirmation = p.locator('dialog[open]').filter({ hasText: 'Remove all 2 volumes' });
    await confirmation.waitFor();
    assert.match(await confirmation.innerText(), /Remove all 2 volumes of Solo Leveling\?/);
    await shot('remove');
    await tap(confirmation.locator('.choices .line'));
    await confirmation.waitFor({ state: 'detached' });
    assert.equal((await api('library')).items.filter(item => item.seriesTitle === 'Solo Leveling').length, 2);
    assert.equal(batchStatus.length, 3);
    assert(batchStatus.every(status => status === 404 || status >= 200 && status < 300));
    log('batch add, retry and cancel HTTP status', batchStatus);
    assert.deepEqual(errors, []);
    log('PASS acquireEnabled=true, phone and tablet, filters, Ask and removal preview, ux.friendSurfaceBannedJargon=0');
  } catch (error) {
    if (p) {
      await p.screenshot({ path: join(shots, name + '-failure.png') }).catch(() => {});
      console.error((await p.locator('body').innerText()).slice(0, 800), errors);
    }
    throw error;
  } finally {
    await browser?.close();
    if (server) await stop(server.child);
    world?.close();
    up?.close();
    rmSync(folder, { recursive: true, force: true });
  }
}
for (const engine of [chromium, webkit]) if (!process.argv[2] || process.argv[2] === engine.name()) await walk(engine);
