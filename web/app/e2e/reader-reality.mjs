// Exercise the built reader at phone size. Run with an optional engine and case name.
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium, webkit } from 'playwright';
import sharp from 'sharp';
import { build, fill, serve, stop, toLibrary } from './harness.mjs';
import { host } from './stand-in.mjs';
import { MODELS, upstream } from './upstream.mjs';

const phone = { viewport: { width: 390, height: 844 }, hasTouch: true };
const [engine, only] = process.argv.slice(2);
const site = await host();
const errors = [];
async function open(p, title) {
  await toLibrary(p);
  await p.locator('.shelf strong').getByText(title, { exact: true }).first().tap();
  await p.locator('#stage[data-ready]').waitFor();
  await p.waitForFunction(() => !document.body.matches('.controls'));
}
async function at(p, page, guided = false) {
  const state = await p.evaluate(() => {
    const { guided, page, panel } = document.querySelector('#stage').dataset;
    return [guided, document.querySelector('#guided').ariaChecked, page, panel];
  });
  assert.deepEqual(state, [String(guided), String(guided), String(page), guided ? '0' : 'null']);
}
async function picture(p) {
  for (let i = 0; i < 25; i++) {
    const image = sharp(await p.screenshot({ clip: { x: 25, y: 210, width: 340, height: 420 } }));
    if ((await image.stats()).channels[0].stdev > 5) return image.resize(32, 32).greyscale().raw().toBuffer();
    await p.waitForTimeout(100);
  }
  assert.fail('the page has no ink');
}
const difference = (a, b) => a.reduce((sum, v, i) => sum + Math.abs(v - b[i]), 0) / a.length;

// Chromium accepts native multitouch. WebKit exposes only single taps, so replay the
// same touch pointers at the canvas. Untrusted pointers cannot take native capture.
async function gesture(p, mode) {
  const pinch = mode !== 'swipe';
  const frames = Array.from({ length: 9 }, (_, i) => {
    const d = mode === 'fit' ? 154 - (145 * i) / 8 : 40 + (110 * i) / 8;
    return pinch ? [195 - d, 195 + d] : [310 - i * 30];
  });
  if (mode !== 'double' && p.context().browser().browserType() === chromium) {
    const c = await p.context().newCDPSession(p);
    for (const [i, xs] of [...frames, []].entries())
      await c.send('Input.dispatchTouchEvent', {
        type: !xs.length ? 'touchEnd' : i ? 'touchMove' : 'touchStart',
        touchPoints: xs.map((x, id) => ({ id, x, y: 422 })),
      });
    await c.detach();
  } else {
    await p.locator('canvas.paged').evaluate(async (canvas, { mode, frames }) => {
      const emit = (type, xs) =>
        xs.forEach((x, i) =>
          canvas.dispatchEvent(
            new PointerEvent(type, {
              pointerId: 80 + i,
              pointerType: 'touch',
              isPrimary: i === 0,
              bubbles: true,
              clientX: x,
              clientY: 422,
              button: 0,
              buttons: type === 'pointerup' ? 0 : 1,
            }),
          ),
        );
      canvas.setPointerCapture = () => {};
      try {
        if (mode === 'double') {
          // Keep both taps inside the gesture window even if the driver stalls.
          for (let tap = 0; tap < 2; tap++) {
            emit('pointerdown', [195]);
            emit('pointerup', [195]);
          }
          return;
        }
        for (const [i, xs] of frames.entries()) {
          emit(i ? 'pointermove' : 'pointerdown', xs);
          await new Promise(requestAnimationFrame);
        }
        emit('pointerup', frames.at(-1));
      } finally {
        delete canvas.setPointerCapture;
      }
    }, { mode, frames });
  }
  await p.waitForTimeout(mode === 'double' ? 750 : 450);
}

async function guided(p, mode) {
  await p.goto(site.origin + '/?demo=1');
  await open(p, 'Low Orbit');
  await at(p, 0, true);
  await p.waitForTimeout(350);
  if (mode === 'manual') {
    await p.touchscreen.tap(195, 422);
    await p.locator('#guided').tap();
    await p.touchscreen.tap(195, 422);
    await p.waitForFunction(() => !document.body.matches('.controls'));
    await at(p, 0);
    await p.waitForTimeout(500);
    const fit = await picture(p);
    await gesture(p, 'double');
    assert(difference(fit, await picture(p)) > 4, 'double tap zooms');
    await gesture(p, 'double');
    assert(difference(fit, await picture(p)) < 4, 'double tap returns to fit');
  } else if (mode === 'double') await gesture(p, 'double');
  else {
    await gesture(p, mode);
    await at(p, 0);
    if (mode === 'spread-fingers') {
      const zoom = await picture(p);
      await gesture(p, 'swipe');
      await at(p, 0);
      assert(difference(zoom, await picture(p)) > 4, 'manual zoom pans');
      await gesture(p, 'double');
    }
  }
  await at(p, 0);
  await gesture(p, 'swipe');
  await at(p, 1);
  await picture(p);
}

async function edges(p) {
  await p.goto(site.origin + '/?demo=1');
  await open(p, 'Moby-Dick');
  const folio = p.locator('.folio');
  await p.waitForFunction(() => /^\d+ of \d+$/.test(document.querySelector('.folio').textContent));
  const first = parseInt(await folio.textContent());
  // Outer 20 px stays inert for iOS/mobile system edge swipes; just inside it turns reliably.
  await p.touchscreen.tap(385, 422);
  await p.waitForTimeout(350);
  assert.equal(parseInt(await folio.textContent()), first, 'outer edge gutter stays inert');
  for (const [x, expected] of [
    [364, first + 1],
    [26, first],
  ]) {
    await p.touchscreen.tap(x, 422);
    await p.waitForFunction((n) => parseInt(document.querySelector('.folio').textContent) === n, expected);
    await p.waitForTimeout(350);
  }
}

