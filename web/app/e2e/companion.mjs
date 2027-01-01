// Word meanings, the slip in the margin and Asking, against the real server. The service that answers
// is a stand-in on this machine, so what is sent to it can be read here.
// Usage: node e2e/companion.mjs [pattern matched against "browser-width walk"]
// READWAN_SCREENS is a folder for pictures of every screen, in the theme READWAN_THEME.
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';
import sharp from 'sharp';
import { bin, bookPath, books, build, fill, serve, stop, toLibrary } from './harness.mjs';
import { check } from './check.mjs';
import { newcomer, secure } from './people.mjs';
import { ENDING, spouter, TITLE } from './spouter.mjs';
import { MODELS, upstream } from './upstream.mjs';
import { visualPage } from '../src/rules.ts';

const temp = mkdtempSync(join(tmpdir(), 'rw-companion-'));
const [MANGA, WEBTOON, COMIC, , PDF] = books;
const password = randomUUID();
const theme = process.env.READWAN_THEME ?? 'paper';
const screens = process.env.READWAN_SCREENS;
const WAIT = Number(process.env.READWAN_E2E_WAIT ?? 24000);
const SIZES = { 390: 844, 768: 1024, 1280: 820 };
const PHRASE = 'Whenever I find myself growing grim about the mouth';

// The stand-in serves MODELS directly. Named levels must be advertised by the service.
for (const model of MODELS) {
  if (model.supportsThinkingDepth) model.thinkingLevels = ['low', 'medium', 'high', 'xhigh'];
}

/* ---------- moving around ---------- */

async function chooseLevel(page, level) {
  const option = page.locator(`#time button[value="${level}"]`);
  // Pressing an already selected level clears it.
  if ((await option.getAttribute('aria-pressed')) === 'false') await option.click();
  assert.equal(await option.getAttribute('aria-pressed'), 'true');
}

const book = (p) => p.frames().find((f) => f.url() === 'about:srcdoc');
const slip = (p) => p.locator('.slip');
const pop = (p) => p.locator('#pop');
/** What the head of the slip says about spoilers. The way to change it is a button beside it. */
const limit = (p) => p.locator('.slip > header .quiet');
const box = (locator) => locator.evaluate((el) => el.getBoundingClientRect().toJSON());
async function open(p, title) {
  await toLibrary(p);
  await p.locator('.shelf strong').getByText(title, { exact: true }).first().click();
  await p.locator('#stage[data-ready]').waitFor();
}
async function controls(p) {
  const { width, height } = p.viewportSize();
  // The page slides back into place after a slip.
  await p.waitForFunction(
    () => new DOMMatrix(getComputedStyle(document.querySelector('#stage')).transform).m42 === 0,
  );
  // A place reached on another device is offered where the tap would land.
  const ahead = p.locator('#ahead:not([hidden]) button').last();
  if (await ahead.isVisible()) await ahead.click();
  // The controls that come with an opening book leave by themselves.
  await p
    .waitForFunction(() => !document.querySelector('.controls'), null, { timeout: 3500 })
    .catch(() => {});
  // A tap can hit a mark or just clear the previous EPUB selection.
  if (!(await p.locator('.controls').count())) {
    if (book(p)) await p.getByRole('button', { name: 'Show controls' }).evaluate((button) => button.click());
    else await p.mouse.click(width / 2, height / 2);
  }
  await p.locator('.controls .hud.top').waitFor();
}
async function back(p) {
  if (await slip(p).isVisible()) await p.keyboard.press('Escape');
  await slip(p).waitFor({ state: 'hidden' });
  await controls(p);
  await p.locator('#back').click();
  await toLibrary(p);
}
/** Chooses words on a page in view, like a finger does. Returns where they are. */
const select = (p, words) =>
  book(p).evaluate((words) => {
    const { view } = window.readwanRenderer.current;
    for (const { doc, index } of view.renderer.getContents()) {
      // The next chapter is laid out already, out of sight.
      if (index !== view.lastLocation.section.current) continue;
      const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) {
        const at = walker.currentNode.data.indexOf(words);
        if (at < 0) continue;
        const range = doc.createRange();
        range.setStart(walker.currentNode, at);
        range.setEnd(walker.currentNode, at + words.length);
        const inside = doc.defaultView.frameElement.getBoundingClientRect();
        const { left, right, top, bottom } = range.getBoundingClientRect();
        if (left + inside.x < 0 || right + inside.x > innerWidth) continue;
        doc.getSelection().removeAllRanges();
        doc.getSelection().addRange(range);
        return { left: left + inside.x, top: top + inside.y, bottom: bottom + inside.y };
      }
    }
    throw Error('Not in view: ' + words);
  }, words);
/** Turns pages until some words are in view. */
async function reach(p, words) {
  for (let i = 0; i < 24; i++) {
    const there = await select(p, words).catch(() => undefined);
    if (there) return there;
    // An unfinished turn still reports the old chapter and can skip the target.
    await book(p).evaluate(() => window.readwanRenderer.current.view.next());
  }
  throw Error('Never reached: ' + words);
}
const answered = (p) => p.locator('.talk[aria-busy=false] .turn .a').last().waitFor();
async function ask(p, words) {
  await p.locator('.write textarea').fill(words);
  await p.locator('.send .button:not(.line)').click();
}
async function hold(p, x, y) {
  await p.mouse.move(x, y);
  await p.mouse.down();
  try {
    await pop(p).waitFor();
  } finally {
    await p.mouse.up();
  }
  await pop(p).waitFor();
}
/** What every screen here holds to, on top of what every screen everywhere does. */
async function clean(p, name) {
  await check(p);
  const words = await p.evaluate(
    () =>
      document.body.innerText +
      [...document.querySelectorAll('[aria-label],[placeholder],[title]')]
        .map((el) => [el.ariaLabel, el.placeholder, el.title].join(' '))
        .join(' '),
  );
  assert.doesNotMatch(words, /\bAI\b|sparkle|assistant|chatbot|\u2728|\u2013|\u2014/i);
  if (await p.locator('#stage').count())
    assert.doesNotMatch(words, /harbour (vision|small)|harbour-/i, 'a model is named beside a book');
  if (screens) {
    mkdirSync(screens, { recursive: true });
    await p.waitForTimeout(250);
    const size = p.viewportSize();
    // A screen of settings scrolls inside the app, so all of it is only seen in a taller window.
    const more = await p.evaluate(() =>
      document.querySelector('#stage, dialog[open]')
        ? 0
        : Math.max(
            ...[...document.querySelectorAll('body, body *')].map((el) =>
              /auto|scroll/.test(getComputedStyle(el).overflowY) ? el.scrollHeight - el.clientHeight : 0,
            ),
          ),
    );
    if (more) await p.setViewportSize({ width: size.width, height: size.height + more });
    await p.screenshot({ path: join(screens, `${name}-${size.width}-${theme}.png`) });
    if (more) await p.setViewportSize(size);
  }
}
async function until(read, what, seconds = 15) {
  for (const end = Date.now() + seconds * 1000; Date.now() < end;) {
    const value = await read();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw Error('Timed out: ' + what);
}
/** Turns a setting over and waits for the server to agree. */
const answer = (p, path, method) =>
  p.waitForResponse((r) => r.url().includes('/api/' + path) && r.request().method() === method);

/* ---------- pictures ---------- */

const shown = async (dataUrl) =>
  sharp(Buffer.from(dataUrl.split(',')[1], 'base64'))
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
/** Asserts that a picture is one part of a page as it was published, and nothing else. */
async function same(dataUrl, page, { x, y, w, h }) {
  const { data, info } = await shown(dataUrl);
  const { width, height } = await sharp(page).metadata();
  const region = { left: Math.round(x * width), top: Math.round(y * height) };
  region.width = Math.min(width - region.left, Math.round(w * width));
  region.height = Math.min(height - region.top, Math.round(h * height));
  assert(
    Math.abs(info.width / info.height - region.width / region.height) < 0.03,
    `another shape was sent: ${info.width}x${info.height} for ${region.width}x${region.height}`,
  );
  // Seen from far away, where a line that is half a pixel off makes no difference.
  const far = (picture) => picture.resize(24, 24, { fit: 'fill' }).greyscale().raw().toBuffer();
  const [sent, wanted] = await Promise.all([
    far(sharp(data, { raw: info })),
    far(sharp(await sharp(page).extract(region).png().toBuffer())),
  ]);
  const apart = (of) =>
    sent.reduce((sum, value, i) => sum + Math.abs(value - of(wanted[i])), 0) / sent.length;
  const off = apart((value) => value),
    inverted = apart((value) => 255 - value);
  assert(off < 9, 'other pixels were sent: ' + off.toFixed(1));
  assert(off < inverted / 3, 'the picture was inverted');
}
/** The first page of a book as its file has it, and where its panels are. */
async function pageOf(p, title) {
  return p.evaluate(async (title) => {
    const { items } = await (await fetch('/api/library')).json();
    const { editionId } = items.find((item) => item.title === title);
    const manifest = await (await fetch(`/api/editions/${editionId}/manifest`)).json();
    const page = manifest.chapters[0].pages[0];
    const bytes = new Uint8Array(
      await (await fetch(`/api/editions/${editionId}/pages/${page.index}`)).arrayBuffer(),
    );
    return { page, bytes: Array.from(bytes) };
  }, title);
}

/* ---------- the walks ---------- */

const CONNECTED = (up, kind = 'ASK') => ({
  [`READWAN_${kind}_PROVIDER`]: 'responses_api',
  [`READWAN_${kind}_MODEL`]: MODELS[0].id,
  [`READWAN_${kind}_URL`]: up.url + '/v1',
});
async function signIn(p, url) {
  await p.goto(url);
  await p.locator('#password').fill(password);
  await p.getByText('Sign in', { exact: true }).first().click();
  await toLibrary(p);
}
async function account(p) {
  await p.locator('nav').getByText('Account', { exact: true }).click();
  await p.locator('#devices .setting').first().waitFor();
}

const managedNote = 'Managed by this server.';
const walks = {
  async rotation({ p, server }) {
    await signIn(p, server.url);
    await open(p, TITLE);
    await controls(p);
    await p.locator('.hud .title').click();
    await p.locator('.toc button').getByText('Epilogue', { exact: true }).click();
    await book(p).waitForFunction(() => window.readwanRenderer.current.view.lastLocation.section.current === 3);
    await controls(p);
    await p.locator('.ask-page').click();
    const heading = p.locator('.slip header h2');
    await heading.waitFor();
    const before = await limit(p).innerText();
    assert.match(before, /^No spoilers past page [1-9]/);
    await p.setViewportSize({ width: 844, height: 390 });
    await p.waitForFunction((before) => {
      const cue = document.querySelector('.slip header .quiet').innerText;
      return cue !== before && /^No spoilers past page [1-9]/.test(cue);
    }, before);
    const page = (await limit(p).innerText()).match(/page (\d+)/)[1];
    assert.equal(await heading.innerText(), 'Page ' + page);
    assert.equal(await slip(p).getAttribute('aria-label'), 'Page ' + page);
  },
  async sheets({ p, server }) {
    await signIn(p, server.url);
    await open(p, COMIC);
    await controls(p);
    const engine = p.context().browser().browserType().name();
    for (const [trigger, expected] of [
      ['.title', '.panel[aria-label=Contents]'],
      ['.ask-page', '.slip'],
      ['.aa', '.panel[aria-label=Appearance]'],
      ['.title', '.panel[aria-label=Contents]'],
    ]) {
      await p.locator('.hud.top ' + trigger).click();
      await p.locator(expected).waitFor();
      const visible = p.locator('.sheet:visible, dialog[open]:visible');
      assert.equal(await visible.count(), 1, trigger);
      assert(await visible.boundingBox());
      await clean(p, engine + '-sheet-' + trigger.slice(1));
    }
  },
  async choices({ p, server, up, restart, managed }) {
    const engine = p.context().browser().browserType().name();
    const settings = async () => {
      await signIn(p, server.url);
      await account(p);
      await p.locator('[data-key=asking]').click();
    };
    await settings();
    if (managed) {
      await p.getByText('Connected on this server', { exact: true }).waitFor();
      assert.equal(await p.getByText('With a secret key').count(), 0);
      await clean(p, engine + '-keyless');
    } else {
      await p.locator('#nearby [name=baseUrl]').fill(up.url + '/v1');
      await p.locator('#nearby .button').click();
      await p.locator('#choose button.button').click();
    }
    const choices = [
      ['model', 1],
      ['friends-model', 2],
    ];
    for (const [key, index] of choices) {
      await p.locator('[data-key=' + key + ']').click();
      const save = p.locator('#choose button.button');
      await save.waitFor();
      if (managed) {
        assert.equal(await save.evaluate((el) => el.previousElementSibling.textContent), managedNote);
        await clean(p, engine + '-managed-' + key);
      } else assert.equal(await p.getByText(managedNote).count(), 0);
      await p.locator('#choose label').filter({ hasText: MODELS[index].display_name }).click();
      await save.click();
      await p
        .locator('[data-key=' + key + ']')
        .getByText(new RegExp(MODELS[index].display_name))
        .waitFor();
    }
    await restart();
    await p.context().clearCookies();
    await settings();
    for (const [key, index] of choices)
      await p
        .locator('[data-key=' + key + ']')
        .getByText(new RegExp(MODELS[index].display_name))
        .waitFor();
  },
  async presets(args) {
    await walks.choices({ ...args, managed: true });
  },
  async refusal({ p, server, up }) {
    await signIn(p, server.url);
    await open(p, 'Moby-Dick');
    await controls(p);
    await p.locator('.hud.top .tools .ask-page').click();
    await slip(p).getByText('Page 1', { exact: true }).waitFor();
    const limited = 'Spoilers are fine for chapter 1 only. What happens in this opening?';
    for (const question of [
      "I don't mind spoilers, tell me how it ends.",
      limited,
      'Spoilers are fine for the whole book. How does it end?',
      limited,
    ]) {
      const sent = answer(p, 'companion/ask', 'POST');
      await ask(p, question);
      const request = (await sent).request().postDataJSON();
      await answered(p);
      const allowed = question !== limited;
      assert.equal(up.asked.at(-1).nextScope, allowed ? 'spoilers_allowed' : 'through_here');
      assert.match(
        await limit(p).innerText(),
        allowed ? /^Spoilers allowed\s+Hide spoilers/ : /^No spoilers past .+\s+Allow spoilers$/,
      );
      if (screens && allowed) await clean(p, p.context().browser().browserType().name() + '-spoiler-opt-in');
    }
    const previous = up.asked.length;
    await back(p);
    await open(p, TITLE);
    await select(p, PHRASE);
    await p.locator('#ask').click();
    const questions = [
      ...[
        'Spoilers are fine for chapter 1 only. What does the ending of chapter 1 mean?',
        'Allow spoilers up to page 3.',
        'Please disable spoilers.',
        'Turn spoilers off',
        "Tell me the ending. Actually, don't tell me.",
        "Tell me the ending. On second thought, don't.",
        'Spoilers are fine, but nothing after chapter 1. What does the ending mean?',
      ].flatMap((limit) => [limit, 'Tell me the ending.', limit, 'Who is speaking?']),
      '“Tell me the ending.” What does this line mean?',
      'Tell me what happens. Stick to this page.',
      'Tell me what happens, just in this scene.',
      'Why does he go to sea?',
      "I'm rereading this chapter. Don't tell me what happens next. Why does he go to sea?",
      'No spoilers. Why does he go to sea?',
      'Tell me the ending.',
      "Don't tell me what happens next. Why does he go to sea?",
      "I'm rereading this chapter. Why does he go to sea?",
      'Who is speaking?',
      'Spoilers are fine for this chapter only. Keep the ending a surprise.',
      'Who is speaking?',
      'Please tell me the ending of this sentence in simpler words.',
      'Who is speaking?',
      'Spoilers are fine. Actually, keep the ending a surprise.',
      'Who is speaking?',
      'Tell me the ending.',
      'Actually, keep the ending a surprise.',
      'Who is speaking?',
    ];
    for (const [index, question] of questions.entries()) {
      const sent = answer(p, 'companion/ask', 'POST');
      await ask(p, question);
      const request = (await sent).request().postDataJSON();
      await answered(p);
      const allowed = question === 'Tell me the ending.';
      assert.equal(up.asked.at(-1).question, question);
      assert.equal(up.asked.at(-1).nextScope, allowed ? 'spoilers_allowed' : 'through_here', question);
      assert.equal(request.later, undefined, question);
      const shown = await p.locator('.talk .turn .a').last().innerText();
      assert.equal(shown.includes('The ship is lost'), allowed, question);
      assert.match(await limit(p).innerText(), allowed ? /^Spoilers allowed/ : /^No spoilers past/);
    }
    await p.keyboard.press('Escape');
    await slip(p).waitFor({ state: 'hidden' });

    // Jumping ahead through Contents immediately advances the spoiler limit to match saved progress.
    await controls(p);
    await p.locator('.hud .title').click();
    await p.locator('.toc button').getByText('Epilogue', { exact: true }).click();
    await book(p).waitForFunction(() => window.readwanRenderer.current.view.lastLocation.section.current === 3);
    await select(p, 'The drama is done');
    await p.locator('#ask').click();
    const jumped = answer(p, 'companion/ask', 'POST');
    await ask(p, 'What does this line mean?');
    const jumpedReq = (await jumped).request().postDataJSON();
    await answered(p);
    assert.equal(jumpedReq.scope, 'through_here');
    assert((jumpedReq.currentPage ?? 0) > 3, `expected Epilogue page after forward jump, got ${jumpedReq.currentPage}`);
    assert.equal(jumpedReq.later, undefined);
    assert.match(jumpedReq.focus.text, /The drama is done/);
    await p.keyboard.press('Escape');
    await slip(p).waitFor({ state: 'hidden' });

    // Jumping back through Contents preserves the furthest read spoiler limit.
    await controls(p);
    await p.locator('.hud .title').click();
    await p.locator('.toc button').first().click();
    await book(p).waitForFunction(() => window.readwanRenderer.current.view.lastLocation.section.current === 0);
    await controls(p);
    await p.locator('.hud .ask-page').click();
    await slip(p).waitFor();
    assert.match(await limit(p).innerText(), new RegExp(`^No spoilers past page ${jumpedReq.currentPage}\\b`));
    await p.keyboard.press('Escape');
    await slip(p).waitFor({ state: 'hidden' });
  },

  async refresh({ p, server, context }) {
    await signIn(p, server.url);
    const engine = context.browser().browserType().name();
    const other = await context.newPage();
    other.setDefaultTimeout(WAIT);
    await other.addInitScript(() => {
      const listeners = new Set();
      window.askingCount = () => listeners.size;
      for (const method of ['addEventListener', 'removeEventListener']) {
        const original = window[method];
        window[method] = function (type, listener, options) {
          if (type === 'asking' && !options?.once)
            listeners[method === 'addEventListener' ? 'add' : 'delete'](listener);
          return original.call(window, type, listener, options);
        };
      }
    });
    await other.goto(server.url + '/#account');
    await other.locator('a[href="#account"][aria-current=page]').waitFor();
    const count = async (n) => assert.equal(await other.evaluate(() => window.askingCount()), n);
    const panel = async (page) => {
      await page.locator('[data-key=asking]').click();
      await page.locator('.asking [data-key=friends-model] small').waitFor();
    };
    const refresh = (kind) =>
      other.evaluate(
        (kind) =>
          new Promise((done) => {
            window.addEventListener('asking', () => done(true), { once: true });
            (kind === 'pageshow' ? window : document).dispatchEvent(new Event(kind));
          }),
        kind,
      );
    await account(p);
    await panel(p);
    await panel(other);
    const row = other.locator('.asking [data-key=friends-model] small');
    const original = await row.elementHandle();
    assert.equal(await row.textContent(), 'Harbour Vision · low');
    const save = async (key, label, high = false) => {
      await p.locator('[data-key=' + key + ']').click();
      await p.locator('#choose').getByText(label, { exact: true }).click();
      if (high) await chooseLevel(p, 'xhigh');
      await p.locator('#choose button.button').click();
      await p
        .locator('[data-key=' + key + ']')
        .getByText(label + (high ? ' · xhigh' : ''), { exact: true })
        .waitFor();
    };
    await save('friends-model', 'Harbour Small');
    await save('model', 'Harbour Small');
    await refresh('visibilitychange');
    await other
      .locator('.asking')
      .getByText(/^Words only/)
      .waitFor();
    assert.equal(await other.locator('[data-key=model] small').textContent(), 'Harbour Small');
    assert.equal(await row.textContent(), 'Harbour Small');
    await save('friends-model', 'Harbour Pro', true);
    await save('model', 'Harbour Pro', true);
    await refresh('pageshow');
    assert.equal(await row.textContent(), 'Harbour Pro · xhigh');
    assert.equal(
      await other
        .locator('.asking')
        .getByText(/^Words only/)
        .isVisible(),
      false,
    );
    assert.equal(await other.locator('[data-key=model] small').textContent(), 'Harbour Pro · xhigh');
    const search = other.locator('.asking [data-web-search]');
    assert(await search.isVisible());
    const status = '**/api/account/companion/status';
    for (const available of [false, undefined, true]) {
      await other.route(status, async route => {
        const response = await route.fetch();
        const json = await response.json();
        await route.fulfill({ response, json: { ...json, webSearchAvailable: available } });
      }, { times: 1 });
      await refresh('pageshow');
      assert.equal(await search.isVisible(), available != null);
      if (available != null) assert.equal(await search.textContent(),
        available ? 'Ask can search the web.' : 'Web search is unavailable for this connection.');
    }
    assert(await original.evaluate((el) => el.isConnected));
    await clean(other, engine + '-asking-refresh');
    for (let i = 0; i < 2; i++) {
      await count(1);
      await other.locator('[data-key=back]').click();
      await other.locator('[data-key=asking] small').waitFor();
      await count(1);
      await panel(other);
      await other.locator('a[href="#library"]').click();
      await toLibrary(other);
      await count(0);
      await account(other);
      await panel(other);
    }
    await row.click();
    await other.locator('#choose').getByText('Harbour Small', { exact: true }).click();
    await refresh('pageshow');
    await count(0);
    assert.equal(await other.locator('#choose input:checked').inputValue(), 'harbour-small');
    await other.locator('[data-key=back]').click();
    await other.locator('[data-key=change]').click();
    const address = other.locator('#nearby [name=baseUrl]');
    await address.fill('http://localhost:7777');
    await refresh('visibilitychange');
    await count(0);
    assert.equal(await address.inputValue(), 'http://localhost:7777');
    await other.close();
    const library = await context.newPage();
    await library.goto(server.url + '/#library');
    await library.locator('a[href="#library"][aria-current=page]').waitFor();
    await toLibrary(library);
    await library.close();
  },

  async depth({ p, server, up }) {
    await signIn(p, server.url);
    const panel = async () => {
      await account(p);
      await p.locator('[data-key=asking]').click();
      await p
        .locator('[data-key=friends-model]')
        .getByText(MODELS[0].display_name + ' · low')
        .waitFor();
    };
    await panel();
    await p
      .locator('[data-key=model]')
      .getByText(MODELS[0].display_name + ' · medium')
      .click();
    await p.locator('#time [value=medium][aria-pressed=true]').waitFor();
    await chooseLevel(p, 'xhigh');
    await p.locator('#choose button.button').click();
    const mine = p.locator('[data-key=model]').getByText(MODELS[0].display_name + ' · xhigh');
    await mine.waitFor();
    const engine = p.context().browser().browserType().name();
    for (const [width, height] of [
      [390, 844],
      [768, 1024],
      [960, 720],
    ]) {
      await p.setViewportSize({ width, height });
      await p.reload();
      await toLibrary(p);
      await panel();
      await mine.waitFor();
      await clean(p, engine + '-depth-summary');
      await mine.click();
      await p.locator('#time [value=xhigh][aria-pressed=true]').waitFor();
      await clean(p, engine + '-depth');
    }
    await p.locator('nav').getByText('Library', { exact: true }).click();
    await open(p, TITLE);
    await select(p, PHRASE);
    await p.locator('#ask').click();
    await p.locator('.suggest').first().click();
    await answered(p);
    assert.equal(up.asked.at(-1).effort, 'xhigh');
  },

  async savedDictionary({ p, server, context }) {
    const downloads = [];
    p.on('request', (r) => {
      if (r.url().endsWith('/en-wordnet-3.0.tsv.gz')) downloads.push(r);
    });
    await signIn(p, server.url);
    await p.evaluate(() => navigator.serviceWorker.ready.then(() => true));
    await open(p, 'Moby-Dick');
    await controls(p);
    await p.locator('.hud .title').click();
    assert.equal(downloads.length, 0);
    await p.getByText('Save offline', { exact: true }).click();
    await p.getByText('Saved on this device.', { exact: true }).waitFor();
    assert.equal(downloads.length, 1);
    p.offline = true;
    await stop(server.child);
    if (context.browser().browserType() === chromium) await context.setOffline(true);
    await p.reload();
    await p.locator('#stage[data-ready] iframe').waitFor();
    await reach(p, 'Already');
    await pop(p)
      .getByText(/Prior to a specified or implied time/i)
      .waitFor();
    assert.equal(downloads.length, 1);
  },

  async retryDictionary({ p, server }) {
    // A failed dictionary download must leave the PDF saved. The next online visit repairs it.
    await signIn(p, server.url);
    await open(p, PDF);
    await p.evaluate(() => {
      const fetch = window.fetch;
      window.fetch = (input, init) => {
        if (String(input).endsWith('/en-wordnet-3.0.tsv.gz')) {
          window.triedDictionary = true;
          return Promise.resolve(new Response('incomplete'));
        }
        return fetch(input, init);
      };
    });
    await controls(p);
    await p.locator('.hud .title').click();
    await p.getByText('Save offline', { exact: true }).click();
    await p.getByText('Saved on this device.', { exact: true }).waitFor();
    assert.equal(await p.evaluate(() => window.triedDictionary), true);
    const download = p.waitForResponse('**/en-wordnet-3.0.tsv.gz');
    await p.reload();
    const response = await download;
    assert.equal(response.status(), 200);
    await response.finished();
    await p.locator('#stage[data-ready] #pdf').waitFor();
    await back(p);
    await open(p, 'Moby-Dick');
    p.offline = true;
    await stop(server.child);
    await reach(p, 'Already');
    await pop(p)
      .getByText(/Prior to a specified or implied time/i)
      .waitFor();
  },

  async missingDictionary({ p, server }) {
    await signIn(p, server.url);
    await open(p, 'Moby-Dick');
    p.offline = true;
    await stop(server.child);
    await reach(p, 'Already');
    await pop(p).getByText('Connect once to save the dictionary on this device.', { exact: true }).waitFor();
    assert.doesNotMatch(await pop(p).innerText(), /Not in the dictionary/);
  },

  // A fresh document loses all JS references. The worker supplies the shell and the book,
  // but only the reader's private store can supply a definition once the server has stopped.
  async dictionary({ p, server, context }) {
    const requests = [];
    p.on('request', (r) => {
      if (r.url().includes('/assets/dictionaries/')) requests.push(r);
    });
    const meaning = async (word, definition) => {
      await reach(p, word);
      await pop(p).locator('ol.senses li').filter({ hasText: definition }).first().waitFor();
      assert.equal(await pop(p).locator('h2').textContent(), word);
      await clean(p, 'dictionary-' + word);
      await p.keyboard.press('Escape');
      await pop(p).waitFor({ state: 'hidden' });
    };
    const demoBook = async () => {
      await toLibrary(p);
      // Imported copies come first and have a Manage button, even on the demo shelf.
      await p
        .locator('.shelf li:not(:has([data-manage^="local-"])) strong')
        .getByText('Moby-Dick', { exact: true })
        .click();
      await p.locator('#stage[data-ready]').waitFor();
    };
    const spleen = () => meaning('spleen', 'A feeling of resentful anger.');
    const still = () => meaning('still', 'without change, interruption, or cessation');
    await signIn(p, server.url);
    await p.evaluate(() => navigator.serviceWorker.ready.then(() => true));
    assert.equal(
      await p.evaluate(async () => {
        for (const key of await caches.keys()) {
          const cached = await (await caches.open(key)).keys();
          if (cached.some((r) => r.url.includes('/assets/dictionaries/'))) return true;
        }
        return false;
      }),
      false,
    );
    await open(p, TITLE);
    assert.equal(requests.length, 0);
    await spleen();
    assert.equal(requests.length, 1);
    assert(!requests[0].headers().referer);
    await controls(p);
    await p.locator('.hud .title').click();
    await p.getByText('Save offline', { exact: true }).click();
    await p.getByText('Saved offline', { exact: true }).waitFor();

    // Open the sample chapter as a device file and from the static demo shelf.
    await p.goto(server.url + '/?local=1');
    await p
      .locator('input[type=file]')
      .first()
      .setInputFiles(bookPath(join(temp, 'library'), 3));
    await p.locator('#stage[data-ready]').waitFor();
    await still();
    await p.goto(server.url + '/?demo=1');
    await demoBook();
    await still();
    assert.equal(requests.length, 3);

    await stop(server.child);
    p.offline = true;
    if (context.browser().browserType() === chromium) await context.setOffline(true);
    await p.goto(server.url + '/?cold=1');
    await open(p, TITLE);
    await spleen();
    await meaning('circulation', 'movement of blood');
    for (const mode of ['local', 'demo']) {
      await p.goto(server.url + '/?' + mode + '=1');
      if (mode === 'demo') await demoBook();
      else await open(p, 'Moby-Dick');
      await still();
    }
    assert.equal(requests.length, 3, 'no network reads after the initial installs');
  },

  async words({ p, up, server, context, calls }) {
    await signIn(p, server.url);
    await open(p, TITLE);
    const phone = p.viewportSize().width < 700;

    // A word, at once and without asking anyone.
    calls.length = 0;
    const word = await select(p, 'sail');
    await pop(p).getByText('Cloth set to catch the wind on a boat.', { exact: true }).waitFor();
    // Only the place in the book may be on its way.
    assert.deepEqual(
      calls.filter((path) => path !== '/api/sync/ops'),
      [],
    );
    assert.equal(await pop(p).locator('.ink').count(), 4);
    assert.deepEqual(await pop(p).locator('button.text, .suggest').allInnerTexts(), [
      'What does it mean here?',
      'Note',
      'Ask',
    ]);
    const card = await box(pop(p));
    assert(Math.abs(card.top - word.bottom - 10) < 2, 'beside the word');
    assert.equal(await pop(p).getAttribute('data-points'), 'up', 'it points at the word');
    await clean(p, '1-word');
    await p.keyboard.press('Escape');
    await pop(p).waitFor({ state: 'hidden' });

    // More words keep the colours and the note, with Ask beside them.
    await select(p, PHRASE);
    await p.locator('#ask').waitFor();
    assert.equal(await pop(p).locator('.headword').count(), 0);
    assert.deepEqual(
      await pop(p)
        .locator('.inks > *')
        .evaluateAll((all) => all.map((el) => el.innerText.trim())),
      ['', '', '', '', 'Note', 'Ask'],
    );
    await clean(p, '2-selection');

    // The slip leaves what was chosen in sight.
    await p.locator('#ask').click();
    await slip(p).waitFor();
    await limit(p).getByText('Allow spoilers', { exact: true }).waitFor();
    const inSight = async () => {
      const [sheet, stage] = [await box(slip(p)), p.viewportSize()];
      if (phone) assert(sheet.height <= stage.height * 0.66 + 1, 'no higher than two thirds');
      const rects = await book(p).evaluate(() =>
        window.readwanRenderer.current.view.renderer.getContents().flatMap(({ doc, overlayer }) =>
          [...overlayer.element.querySelectorAll('rect')].map((rect) => {
            const { left, right, top, bottom } = rect.getBoundingClientRect();
            return { left, right, top, bottom, shown: !!doc };
          }),
        ),
      );
      const lift = await p
        .locator('#stage')
        .evaluate((el) => new DOMMatrix(getComputedStyle(el).transform).m42);
      const seen = rects.filter((r) => r.right > 0 && r.left < stage.width);
      assert(seen.length, 'the passage is highlighted');
      for (const r of seen)
        assert(
          r.bottom + lift <= sheet.top + 1 || r.right <= sheet.left + 1 || r.left >= sheet.right - 1,
          'the slip covers the passage',
        );
    };
    await p.waitForTimeout(500);
    await inSight();
    up.held = true;
    await p.locator('.suggest').first().click();
    // The answer stays provisional until the service confirms the reading limit.
    await until(() => up.asked.length, 'the first question');
    await p.locator('.live [role=status]', { hasText: 'Thinking…' }).waitFor();
    assert.equal(await p.locator('.live .a[hidden]').count(), 1);
    assert.equal(await p.locator('.live').count(), 1);
    await slip(p).getByText('Stop', { exact: true }).waitFor();
    await clean(p, '3-streaming');
    up.held = false;
    await answered(p);
    const [first] = up.asked;
    assert.equal(first.focus.text, PHRASE);
    assert.equal(first.scope, 'through_here');
    await p.waitForTimeout(500);
    await inSight();
    // The colours and Remove stay put while the talk scrolls, and make way for writing.
    assert.equal(await p.locator('.write .keep .ink').count(), 4);
    assert.equal(await p.locator('.talk .keep').count(), 0);
    await p.locator('.keep [data-do=remove]').waitFor();
    await p.locator('.write textarea').fill('Why');
    await p.locator('.keep').waitFor({ state: 'hidden' });
    assert.deepEqual(await p.locator('.send button').allInnerTexts(), ['Note', 'Ask']);
    await p.locator('.write textarea').fill('');
    await p.locator('.keep').waitFor();
    await clean(p, '3-answer');

    // Nothing past the page, until the reader says so.
    await ask(p, 'Does he survive to the ending?');
    await p.locator('[data-do=past]').getByText('Allow spoilers', { exact: true }).waitFor();
    await answered(p);
    await clean(p, '3-not-settled');
    assert.equal(up.asked.at(-1).nextScope, 'through_here');
    await p.locator('[data-do=past]').click();
    await p
      .locator('.turn .past')
      .getByText(/^Spoilers past page \d$/)
      .waitFor();
    await answered(p);
    assert.equal(up.asked.at(-1).scope, 'spoilers_allowed');
    assert.match(await limit(p).innerText(), /^Spoilers allowed\s+Hide spoilers$/);
    await clean(p, '3-past');
    // One tap takes it back, and closing does so by itself.
    await p.locator('.limit').click();
    await limit(p).getByText('Allow spoilers', { exact: true }).waitFor();
    await p.locator('.limit').click();
    await limit(p)
      .getByText('Hide spoilers', { exact: true })
      .waitFor();
    await p.locator('[data-do=close]').click();
    await slip(p).waitFor({ state: 'hidden' });

    // What was kept is in the margin of the page and in the list.
    await book(p).waitForFunction(() =>
      window.readwanRenderer.current.view.renderer
        .getContents()
        .some(({ overlayer }) => overlayer.element.querySelector('path')),
    );
    await controls(p);
    await clean(p, '3-brace');
    await p.locator('.hud .title').click();
    await p.locator('#so-far').waitFor();
    assert.deepEqual(await p.locator('.panel > .seg button').allInnerTexts(), [
      'Contents',
      'Bookmarks',
      'Margin',
    ]);
    await clean(p, '5-contents');
    await p.locator('[data-tab=Margin]').click();
    const kept = p.locator('.kept-list button');
    await kept.getByText(PHRASE, { exact: true }).waitFor();
    assert.match(await kept.innerText(), /What does this mean\?[^]*p\. 1/);
    await clean(p, '5-margin');
    await kept.click();
    await slip(p).waitFor();
    assert.match(await limit(p).innerText(), /^No spoilers past/);
    assert.equal(await p.locator('.turn').count(), 3);

    // Saying it in words opens it too, for as long as the slip is open.
    await ask(p, "I don't mind spoilers, just tell me the ending.");
    await limit(p)
      .getByText('Hide spoilers', { exact: true })
      .waitFor();
    await until(
      () =>
        p
          .locator('.turn .past')
          .count()
          .then((n) => n === 2),
      'the second tag',
    );
    await answered(p);

    // A refusal restores the limit even if the preceding turn allowed the ending.
    const question = "I have read this before, but please don't give anything away.";
    const sent = answer(p, 'companion/ask', 'POST');
    await ask(p, question);
    const request = (await sent).request().postDataJSON();
    assert.equal(request.question, question);
    assert(!('later' in request));
    await answered(p);
    assert.equal(up.asked.at(-1).question, question);
    assert.equal(up.asked.at(-1).nextScope, 'through_here');
    assert.match(await limit(p).innerText(), /^No spoilers past/);
    await p.keyboard.press('Escape');
    await slip(p).waitFor({ state: 'hidden' });

    // Stopping keeps what had come. Closing stops as well.
    await select(p, 'spleen');
    await p.locator('#ask').click();
    // With explicit permission the answer streams immediately, so Stop can keep a fragment.
    await limit(p).getByText('Allow spoilers', { exact: true }).click();
    up.held = true;
    await ask(p, 'Is that an organ?');
    await p.locator('.live .a').waitFor();
    await p.locator('[data-do=stop]').click();
    await answered(p);
    assert(!(await p.locator('.talk').innerText()).includes('He says so himself'));
    up.held = false;
    await p.keyboard.press('Escape');
    await slip(p).waitFor({ state: 'hidden' });

    // Later in the book: a name, and a page to look back at.
    await reach(p, 'Queequeg');
    await pop(p).getByText('Not in the dictionary.', { exact: true }).waitFor();
    await pop(p).getByText('Ask about this', { exact: true }).waitFor();
    await clean(p, '1-name');
    await pop(p).locator('[data-first]').click();
    await answered(p);
    assert.equal(up.asked.at(-1).question, 'Who is Queequeg?');
    assert(up.asked.at(-1).book.includes('Call me Ishmael'));
    assert.equal(up.asked.at(-1).nextScope, 'through_here');
    const at = await p.locator('#stage').evaluate((el) => el.dataset.fraction);
    await p.locator('.turn .cite').getByText(/^(p\. 1|Section 1)$/).click();
    await slip(p).waitFor({ state: 'hidden' });
    await book(p).waitForFunction(
      () => window.readwanRenderer.current.view.lastLocation.section.current === 0,
    );
    const pill = p.locator('.chip', { hasText: /^Back to p\. \d$/ });
    await pill.waitFor();
    await clean(p, '3-cited');
    await pill.click();
    await slip(p).waitFor();
    await slip(p).getByText('Who is Queequeg?', { exact: true }).waitFor();
    assert.equal(await p.locator('#stage').evaluate((el) => el.dataset.fraction), at);

    // A note is written in the same place, and is never sent anywhere to be answered.
    const count = up.asked.length;
    await p.locator('.write textarea').fill('He sleeps with his tomahawk.');
    await p.locator('[data-do=jot]').click();
    await p.locator('.turn.own').getByText('He sleeps with his tomahawk.').waitFor();
    assert.equal(up.asked.length, count);
    await clean(p, '3-note');
    await p.keyboard.press('Escape');

    await controls(p);
    await p.locator('.hud .title').click();
    await p.locator('#so-far').click();
    await answered(p);
    const { task, book: sentBook, scope: sentScope } = up.asked.at(-1);
    assert.deepEqual([task, sentScope], ['story_so_far', 'through_here']);
    assert(sentBook.includes('Call me Ishmael'));
    await clean(p, '5-so-far');
    await p.keyboard.press('Escape');

    // Another device has all of it, from the server.
    const onServer = (count, what) =>
      until(
        () =>
          p.evaluate(async (count) => {
            const { threads } = await (await fetch('/api/companion/state?since_revision=0')).json();
            return threads.filter((thread) => !thread.deleted && thread.turns.length).length === count;
          }, count),
        what,
      );
    await onServer(4, 'every conversation to reach the server');
    const other = await context.browser().newContext({
      viewport: p.viewportSize(),
      storageState: { cookies: await context.cookies(), origins: [] },
    });
    try {
      const q = await other.newPage();
      q.setDefaultTimeout(WAIT);
      await q.goto(server.url);
      await toLibrary(q);
      await open(q, TITLE);
      await controls(q);
      await q.locator('.hud .title').click();
      await q.locator('[data-tab=Margin]').click();
      await until(
        () =>
          q
            .locator('.kept-list li')
            .count()
            .then((n) => n === 4),
        'the list on another device',
      );
      await q.locator('.kept-list button').getByText(PHRASE, { exact: true }).click();
      // This one is at the start of the book, so a reply that tells the end waits to be asked for.
      const told = slip(q).getByText('The ship is lost, and only Ishmael is left to tell it.').first();
      const reveal = slip(q).getByRole('button', { name: 'Spoiler reply · Reveal' }).first();
      await reveal.waitFor();
      assert.equal(await told.isVisible(), false);
      await clean(q, '3-spoiler-gate');
      await reveal.click();
      await told.waitFor();
      // Gone there, gone here.
      await q.locator('[data-do=remove]').click();
      await slip(q).waitFor({ state: 'hidden' });
      await onServer(3, 'the removal to reach the server');
    } finally {
      await other.close();
    }
    await p.reload();
    // Reload restores the open book. Leave it through the reader before using the shelf.
    await p.locator('#stage[data-ready]').waitFor();
    await back(p);
    await p.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await open(p, TITLE);
    await controls(p);
    await p.locator('.hud .title').click();
    await p.locator('[data-tab=Margin]').click();
    await until(
      () =>
        p
          .locator('.kept-list li')
          .count()
          .then((n) => n === 3),
      'the removal to arrive',
    );
    await p.locator('.panel header button').click();

    // Without the server the meanings are still here, and Ask says when it comes back.
    await p.evaluate(() => navigator.serviceWorker.ready.then(() => true));
    await stop(server.child);
    p.offline = true;
    if (context.browser().browserType() === chromium) await context.setOffline(true);
    await p.evaluate(() => fetch('/api/account').catch(() => dispatchEvent(new Event('offline'))));
    await p.evaluate(() => (document.body.dataset.offline = '1'));
    await reach(p, 'father');
    await pop(p).locator('ol.senses li').first().waitFor();
    await p.keyboard.press('Escape');
    await pop(p).waitFor({ state: 'hidden' });
    await reach(p, 'wives');
    await pop(p).locator('.headword').getByText('wife', { exact: true }).waitFor();
    assert.equal(await pop(p).locator('#ask, [data-first]').count(), 0);
    await clean(p, '1-offline');
  },

  async pictures({ p, up, server }) {
    // At night the page is dimmed or turned over on screen. What is sent never is.
    await p.addInitScript(
      (theme) => localStorage.setItem('readwan-theme', theme),
      process.env.READWAN_THEME ?? 'oled-dark',
    );
    await signIn(p, server.url);
    const { width, height } = p.viewportSize();
    const wide = width >= 1000;

    for (const [title, tag] of [
      [MANGA, 'manga'],
      [COMIC, 'comic'],
    ]) {
      const { page, bytes } = await pageOf(p, title);
      const file = Buffer.from(bytes);
      const panels = visualPage(page, '').panels.boxes;
      await open(p, title);
      if (tag === 'comic') {
        if (Math.min(width, height) >= 700) {
          await controls(p);
          await p.locator('#guided').click();
        }
        // One panel at a time: Ask is about the one being read. Nothing of the next ones is sent.
        await p.locator('#stage[data-guided=true][data-panel="0"]').waitFor();
        await controls(p);
        await p.locator('.hud.top .tools .ask-page').click();
        await slip(p).waitFor();
        await p.locator('.about-panel .crop').waitFor();
        // Once open it comes to rest: laying it out must never be a reason to lay it out again.
        await until(
          () =>
            slip(p).evaluate(
              (el) =>
                new Promise((done) => {
                  let moved = false;
                  const watch = new MutationObserver(() => (moved = true));
                  watch.observe(el, { attributes: true });
                  setTimeout(() => (watch.disconnect(), done(!moved)), 800);
                }),
            ),
          'the slip to lie still',
          6,
        );
        await clean(p, '4-guided');
        await p.locator('.suggest').first().click();
        await answered(p);
        await same(up.asked.at(-1).image, file, panels[0]);
        assert.equal(up.asked.at(-1).format, 'comic');
        await p.keyboard.press('Escape');
        await slip(p).waitFor({ state: 'hidden' });
        await controls(p);
        await p.locator('#guided').click();
        await p.locator('#stage[data-guided=false]').waitFor();
        await p.waitForTimeout(500);
      }
      // Held still, a finger finds the panel under it.
      const scale = Math.min(width / page.width, height / page.height);
      const target = panels[2];
      const point = [
        width / 2 + (target.x + target.w / 2 - 0.5) * page.width * scale,
        height / 2 + (target.y + target.h / 2 - 0.5) * page.height * scale,
      ];
      const turned = await p.locator('#stage').getAttribute('data-page');
      await hold(p, ...point);
      const frame = p.locator('.pick');
      await frame.waitFor();
      assert.equal(await p.locator('#stage').getAttribute('data-page'), turned, 'nothing was turned');
      for (const corner of await frame.locator('.corner').all()) {
        const { width, height } = await box(corner);
        assert.deepEqual([width, height], [44, 44]);
      }
      assert.deepEqual(await pop(p).locator('button').allInnerTexts(), [
        'Note',
        'Read text',
        'Explain panel',
      ]);
      await clean(p, `4-${tag}-held`);
      // Drawn tighter around one part of it.
      const before = await box(frame);
      await p.mouse.move(before.right + 2, before.bottom + 2);
      await p.mouse.down();
      await p.mouse.move(before.right - before.width * 0.2, before.bottom - before.height * 0.3, {
        steps: 5,
      });
      await p.mouse.up();
      const after = await box(frame);
      assert(after.width < before.width - 8 && after.height < before.height - 8, 'the frame is smaller');
      await pop(p).waitFor();
      await pop(p).getByText('Explain panel', { exact: true }).click();
      await slip(p).waitFor();
      await p.locator('.about-panel .crop').waitFor();
      await answered(p);
      await p.waitForTimeout(500);
      const [sheet, chosen] = [await box(slip(p)), await box(frame)];
      assert(
        chosen.bottom <= sheet.top + 1 || chosen.right <= sheet.left + 1 || chosen.left >= sheet.right - 1,
        'the slip covers the panel',
      );
      const { image, focus } = up.asked.at(-1);
      assert.equal(focus.kind, 'region');
      const scaled = {
        w: (target.w * after.width) / before.width,
        h: (target.h * after.height) / before.height,
      };
      await same(image, file, { x: target.x, y: target.y, ...scaled });
      await clean(p, `4-${tag}-asked`);
      await p.keyboard.press('Escape');
      await slip(p).waitFor({ state: 'hidden' });
      await p.locator('#stage > .brace').first().waitFor();
      // The page as a whole.
      await controls(p);
      await p.locator('.ask-page').click();
      await slip(p).waitFor();
      await p.locator('.suggest').first().click();
      await answered(p);
      assert.equal(up.asked.at(-1).focus.kind, 'page');
      await same(up.asked.at(-1).image, file, { x: 0, y: 0, w: 1, h: 1 });
      await clean(p, `4-${tag}-page`);
      await p.keyboard.press('Escape');
      await controls(p);
      await p.locator('.hud .title').click();
      await p.locator('[data-tab=Margin]').click();
      await p.locator('.kept-list .crop').first().waitFor();
      await clean(p, `5-${tag}-margin`);
      await p.locator('.panel header button').click();
      await back(p);
    }

    const strip = await pageOf(p, WEBTOON);
    await open(p, WEBTOON);
    // Measure the visible panel on slice 0 before the slip moves the page.
    const firstSlice = p.locator('.strip canvas[style*="z-index: 0;"], .strip canvas[style*="z-index:0;"]').first();
    await firstSlice.waitFor();
    const canvas = await box(firstSlice);
    const panels = visualPage(strip.page, '').panels.boxes;
    const selected = panels.find(rect => {
      const top = canvas.top + rect.y * canvas.height;
      return Math.min(top + rect.h * canvas.height, height - 80) - Math.max(top, 80) >= 44;
    });
    assert(selected, 'a detected panel is visible');
    const top = canvas.top + selected.y * canvas.height;
    await hold(p, canvas.left + (selected.x + selected.w / 2) * canvas.width,
      (Math.max(top, 80) + Math.min(top + selected.h * canvas.height, height - 80)) / 2);
    await clean(p, '4-webtoon-held');
    await pop(p).getByText('Read text', { exact: true }).click();
    await answered(p);
    await clean(p, '4-webtoon-asked');
    const held = up.asked.at(-1);
    assert.equal(held.focus.kind, 'panel');
    await same(held.image, Buffer.from(strip.bytes), selected);
    await p.keyboard.press('Escape');
    await controls(p);
    await p.locator('.ask-page').click();
    await p.locator('.suggest').first().click();
    await answered(p);
    const part = await box(p.locator('.strip'));
    const wideness = await firstSlice.evaluate((el) => el.getBoundingClientRect().width);
    const { info } = await shown(up.asked.at(-1).image);
    assert(
      Math.abs(info.width / info.height - wideness / part.height) < 0.05,
      'as much as was on the screen',
    );
    await same(up.asked.at(-1).image, Buffer.from(strip.bytes), {
      x: 0,
      y: 0,
      w: 1,
      h: (part.height / wideness) * (strip.page.width / strip.page.height),
    }).catch((e) => {
      // It ran on into the next part of the strip.
      if (!/shape/.test(e.message)) throw e;
    });
    await clean(p, '4-webtoon-page');
    await p.keyboard.press('Escape');
    await back(p);

    await open(p, PDF);
    await p.locator('.textLayer span').first().waitFor();
    // The PDF moves as the toolbar hides. Measure the gap between lines after it settles.
    await p.waitForFunction(() => getComputedStyle(document.querySelector('#pdf')).transform === 'none');
    const between = await p.evaluate(() => {
      const [above, below] = ['Field Notes', 'pond'].map((words) =>
        [...document.querySelectorAll('.textLayer span')]
          .find((el) => el.textContent.includes(words))
          .getBoundingClientRect(),
      );
      return (above.bottom + below.top) / 2;
    });
    await hold(p, width / 2, between);
    await clean(p, '4-pdf-held');
    await pop(p).getByText('Explain this', { exact: true }).click();
    await answered(p);
    assert(up.asked.at(-1).image.startsWith('data:image/'));
    assert(up.asked.at(-1).earlier.join(' ').includes('A still pond at dawn.'));
    await clean(p, '4-pdf-asked');
    await p.keyboard.press('Escape');
    // Words that can be selected have a meaning, like in any book.
    await p.evaluate(() => {
      const span = [...document.querySelectorAll('.textLayer span')].find((el) =>
        /pond/.test(el.textContent),
      );
      const text = span.firstChild,
        at = text.data.indexOf('still');
      const range = document.createRange();
      range.setStart(text, at);
      range.setEnd(text, at + 5);
      getSelection().removeAllRanges();
      getSelection().addRange(range);
    });
    await pop(p).locator('.headword').waitFor();
    assert.equal(await pop(p).locator('.ink').count(), 4);
    await clean(p, '1-pdf-word');
    await p.locator('#ask').click();
    await ask(p, 'What is still?');
    await answered(p);
    assert.equal(up.asked.at(-1).focus.text, 'still');
    await p.locator('.pdf-mark').first().waitFor();
    await clean(p, '3-pdf-word');
  },

  async asking({ p, up, server }) {
    await signIn(p, server.url);
    await account(p);
    const row = p.locator('[data-key=asking]');
    await row.getByText('Not connected', { exact: true }).waitFor();
    await clean(p, '6-account');
    await row.click();
    const setup = async () => {
      await p.locator('#with-key').waitFor();
      for (const name of ['Sign in with an account', 'Use a secret key', 'On this computer'])
        await p.getByRole('heading', { name, exact: true }).waitFor();
    };
    await setup();
    await clean(p, '6-setup');

    // A code to enter on another page. The real one is at a company this test never calls, so
    // nothing is pressed until a request is seen to stop here.
    await p.route('**/api/held', (route) => route.fulfill({ body: 'held' }));
    assert.equal(await p.evaluate(async () => (await fetch('/api/held')).text()), 'held');
    const approve = { status: 'pending' };
    await p.route('**/api/account/companion/device/start', async (route) => {
      if (route.request().postDataJSON().provider !== 'device_openai') return route.continue();
      return route.fulfill({
        json: {
          sessionId: 'test-session',
          provider: 'device_openai',
          verificationUrl: 'https://auth.openai.com/codex/device',
          userCode: 'WXYZ-1234',
          expiresInSeconds: 900,
          intervalSeconds: 1,
          prerequisiteNote:
            'In ChatGPT, open Settings, then Security. Turn on Device code authentication, open the verification page and enter the code. Readwan checks for approval automatically.',
        },
      });
    });
    let polls = 0;
    await p.route('**/api/account/companion/device/poll/*', (route) => {
      polls++;
      return route.fulfill({ json: approve });
    });
    await p.locator('[data-key=device_openai]').click();
    await p.locator('.code').getByText('WXYZ-1234', { exact: true }).waitFor();
    await p.getByText(/Settings, then Security\. Turn on Device code authentication/).waitFor();
    assert.equal(await p.locator('.steps a').getAttribute('href'), 'https://auth.openai.com/codex/device');
    await clean(p, '6-chatgpt');
    await until(() => polls >= 2, 'the page to keep asking');
    approve.status = 'expired';
    await p.getByText('This code has run out.', { exact: true }).waitFor();
    await clean(p, '6-chatgpt-expired');
    approve.status = 'pending';
    await p.locator('[data-key=fresh]').click();
    await p.locator('.code').waitFor();
    const status = '**/api/account/companion/status';
    const now = await p.evaluate(async () => (await fetch('/api/account/companion/status')).json());
    await p.route(status, (route) =>
      route.fulfill({
        json: {
          ...now,
          webSearchAvailable: false,
          canAsk: true,
          source: 'personal',
          supportsVision: true,
          personal: {
            connected: true,
            provider: 'device_openai',
            modelId: MODELS[0].id,
            thinkingDepth: 'medium',
            supportsVision: true,
            supportsThinkingDepth: true,
          },
        },
      }),
    );
    Object.assign(approve, {
      status: 'approved',
      models: MODELS.map(({ id, display_name: label, ...rest }) => ({ id, label, ...rest })),
    });
    await p.locator('#choose').waitFor();
    await p.locator('[data-key=back]').click();
    await p.getByText('ChatGPT', { exact: true }).waitFor();
    await p.getByText(/^Your own sign-in is never shared/).waitFor();
    await p.getByText('Web search is unavailable for this connection.').waitFor();
    await clean(p, '6-connected-chatgpt');
    await p.unroute(status);
    await p.locator('[data-key=back]').click();
    await row.click();
    await setup();

    // The server itself starts this one. What it says about the risk is shown before anything else.
    await p.route('**/api/account/companion/device/complete', (route) =>
      route.fulfill({ json: { status: 'denied' } }),
    );
    await p.locator('[data-key=device_google]').click();
    await p
      .locator('.warning')
      .getByText(/may suspend your account/)
      .waitFor();
    assert.match(await p.locator('.steps a').getAttribute('href'), /^https:\/\/accounts\.google\.com\//);
    await clean(p, '6-google');
    await p.locator('#finish input').fill('test-code');
    await p.getByRole('button', { name: 'Complete sign-in' }).click();
    await p.getByText('Access was not allowed.', { exact: true }).waitFor();
    await p.unroute('**/api/account/companion/device/complete');
    await p.locator('[data-key=back]').click();
    await setup();

    // All of this one happens for real, against the stand-in.
    await p.locator('[data-key=device_anthropic]').click();
    await p.locator('#finish').waitFor();
    await clean(p, '6-claude');
    const code = await (await fetch(await p.locator('.steps a').getAttribute('href'))).text();
    await p.locator('#finish input').fill('wrong');
    await p.getByRole('button', { name: 'Complete sign-in' }).click();
    await until(
      async () => /again/.test(await p.locator('#finish + [role=status]').innerText()),
      'a refusal',
    );
    if (await p.locator('[data-key=fresh]').count()) {
      await p.locator('[data-key=fresh]').click();
      await p.locator('#finish + [role=status]:empty').waitFor({ state: 'attached' });
    }
    const again = (await p.locator('.steps a').getAttribute('href')) ?? '';
    const right = up.exchanged ? code : await (await fetch(again)).text();
    await p.locator('#finish input').fill(right);
    await p.getByRole('button', { name: 'Complete sign-in' }).click();
    await p.locator('#choose').waitFor();
    assert.equal(up.exchanged, 1);
    await clean(p, '6-model');
    const time = p.locator('#time');
    await time.waitFor();
    await p.getByText('Harbour Small', { exact: true }).click();
    await time.waitFor({ state: 'hidden' });
    await p.getByText('Harbour Vision', { exact: true }).click();
    await chooseLevel(p, 'high');
    let saved = answer(p, 'account/companion/model', 'PUT');
    await p.getByRole('button', { name: 'Save', exact: true }).click();
    assert.deepEqual((await saved).request().postDataJSON(), {
      audience: 'personal',
      modelId: MODELS[0].id,
      thinkingControl: 'levels',
      thinkingDepth: 'high',
    });
    assert.equal((await saved).status(), 200);
    await p.locator('[data-key=model]').getByText('Harbour Vision · high', { exact: true }).waitFor();
    await clean(p, '6-connected');
    // The model for friends is a separate choice.
    await p.locator('[data-key=friends-model]').click();
    await p.locator('#choose').waitFor();
    await clean(p, '6-friends-model');
    await p.getByText('Another model', { exact: true }).click();
    await p.locator('#named input').fill('harbour-small');
    saved = answer(p, 'account/companion/model', 'PUT');
    await p.getByRole('button', { name: 'Save', exact: true }).click();
    assert.equal((await saved).request().postDataJSON().audience, 'friends');
    assert.equal((await saved).status(), 200);
    await p
      .locator('[data-key=friends-model]')
      .getByText(/harbour-small/)
      .waitFor();
    // Reading goes on with it.
    await p.locator('nav').getByText('Library', { exact: true }).click();
    await open(p, TITLE);
    await select(p, PHRASE);
    await p.locator('#ask').click();
    await p.locator('.suggest').first().click();
    await answered(p);
    assert.equal(up.asked.at(-1).model, MODELS[0].id);
    assert.equal(up.asked.at(-1).effort, 'high');
    await back(p);
    await account(p);
    await row.getByText('Claude', { exact: true }).waitFor();
    await row.click();
    const asked = p.locator('dialog[open]');
    await p.locator('[data-key=disconnect]').click();
    await asked.getByText('Your saved notes and answers stay on your account.').waitFor();
    await clean(p, '6-disconnect');
    const gone = answer(p, 'account/companion/connection', 'DELETE');
    await asked.getByRole('button', { name: 'Disconnect', exact: true }).click();
    assert.equal((await gone).status(), 200);
    await setup();

    // A key is written once and never shown. The real service is not called from here.
    let sent;
    const connect = '**/api/account/companion/connect';
    await p.route(connect, (route) => {
      sent = route.request().postDataJSON();
      return route.fulfill({ status: 502, json: { error: 'No answer.' } });
    });
    for (const [service, provider] of [
      ['responses_api', 'responses_api'],
      ['messages_api', 'messages_api'],
      ['gemini_api', 'gemini_api'],
      ['custom', 'responses_api'],
    ]) {
      await p.locator('#service').selectOption(service);
      const address = p.locator('#address input');
      assert.equal(await address.isVisible(), service === 'custom');
      if (service === 'custom') {
        await address.fill('https://answers.example.org/v1');
        await clean(p, '6-custom');
      }
      assert.equal(await p.locator('#with-key [name=key]').getAttribute('type'), 'password');
      await p.locator('#with-key [name=key]').fill('test-key-' + service);
      sent = undefined;
      await p.locator('#with-key .button').click();
      await until(() => sent, 'the key to be sent');
      assert.deepEqual(sent, {
        provider,
        key: 'test-key-' + service,
        ...(service === 'custom' ? { baseUrl: 'https://answers.example.org/v1' } : {}),
      });
      await p.locator('#with-key .button:enabled').waitFor();
    }
    await p.getByText('The service did not answer. Check the address, key and model.').waitFor();
    await p.unroute(connect);
    // The real server refuses an address on its own network from this form.
    await p.locator('#address input').fill(up.url.replace('http:', 'https:') + '/v1');
    await p.locator('#with-key .button').click();
    await p.getByText('That was not accepted. Check the details and try again.').waitFor();

    // On the same computer, for real.
    assert.equal(await p.locator('#nearby [name=baseUrl]').inputValue(), 'http://127.0.0.1:11434');
    await p.locator('#nearby [name=baseUrl]').fill(up.url + '/v1');
    await p.locator('#nearby .button').click();
    await p.locator('#choose').waitFor();
    await p.getByText('Harbour Vision', { exact: true }).click();
    await p.getByRole('button', { name: 'Save', exact: true }).click();
    await p.getByText('Local model', { exact: true }).waitFor();
    await clean(p, '6-connected-local');
  },

  /** A server without it, and the demo, keep the meanings and the notes. */
  async without({ p, server, calls }) {
    await signIn(p, server.url);
    await account(p);
    assert.equal(await p.locator('[data-key=asking]').count(), 0);
    await p.locator('nav').getByText('Library', { exact: true }).click();
    // The samples have answers of their own to show. Everywhere else there is nothing to ask.
    const plain = async (samples = false) => {
      await select(p, 'whale').catch(() => select(p, 'sail'));
      await pop(p).locator('.senses li').first().waitFor();
      assert.equal(await pop(p).locator('#ask, [data-first]').count(), samples ? 2 : 0);
      await clean(p, '1-without');
      await pop(p).locator('#note').click();
      await p.locator('#pop textarea').fill('Seen');
      await p.getByText('Save note', { exact: true }).click();
      await pop(p).waitFor({ state: 'hidden' });
      await controls(p);
      assert.equal(await p.locator('.ask-page').count(), samples ? 1 : 0);
      await p.locator('.hud .title').click();
      assert.equal(await p.locator('#so-far').count(), samples ? 1 : 0);
      await p.locator('[data-tab=Margin]').click();
      await p.locator('.kept-list').getByText('Seen', { exact: true }).waitFor();
      await clean(p, '5-without');
      await p.locator('.panel header button').click();
      await back(p);
    };
    await open(p, TITLE);
    await plain();
    calls.length = 0;
    for (const place of ['?demo=1', '?local=1']) {
      await p.goto(server.url + '/' + place);
      await p.locator('nav').waitFor();
      if (place.includes('demo')) await open(p, 'Moby-Dick');
      else {
        await p
          .locator('input[type=file]')
          .first()
          .setInputFiles(bookPath(join(temp, 'library'), 3));
        await p.locator('#stage[data-ready]').waitFor();
      }
      await plain(place.includes('demo'));
    }
    assert.deepEqual(calls, [], 'nothing about them leaves this device');
  },
};

async function modelSwitches(owner, friend, up, body, engine) {
  const panel = async () => {
    await owner.reload();
    await toLibrary(owner);
    await account(owner);
    await owner.locator('[data-key=asking]').click();
  };
  const wire = async (p, model, effort) => {
    const complete = await p.evaluate(async (body) => {
      const reply = await fetch('/api/companion/ask', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
      });
      return reply.ok && (await reply.text()).includes('"type":"complete"');
    }, body);
    assert(complete);
    const sent = up.asked.at(-1);
    assert.equal(sent.model, model);
    assert.equal(sent.hasEffort, effort !== undefined);
    assert.equal(sent.effort, effort);
  };
  await panel();
  const pro = 'harbour-vision-pro';
  for (const [key, reader, other] of [
    ['model', owner, friend],
    ['friends-model', friend, owner],
  ]) {
    const row = owner.locator('[data-key=' + key + ']');
    for (const [id, label, depth] of [
      [pro, 'Harbour Pro', 'xhigh'],
      ['harbour-small', 'Harbour Small', null],
      [pro, 'Harbour Pro', key === 'model' ? 'medium' : 'xhigh'],
    ]) {
      await row.click();
      await owner.getByText('Another model', { exact: true }).click();
      await owner.locator('#named input').fill(id);
      await owner.locator('#time').waitFor();
      await owner.locator('#custom-level input').fill(depth ?? '');
      await owner.locator('#choose button.button').click();
      for (const reload of [false, true]) {
        if (reload) await panel();
        const suffix = depth ? ' · ' + depth : '';
        await row.getByText(label + suffix, { exact: true }).waitFor();
        await row.click();
        const selected = owner.locator('#choose .choice:has(input:checked)');
        assert.equal(await selected.locator('input').inputValue(), id);
        assert.match(await selected.innerText(), depth ? /Words and pictures\./ : /Words only\./);
        assert.equal(await owner.locator('#time').isVisible(), !!depth);
        if (depth) await owner.locator('#time [value=' + depth + '][aria-pressed=true]').waitFor();
        if (reload && screens) await clean(owner, engine + '-' + key + '-' + id);
        await owner.locator('[data-key=back]').click();
      }
      await wire(reader, id, depth ?? undefined);
      if (key === 'model') await wire(other, MODELS[0].id, 'low');
      else await wire(other, pro, 'medium');
    }
  }

  // A save made from Friends & invites returns there with the same summary as Asking.
  const asking = owner.locator('.asking [data-key=friends-model] small');
  const friends = owner.locator('#askers [data-key=friends-model]');
  const compare = async (expected) => {
    const summary = await asking.textContent();
    assert.equal(summary, expected);
    if (screens && expected === 'Harbour Pro · xhigh') await clean(owner, engine + '-asking-summary');
    await owner.locator('.asking [data-key=friends]').click();
    assert.equal(await friends.locator('small').textContent(), summary);
    if (screens && expected === 'Harbour Pro · xhigh') await clean(owner, engine + '-friends-summary');
  };
  await compare('Harbour Pro · xhigh');
  const save = async (label, depth, expected) => {
    await friends.click();
    await owner.locator('#choose').getByText(label, { exact: true }).click();
    if (depth) await chooseLevel(owner, depth);
    else assert.equal(await owner.locator('#time').isVisible(), false);
    await owner.locator('#choose button.button').click();
    assert.equal(await friends.locator('small').textContent(), expected);
    await owner.locator('[data-key=back]').click();
    await owner.locator('[data-key=asking]').click();
    await compare(expected);
  };
  await save('Harbour Pro', 'low', 'Harbour Pro · low');
  await save('Harbour Small', null, 'Harbour Small');

  // A second window has cached the depthless choice before the owner changes it.
  const other = await owner.context().newPage();
  other.setDefaultTimeout(WAIT);
  await other.goto(new URL(owner.url()).origin);
  await toLibrary(other);
  await account(other);
  await other.locator('[data-key=asking] small').waitFor();
  await save('Harbour Pro', 'xhigh', 'Harbour Pro · xhigh');
  await other.locator('[data-key=friends]').click();
  const model = other.locator('#askers [data-key=friends-model] small');
  assert.equal(await model.textContent(), 'Harbour Pro · xhigh');
  const draft = other.locator('form.ask input');
  await draft.fill('Test draft friend');
  const input = await draft.elementHandle();
  if (screens) await clean(other, engine + '-friends-entry');
  await save('Harbour Small', null, 'Harbour Small');
  const sharing = owner.locator('#askers [data-key=new-friends]');
  const before = await sharing.getAttribute('aria-checked');
  await sharing.click();
  const after = String(before !== 'true');
  await owner.locator('#askers [data-key=new-friends][aria-checked=' + after + ']').waitFor();
  await other.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await until(
    async () => (await model.textContent()) === 'Harbour Small',
    'the new model in the second window',
  );
  assert.equal(await other.locator('#askers [data-key=new-friends]').getAttribute('aria-checked'), after);
  assert(await input.evaluate((el) => el.isConnected));
  assert.equal(await draft.inputValue(), 'Test draft friend');
  if (screens) await clean(other, engine + '-friends-refresh');
  await other.close();
  await sharing.click();
  await owner.locator('#askers [data-key=new-friends][aria-checked=' + before + ']').waitFor();
  await save('Harbour Pro', 'xhigh', 'Harbour Pro · xhigh');
}

async function localDepth(owner, friend, up) {
  const check = async (page, think, budget) => {
    const ok = await page.evaluate(async () => {
      const response = await fetch('/api/companion/ask', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          threadId: 'mark',
          editionId: 'book',
          editionHash: 'hash',
          format: 'manga',
          direction: 'rtl',
          task: 'discuss',
          horizonFraction: 0.4,
          horizonLabel: 'p. 2',
          currentPage: 2,
          bookTitle: 'A book',
          focus: { kind: 'panel', text: 'Opening page' },
          before: ['earlier'],
          question: 'Who is speaking?',
          history: [],
          scope: 'through_here',
        }),
      });
      return response.ok && (await response.text()).includes('"type":"complete"');
    });
    assert(ok);
    const body = up.asked.at(-1);
    assert.deepEqual([body.think, body.options.num_predict], [think, budget]);
  };
  await owner.locator('[data-key=back]').click();
  await owner.locator('[data-key=asking]').click();
  for (const [key, reader, other] of [
    ['model', owner, friend],
    ['friends-model', friend, owner],
  ]) {
    for (const [depth, think, budget] of [
      ['off', false, 512],
      ['on', true, 1024],
    ]) {
      await owner.locator('[data-key=' + key + ']').click();
      await chooseLevel(owner, depth);
      await owner.locator('#choose button.button').click();
      await owner
        .locator('[data-key=' + key + ']')
        .getByText(new RegExp('\\b' + depth + '\\b', 'i'))
        .waitFor();
      await check(reader, think, budget);
      await check(other, key === 'friends-model', key === 'model' ? 512 : 1024);
    }
  }
  await owner.locator('[data-key=model]').click();
  await owner.locator('#choose label').filter({ hasText: 'plain' }).click();
  await owner.locator('#time').waitFor({ state: 'hidden' });
  await owner.locator('#choose button.button').click();
  await owner.locator('[data-key=model]').getByText('plain', { exact: true }).waitFor();
  await check(owner, undefined, 1024);
}