async function offline(p) {
  let page;
  const local = await host();
  try {
    await p.goto(local.origin + '/?local=1');
    await p.locator('nav a[href="#library"]').tap();
    await p.locator('input[type=file]').first().setInputFiles('dist/assets/demo/low-orbit.cbz');
    await p.locator('#stage[data-ready]').waitFor();
    await p.waitForFunction(() => !document.body.matches('.controls'));
    if ((await p.locator('#stage').getAttribute('data-guided')) === 'true') await gesture(p, 'double');
    await gesture(p, 'swipe');
    await at(p, 1);
    page = await picture(p);
    await p.goBack();
    await toLibrary(p);
    await p.evaluate(() => navigator.serviceWorker.ready.then(() => true));
  } finally {
    await local.close();
  }
  await p.reload();
  await toLibrary(p);
  await p.locator('.shelf strong').first().tap();
  await p.locator('#stage[data-ready]').waitFor();
  await p.waitForFunction(() => !document.body.matches('.controls'));
  await at(p, 1);
  assert(difference(page, await picture(p)) < 5, 'same page offline');
}

async function spoilers(p) {
  build();
  const temp = mkdtempSync(join(tmpdir(), 'reader-reality-'));
  const library = join(temp, 'library'),
    data = join(temp, 'data');
  const up = await upstream();
  let server;
  try {
    await fill(library, data);
    server = await serve(['--bind', '127.0.0.1:0', '--data-dir', data, '--library-dir', library], {
      READWAN_ASK_PROVIDER: 'responses_api',
      READWAN_ASK_MODEL: MODELS[0].id,
      READWAN_ASK_URL: up.url + '/v1',
    });
    await p.goto(server.url);
    await open(p, 'Low Orbit');
    await p.touchscreen.tap(195, 422);
    await p.locator('.ask-page').tap();
    await p.locator('.write textarea').fill('A note about this panel.');
    await p.locator('[data-do=jot]').tap();
    const saved = p.locator('.turn.own');
    await saved.waitFor();
    // A saved answer can make the sheet any height. Place its actual button
    // beneath the opening finger, independent of installed fonts.
    const c = await p.context().newCDPSession(p);
    const limit = p.locator('.slip button.limit');
    for (let i = 0; i < 20; i++) {
      await p.keyboard.press('Escape');
      await p.locator('.slip').waitFor({ state: 'hidden' });
      await p.waitForTimeout(320);
      const y = i % 2 ? 380 : 357;
      await c.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: 195, y }] });
      await saved.waitFor();
      await limit.waitFor();
      await p.waitForTimeout(300);
      await limit.evaluate((button, y) => {
        const box = button.getBoundingClientRect();
        button.closest('.slip').style.translate = (195 - box.x - box.width / 2) + 'px ' + (y - box.y - box.height / 2) + 'px';
      }, y);
      await p.waitForFunction((y) => document.elementFromPoint(195, y)?.matches('button.limit'), y);
      await c.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await p.waitForTimeout(100);
      assert.match(await p.locator('.slip header').innerText(), /No spoilers past page 1/);
      assert.equal(await limit.innerText(), 'Allow spoilers', 'lift ' + (i + 1));
    }
    await limit.tap();
    assert.match(await p.locator('.slip header').innerText(), /Spoilers allowed/);
    await c.detach();
    await limit.tap();
    await p.route('**/api/companion/ask', (route) =>
      route.fulfill({
        contentType: 'text/event-stream',
        body:
          'data: ' +
          JSON.stringify({
            type: 'complete',
            answer: 'Look here [Source 1] [Source 2].',
            pastLimit: false,
            citations: [{ pageIndex: 0 }, { pageIndex: 0 }],
            citedPages: [1, 1],
            suggestions: [],
          }) +
          '\n\n',
      }),
    );
    await p.locator('.write textarea').fill('Where?');
    await p.locator('.write button[type=submit], .write button:not([type])').last().tap();
    await p.locator('.turn .a .cite').first().waitFor();
    assert.deepEqual(await p.locator('.turn .a .cite:visible').allTextContents(), ['p. 1']);
    assert.equal(await p.locator('.turn .a p').innerText(), 'Look here.');
    await p.waitForFunction(async () => {
      const { threads } = await (await fetch('/api/companion/state')).json();
      return threads.some((t) => t.turns.some((turn) => turn.answer === 'Look here.'));
    });
  } finally {
    if (server) await stop(server.child);
    up.close();
    rmSync(temp, { recursive: true, force: true });
  }
}

let count = 0;
try {
  for (const type of [chromium, webkit]) {
    if (engine && type.name() !== engine) continue;
    const browser = await type.launch();
    try {
      const cases = { fit: guided, 'spread-fingers': guided, double: guided, manual: guided, edges, offline };
      if (type === chromium) cases.spoilers = spoilers;
      for (const [name, run] of Object.entries(cases)) {
        if (only && !new RegExp(only).test(name)) continue;
        const p = await browser.newPage(phone);
        p.setDefaultTimeout(30000);
        p.on('pageerror', (e) => errors.push(e));
        try {
          await run(p, name);
          console.log('PASS', type.name(), name);
          count++;
        } catch (error) {
          console.error('FAIL', type.name(), name, error);
          errors.push(error);
        } finally {
          await p.close();
        }
      }
    } finally {
      await browser.close();
    }
  }
} finally {
  await site.close();
}
console.log(count, 'passed,', errors.length, 'errors');
if (!count || errors.length) process.exitCode = 1;