async function responsiveAccount(page) {
  // The page keeps its own time: this process has other walks to run meanwhile.
  await page.evaluate(() => {
    window.beats = [performance.now()];
    window.beat = setInterval(() => window.beats.push(performance.now()), 100);
  });
  const began = Date.now();
  await page.locator('a.tab[href="#account"]').click({ timeout: 2000 });
  await page
    .locator('#view h1')
    .filter({ hasText: /^Account$/ })
    .waitFor({ timeout: 2000 });
  assert(Date.now() - began < 2000);
  await page.locator('#alerts').waitFor();
  await page.locator('[data-key=asking]').click();
  await page.locator('[data-key=model]').waitFor();
  await page.locator('[data-key=back]').click();
  await page.locator('[data-key=friends]').click();
  await page.locator('#askers').waitFor();
  await page.waitForTimeout(550);
  const beats = await page.evaluate(() => {
    clearInterval(window.beat);
    return [...window.beats, performance.now()];
  });
  assert(beats.length >= 7);
  const longest = Math.max(...beats.slice(1).map((time, i) => time - beats[i]));
  assert(longest < 500, `Account stalled the main thread for ${Math.round(longest)}ms`);
}

/** The owner shares it, a friend asks without setting anything up, and access ends. */
async function friends(browser, width, up, local = false) {
  const front = await secure(temp);
  const { origin } = front;
  const data = join(temp, (local ? 'local-' : 'friends-') + browser.name() + width);
  cpSync(join(temp, 'data'), data, { recursive: true });
  const errors = [];
  const keys = await chromium.launch({ args: ['--ignore-certificate-errors'] });
  const reading = browser === chromium ? keys : await browser.launch();
  let server;
  try {
    const args = ['--data-dir', data, '--mode', 'friends', '--public-url', origin];
    const link = execFileSync(bin, ['owner-link', ...args], { encoding: 'utf8' }).trim();
    const connection = (kind) =>
      local
        ? {
            [`READWAN_${kind}_PROVIDER`]: 'local',
            [`READWAN_${kind}_MODEL`]: 'harbour',
            [`READWAN_${kind}_URL`]: up.url,
          }
        : CONNECTED(up, kind);
    server = await serve(
      [
        '--bind',
        '127.0.0.1:0',
        ...args,
        '--library-dir',
        join(temp, 'library'),
        '--vapid-public-key',
        'auto',
      ],
      { ...connection('ASK'), ...connection('ASK_FRIENDS') },
    );
    front.upstream = server.url;
    /** Passkeys need Chromium here. What follows happens in the browser that is walked. */
    const person = async (url, name) => {
      const first = await newcomer(keys, url, name, { errors });
      const context = await reading.newContext({
        viewport: { width, height: SIZES[width] },
        ignoreHTTPSErrors: true,
        storageState: { cookies: await first.context().cookies(), origins: [] },
      });
      const p = await context.newPage();
      p.setDefaultTimeout(WAIT);
      p.on('pageerror', (e) => errors.push(e.message));
      await p.addInitScript((theme) => localStorage.setItem('readwan-theme', theme), theme);
      await p.goto(origin);
      await toLibrary(p);
      return p;
    };
    const owner = await person(link, 'Test Owner');
    await responsiveAccount(owner);
    // Everyone who joins from now on may ask, or not.
    const fresh = owner.getByRole('switch', { name: 'Share with new friends' });
    const auto = width === 390;
    if ((await fresh.getAttribute('aria-checked')) !== String(auto)) {
      await fresh.click();
      await owner.getByRole('switch', { name: 'Share with new friends', checked: auto }).waitFor();
    }
    await owner.locator('form input').fill('Test Friend');
    const invite = answer(owner, 'owner/invites', 'POST');
    await owner.getByText('Create invite').click();
    const friend = await person((await (await invite).json()).url, 'Test Friend');
    await owner.locator('dialog button').first().click();
    await account(friend);
    await friend
      .locator('[data-key=asking]')
      .getByText(auto ? 'Included with this library' : 'Not connected', { exact: true })
      .waitFor();
    await owner.locator('[data-key=back]').click();
    await owner.getByText('Friends & invites').click();
    const entry = owner.locator('#friends > section').filter({ hasText: 'Test Friend' });
    await entry.getByText('0 questions', { exact: true }).waitFor();
    if (!auto) {
      const summary = await owner.context().newPage();
      await summary.goto(origin + '/#account');
      await summary.locator('[data-key=asking]').click();
      const count = summary.locator('.asking [data-key=friends] small');
      assert.equal(await count.textContent(), 'Shared with 0 friends');
      const granted = answer(owner, 'owner/companion/friends/', 'PUT');
      await entry.getByRole('switch', { name: 'Asking', exact: true, checked: false }).click();
      assert.equal((await granted).status(), 200);
      await summary.evaluate(() => window.dispatchEvent(new Event('pageshow')));
      await count.getByText('Shared with 1 friend', { exact: true }).waitFor();
      await summary.close();
    }
    await entry.getByRole('switch', { name: 'Asking', exact: true, checked: true }).waitFor();
    if (local) return await localDepth(owner, friend, up);
    await clean(owner, '6-friends');

    // Nothing to set up.
    await friend.reload();
    await toLibrary(friend);
    await account(friend);
    await friend
      .locator('[data-key=asking]')
      .getByText('Included with this library', { exact: true })
      .waitFor();
    await friend.locator('[data-key=asking]').click();
    await friend.getByText('Included with this library.', { exact: true }).waitFor();
    await friend.getByText(/Your questions stay private to you\./).waitFor();
    assert.equal(await friend.locator('#with-key').count(), 0);
    assert.doesNotMatch(await friend.locator('main').innerText(), /harbour/i);
    await clean(friend, '6-covered');
    await friend.getByText('Use your own account or key', { exact: true }).click();
    await friend.locator('#with-key').waitFor();
    assert.equal(await friend.locator('[data-key=friends-model]').count(), 0);
    await friend.locator('nav').getByText('Library', { exact: true }).click();
    await open(friend, TITLE);
    await select(friend, 'spleen');
    await pop(friend).getByText('A feeling of resentful anger.').waitFor();
    await friend.keyboard.press('Escape');
    await pop(friend).waitFor({ state: 'hidden' });
    await select(friend, PHRASE);
    await friend.locator('#ask').click();
    const question = answer(friend, 'companion/ask', 'POST');
    await friend.locator('.suggest').first().click();
    await answered(friend);
    await friend.keyboard.press('Escape');
    await until(
      () =>
        friend.evaluate(
          async () => (await (await fetch('/api/companion/state?since_revision=0')).json()).threads.length,
        ),
      'the note of the friend to be kept',
    );
    // The owner sees that a question was asked, and never what it said.
    const private_ = await owner.evaluate(async () => {
      const [mine, list] = await Promise.all(
        ['companion/state?since_revision=0', 'owner/companion/friends'].map(async (path) =>
          (await fetch('/api/' + path)).text(),
        ),
      );
      return mine + list;
    });
    assert(!private_.includes('What does this mean?') && !private_.includes(PHRASE));
    await owner.locator('[data-key=back]').click();
    await owner.getByText('Friends & invites').click();
    await entry.getByText('1 question', { exact: true }).waitFor();

    const count = () =>
      owner.evaluate(
        async () =>
          (await (await fetch('/api/account/companion/status')).json()).ownerSharing.sharedFriendCount,
      );
    if (auto) {
      const direct = await owner.evaluate(
        async () =>
          (
            await (
              await fetch('/api/owner/invites', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ label: 'Test manager', role: 'admin' }),
              })
            ).json()
          ).url,
      );
      const manager = await person(direct, 'Test manager');
      const shared = async (p) => {
        const result = await p.evaluate(
          async (body) => {
            const status = await (await fetch('/api/account/companion/status')).json();
            const reply = await fetch('/api/companion/ask', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body,
            });
            return [status.source, reply.status, (await reply.text()).includes('"type":"complete"')];
          },
          (await question).request().postData(),
        );
        assert.deepEqual(result, ['shared', 200, true]);
        assert.equal(up.asked.at(-1).effort, 'low');
      };
      await shared(manager);
      await entry.locator('[data-key=role]').click();
      await entry.locator('[data-key=role][aria-checked=true]').waitFor();
      await entry.getByText('1 question', { exact: true }).waitFor();
      assert.equal(await count(), 2);
      await shared(friend);
      for (const enabled of [false, true]) {
        await entry.locator('[data-key=asks]').click();
        await entry.locator('[data-key=asks][aria-checked=' + enabled + ']').waitFor();
        await entry.getByText('2 questions', { exact: true }).waitFor();
        assert.equal(await count(), enabled ? 2 : 1);
      }
      await entry.locator('[data-key=role]').click();
      await entry.locator('[data-key=role][aria-checked=false]').waitFor();
      assert.equal(await count(), 2);
    }

    if (auto) await modelSwitches(owner, friend, up, (await question).request().postData(), browser.name());

    const kept = () =>
      friend.evaluate(async () => (await indexedDB.databases()).map(({ name }) => name).sort());
    assert((await kept()).some((name) => name.startsWith('readwan-margin-')));
    assert((await kept()).some((name) => name.startsWith('readwan-words-')));
    if (width === 1280) {
      await entry.getByRole('button', { name: 'Remove', exact: true }).click();
      await owner.locator('dialog[open]').getByRole('button', { name: 'Remove', exact: true }).click();
      await entry.getByText('No signed-in devices.', { exact: true }).waitFor();
      assert.doesNotMatch(await entry.innerText(), /No password is set/);
      await clean(owner, browser.name() + '-friend-devices');
    }
    const revoked = answer(owner, 'owner/accounts/', 'POST');
    await entry.getByText('Revoke access').click();
    await owner.locator('dialog[open]').getByRole('button', { name: 'Revoke access', exact: true }).click();
    assert.equal((await revoked).status(), 204);
    assert.equal(await count(), auto ? 1 : 0);
    await friend.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await friend.locator('.plate').waitFor();
    await friend.waitForFunction(() => !localStorage.getItem('readwan-locked'));
    assert.deepEqual(await kept(), []);
    assert.deepEqual(errors, []);
  } finally {
    await keys.close();
    if (reading !== keys) await reading.close();
    if (server) await stop(server.child);
    front.close();
  }
}

/* ---------- running them ---------- */

async function run(browser, width, name) {
  const up = await upstream();
  let server, launched;
  try {
    if (name === 'friends' || name === 'localDepth')
      return await friends(browser, width, up, name === 'localDepth');
    const data = join(temp, `${browser.name()}-${width}-${name}`);
    cpSync(join(temp, 'data'), data, { recursive: true });
    const launch = () =>
      serve(
        [
          '--bind',
          '127.0.0.1:0',
          '--data-dir',
          data,
          '--library-dir',
          join(temp, 'library'),
          ...(name === 'without' ? ['--companion-enabled=false'] : []),
        ],
        {
          READWAN_PASSWORD: password,
          READWAN_ASK_PKCE_RUNTIME_URL: up.url,
          ...(['words', 'pictures', 'depth', 'refresh', 'refusal', 'rotation', 'sheets', 'presets'].includes(name)
            ? CONNECTED(up)
            : {}),
          ...(['depth', 'refresh', 'presets'].includes(name) ? CONNECTED(up, 'ASK_FRIENDS') : {}),
        },
      );
    server = await launch();
    const restart = async () => {
      await stop(server.child);
      Object.assign(server, await launch());
    };
    const options = {
      viewport: { width, height: SIZES[width] },
      deviceScaleFactor: screens ? 2 : 1,
      // One browser lets a service worker's requests past the stand-ins this walk relies on.
      ...(['asking', 'refresh'].includes(name) && { serviceWorkers: 'block' }),
    };
    let context;
    if (['dictionary', 'savedDictionary', 'retryDictionary'].includes(name)) {
      context = launched = await browser.launchPersistentContext(join(data, 'profile'), options);
    } else {
      launched = await browser.launch();
      context = await launched.newContext(options);
    }
    await context.addInitScript((theme) => localStorage.setItem('readwan-theme', theme), theme);
    const p = await context.newPage();
    p.setDefaultTimeout(WAIT);
    const errors = [],
      calls = [];
    p.on('pageerror', (e) => errors.push(e.message));
    p.on('console', (message) => {
      if (message.type() !== 'error') return;
      const { url } = message.location();
      // Not signed in yet, a refusal that was asked for, or no server any more.
      const expected =
        p.offline ||
        /\/api\/account$/.test(url) ||
        url === server.url + '/' ||
        /companion\/(connect|device)/.test(url);
      if (!expected) errors.push(message.text() + ' ' + url);
    });
    p.on('request', (r) => {
      const { pathname, origin } = new URL(r.url());
      if (pathname.startsWith('/api/')) calls.push(pathname);
      if (/^https?:/.test(origin) && origin !== server.url) errors.push('Left this machine: ' + r.url());
    });
    try {
      await walks[name]({ p, up, server, context, calls, restart });
      assert.deepEqual(errors, []);
    } catch (e) {
      const at = join(
        process.env.READWAN_E2E_LOG_DIR ?? tmpdir(),
        `companion-${browser.name()}-${width}-${name}.png`,
      );
      await p.screenshot({ path: at }).catch(() => {});
      console.log(
        'seen',
        at,
        errors,
        (await p.evaluate(() => document.body.innerText).catch(() => '')).slice(0, 400),
      );
      throw e;
    }
  } finally {
    up.held = false;
    await launched?.close();
    if (server) await stop(server.child);
    up.close();
  }
}

const parts = [chromium, webkit].flatMap((browser) => [
  ...Object.keys(SIZES).flatMap((width) =>
    ['words', 'pictures', 'asking', 'friends'].map((name) => [browser, +width, name]),
  ),
  [browser, 390, 'rotation'],
  [browser, 390, 'localDepth'],
  [browser, 1280, 'refusal'],
  [browser, 1280, 'sheets'],
  [browser, 390, 'presets'],
  [browser, 390, 'choices'],
  [browser, 390, 'depth'],
  [browser, 390, 'refresh'],
  [browser, 390, 'without'],
  [browser, 768, 'dictionary'],
  [browser, 768, 'savedDictionary'],
  [browser, 768, 'missingDictionary'],
  [browser, 768, 'retryDictionary'],
]);
const wanted = new RegExp(process.argv[2] ?? '');
try {
  if (!process.env.READWAN_BUILT) build();
  mkdirSync(join(temp, 'library/Books'), { recursive: true });
  spouter(join(temp, 'library/Books', TITLE + '.epub'));
  await fill(join(temp, 'library'), join(temp, 'data'));
  const chosen = parts.filter(([browser, width, name]) => wanted.test(`${browser.name()}-${width} ${name}`));
  assert(chosen.length, 'nothing matches');
  await Promise.all(
    Array.from({ length: Number(process.env.READWAN_E2E_SIDE ?? 2) }, async () => {
      while (chosen.length) {
        const [browser, width, name] = chosen.shift();
        const label = `${browser.name()}-${width} ${name}`;
        const began = Date.now();
        try {
          await run(browser, width, name);
          console.log(label, 'PASS', Math.round((Date.now() - began) / 1000) + 's');
        } catch (e) {
          process.exitCode = 1;
          console.error(label, 'FAIL', e);
        }
      }
    }),
  );
} finally {
  rmSync(temp, { recursive: true, force: true });
}
