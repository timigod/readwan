// Finding something to read, asking for it and seeing it arrive, against the real server. The
// catalogues and the source are stand-ins on this machine. `chromium-390` runs one browser at one
// size, `pictures <folder> 390` saves every view at that size in two themes.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { chromium, webkit } from 'playwright';
import { bin, build, fill, serve, stop, toLibrary } from './harness.mjs';
import { catalogue, comic, pictures } from './catalogue.mjs';
import { check } from './check.mjs';
import { newcomer, secure } from './people.mjs';

const SIZES = [
  [390, 844],
  [768, 1024],
  [1280, 820],
];
const temp = mkdtempSync(join(tmpdir(), 'rw-m2c-'));
const children = [];

/** A library for two people, with one collection of a series on its shelf already. */
async function opened(name) {
  const folder = join(temp, name),
    data = join(folder, 'data'),
    library = join(folder, 'library');
  mkdirSync(folder);
  await fill(library, data);
  const collection =
    '<Title>Night Ferry v01-03</Title><Series>Night Ferry</Series><Writer>Ren Kisaragi</Writer>';
  writeFileSync(join(library, 'Manga', 'Night Ferry v01-03.cbz'), await comic('night-ferry', 1, collection));
  const world = await catalogue(folder);
  const front = await secure(folder);
  const mode = ['--data-dir', data, '--mode', 'friends', '--public-url', front.origin];
  const link = execFileSync(bin, ['owner-link', ...mode], { encoding: 'utf8' }).trim();
  execFileSync(bin, ['import', library, '--library-dir', library, '--data-dir', data], { stdio: 'inherit' });
  const { child, url } = await serve([
    ...['--bind', '127.0.0.1:0', '--library-dir', library, ...mode],
    ...['--acquire-enabled', '--acquire-config', world.settings],
  ]);
  children.push(child);
  front.upstream = url;
  // Only one of the browsers has a software authenticator. The others borrow its sign-in.
  const browser = await chromium.launch({ args: ['--ignore-certificate-errors'] });
  const owner = await newcomer(browser, link, 'Robin');
  const invite = await owner.evaluate(() =>
    fetch('/api/owner/invites', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ label: 'Kit' }),
    }).then((r) => r.json()),
  );
  const friend = await newcomer(browser, invite.url, 'Kit');
  const people = { owner: await owner.context().cookies(), friend: await friend.context().cookies() };
  await browser.close();
  return {
    world,
    data,
    origin: front.origin,
    people,
    async close() {
      await stop(child);
      front.close();
      world.close();
    },
  };
}

/** One person at one screen, with the few things every step here does. */
async function visitor(browser, viewport, { origin, people }, who, errors, only = {}) {
  const context = await browser.newContext({
    viewport,
    ignoreHTTPSErrors: true,
    ...(viewport.width < 1000 && { hasTouch: true }),
    // A service worker would ask the server past the answer that is changed here.
    ...(only.look && { serviceWorkers: 'block' }),
  });
  await context.addCookies(people[who]);
  if (only.look)
    await context.route('**/api/capabilities', async (route) => {
      const reply = await route.fetch();
      await route.fulfill({ response: reply, json: { ...(await reply.json()), acquireEnabled: false } });
    });
  const refused = await pictures(context);
  const p = await context.newPage();
  p.setDefaultTimeout(24000);
  p.on('pageerror', (e) => errors.push(`${who} ${e.message}`));
  const calls = [];
  p.on('request', (r) => {
    const url = new URL(r.url());
    if (url.pathname.startsWith('/api/')) calls.push(r.method() + ' ' + url.pathname + url.search);
  });
  await p.goto(origin);
  await toLibrary(p);
  return Object.assign(p, {
    who,
    calls,
    referred: refused,
    tab: (name) => p.locator('nav').getByText(name, { exact: true }).click(),
    press: (name, within = p) => within.getByRole('button', { name, exact: true }).first().click(),
    /** An answer of the server to something that is about to happen. */
    reply: (method, path) =>
      p.waitForResponse(
        (r) => r.request().method() === method && new URL(r.url()).pathname.startsWith('/api/' + path),
      ),
    /** One format of what was found. */
    format: (family) => p.locator(`.filters button[value="${family}"]`).click(),
    async search(words) {
      await p.locator('.finder input').fill(words);
      await p.keyboard.press('Enter');
      await p.locator('#found[aria-busy=false]').waitFor();
    },
    async title(name) {
      await p.locator('#found').getByRole('button', { name, exact: true }).click();
      await p.locator('dialog.work .credits').waitFor();
      await p.locator('dialog.work .waiting').waitFor({ state: 'detached' });
      return p.locator('dialog.work');
    },
    part: (name) => p.locator(`dialog.work [data-part="${name}"]`),
    async requests() {
      await p.tab('Account');
      await p.locator('[data-key=arrivals]').click();
      await p.locator('#requests').waitFor();
    },
    entry: (title, section) =>
      p
        .locator(section ? `#requests section:has(h2:text-is("${section}")) .arrival` : '#requests .arrival')
        .filter({ hasText: title }),
  });
}
const api = (p, path, method = 'GET', body) =>
  p.evaluate(
    async ([path, method, body]) => {
      const reply = await fetch('/api/' + path, {
        method,
        ...(body && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
      });
      const text = await reply.text();
      return { status: reply.status, body: text && JSON.parse(text) };
    },
    [path, method, body],
  );

async function walk(browser, viewport) {
  const name = `${browser.name()}-${viewport.width}`;
  const home = await opened(name);
  const { world } = home;
  const errors = [];
  const running = await browser.launch();
  const say = (step) => console.log(name, step);
  let f, o;
  try {
    f = await visitor(running, viewport, home, 'friend', errors);
    o = await visitor(running, viewport, home, 'owner', errors);
    world.copies.set('Middlemarch', [1]);
    world.copies.set('Harbour Cat', [1, 2]);

    say('search');
    assert.equal(await f.locator('#coming').isVisible(), false);
    await f.tab('Library');
    await f.locator('.search input').fill('Middlemarch');
    await f.press('Search the catalogue for “Middlemarch”');
    await f.locator('#found[aria-busy=false]').waitFor();
    assert.equal(await f.locator('.finder input').inputValue(), 'Middlemarch');
    const found = f.locator('#found li');
    assert.equal(await found.count(), 1);
    const line = (title) => found.filter({ hasText: title });
    const asked = f.calls.filter((c) => c.includes('/api/discover')).length;
    // Search for the actual titles. The server filters out unrelated recommendations.
    for (const [family, title] of [
      ['book', 'Moby-Dick'],
      ['manga', 'Harbour Cat'],
      ['comic', 'Low Orbit'],
    ]) {
      await f.search(title);
      await line(title).waitFor();
      assert.equal(await f.locator(`.filters button[value="${family}"] b`).textContent(), ' 1');
      await f.format(family);
      await f.locator('#found[aria-busy=false]').waitFor();
      assert.equal(await found.count(), 1);
      if (family === 'book') await line(title).getByText('In library').waitFor();
      if (family === 'manga') assert.equal(await line(title).locator('.tag').count(), 0);
      await check(f);
      await f.format('');
    }
    // Live debounced search-as-you-type runs without a Search button.
    const live = f.waitForResponse((r) => r.url().includes('/api/discover?') && r.url().includes('zzz'));
    await f.locator('.finder input').fill('zzz');
    await live;
    assert(f.calls.filter((c) => c.includes('/api/discover')).length > asked);
    await f.getByText('Nothing found').waitFor();
    world.down = true;
    await f.search('sea of trouble');
    await f.getByText('Could not search right now').waitFor();
    await check(f);
    world.down = false;
    await f.locator('.finder input').fill('Moby-Dick');
    await f.keyboard.press('Enter');
    await found.first().waitFor();

    say('a book, asked for and approved');
    let sheet = await f.title('Moby-Dick');
    await sheet.getByText('In library').waitFor();
    await sheet
      .getByRole('button', { name: /^(Read|Continue)/ })
      .first()
      .waitFor();
    await sheet.getByRole('link', { name: 'Open Library' }).waitFor();
    await f.keyboard.press('Escape');
    await sheet.waitFor({ state: 'detached' });
    await f.search('Middlemarch');
    sheet = await f.title('Middlemarch');
    await check(f);
    const created = f.reply('POST', 'acquire/requests');
    await f.press('Request book', sheet);
    assert.equal((await created).status(), 201);
    await sheet.getByText('On the way').waitFor();
    assert.equal(await sheet.getByRole('button', { name: 'Request book' }).count(), 0);
    await f.press('See requests', sheet);
    await f.entry('Middlemarch', 'On the way').getByText('Requested').waitFor();
    for (const verb of ['Approve', 'Decline', 'Try again'])
      assert.equal(await f.locator('#requests').getByRole('button', { name: verb }).count(), 0, verb);
    await check(f);

    const release = { search: world.hold('search'), fetch: world.hold('fetch') };
    await o.tab('Account');
    await o.getByText('1 waiting for your answer').waitFor();
    await o.locator('[data-key=arrivals]').click();
    const waiting = o.entry('Middlemarch', 'Waiting for your answer');
    await waiting.getByText('Asked by Kit').waitFor();
    await check(o);
    await o.press('Approve', waiting);
    await o.entry('Middlemarch', 'On the way').getByText('Looking for a copy').waitFor();
    await f.tab('Reading');
    const coming = f.locator('#coming li').filter({ hasText: 'Middlemarch' });
    await coming.getByText('Looking for a copy').waitFor();
    assert.equal(await coming.getByRole('button').count(), 0);
    await check(f);
    release.search();
    await coming.getByText('Downloading').waitFor();
    release.fetch();
    await coming.getByText('Ready to read').waitFor();
    await coming.getByRole('button', { name: 'Read Middlemarch' }).waitFor();
    const cut = await coming.locator('.cap > span').evaluate((el) => el.scrollWidth > el.clientWidth);
    assert.equal(cut, false, 'its stage is cut short');
    // It stands on the shelf too, without a reload.
    await f.tab('Library');
    await f.locator('.shelf strong').getByText('Middlemarch', { exact: true }).waitFor();
    await f.requests();
    const ready = f.entry('Middlemarch', 'Earlier');
    await ready.getByText('Ready to read').waitFor();
    await check(f);
    await f.press('Open', ready);
    await f.locator('#stage[data-ready]').waitFor();
    if (!(await f.locator('.controls').count())) await f.mouse.click(viewport.width / 2, viewport.height / 2);
    await f.locator('#back').click();
    await f.locator('nav').waitFor();

    say('a series, and what a collection holds');
    await f.tab('Find');
    await f.search('Night Ferry');
    sheet = await f.title('Night Ferry');
    for (const n of [1, 2, 3])
      await f
        .part('Vol. ' + n)
        .getByRole('button', { name: /^Open/ })
        .waitFor();
    assert.equal(await sheet.locator('[data-ask]').count(), 9);
    await f.press('Request Vol. 5', sheet);
    await f.part('Vol. 5').getByText('On the way').waitFor();
    // Someone else was first with the next one, which is not a mistake of anyone.
    const { body: work } = await api(o, 'discover/work/mangaupdates/72');
    const span = { kind: 'volume', start: 6, end: 6 };
    assert.equal(
      (await api(o, 'acquire/requests', 'POST', { workId: work.workId, span, language: 'en' })).status,
      201,
    );
    const late = f.reply('POST', 'acquire/requests');
    await f.press('Request Vol. 6', sheet);
    assert.equal((await late).status(), 409);
    await f.part('Vol. 6').getByText('On the way').waitFor();
    await check(f);
    // The catalogue only names the author on the page of the series. From there the list knows it too.
    await f.keyboard.press('Escape');
    assert.equal(await line('Night Ferry').getByText('In library').count(), 0);
    await line('Night Ferry').getByText('On the way').waitFor();
    sheet = await f.title('Night Ferry');

    say('following');
    const kept = async () => (await api(f, 'acquire/follows')).body.follows.map((x) => [x.policy, x.paused]);
    await sheet.locator('[data-key=follow]').click();
    const switched = (on) => sheet.locator(`#follow .switch[aria-checked=${on}]`).waitFor();
    await switched(true);
    assert.deepEqual(await kept(), [['pilot_rolling', false]]);
    const how = sheet.getByLabel('How to follow', { exact: true });
    assert.equal(await how.inputValue(), 'pilot_rolling');
    const room = await how.evaluate((el) => {
      const pen = document.createElement('canvas').getContext('2d');
      const { font, paddingLeft, paddingRight } = getComputedStyle(el);
      pen.font = font;
      const words = pen.measureText(el.selectedOptions[0].text).width;
      return el.clientWidth - parseFloat(paddingLeft) - parseFloat(paddingRight) - words;
    });
    assert.ok(room >= 0, `the way of following is cut short by ${-room}px`);
    // Nothing new comes out of a series that is complete.
    assert.equal(await how.locator('option[value=ongoing_only]').count(), 0);
    await check(f);
    await sheet.locator('[data-key=stop]').click();
    await switched(false);
    assert.deepEqual(await kept(), []);
    await sheet.locator('[data-key=follow]').click();
    await switched(true);
    await f.keyboard.press('Escape');
    await f.requests();
    const followed = f.entry('Night Ferry', 'Tracked series');
    await followed.locator('select').selectOption('ongoing_only');
    await f.waitForFunction(() => document.querySelector('.followed select')?.value === 'ongoing_only');
    await f.press('Pause', followed);
    await followed.getByText('Paused').waitFor();
    assert.deepEqual(await kept(), [['ongoing_only', true]]);
    await check(f);
    // A series that is paused can be resumed where it is shown.
    await f.tab('Find');
    sheet = await f.title('Night Ferry');
    await sheet.getByText('Nothing new comes until you resume.').waitFor();
    await f.press('Resume', sheet);
    await sheet.getByText('Nothing new comes until you resume.').waitFor({ state: 'detached' });
    assert.deepEqual(await kept(), [['ongoing_only', false]]);
    await f.keyboard.press('Escape');
    await f.requests();
    await f.press('Stop following', followed);
    await followed.waitFor({ state: 'detached' });
    assert.deepEqual(await kept(), []);

    say('as many as one friend may ask for');
    await f.tab('Find');
    await f.search('Low Orbit');
    await f.title('Low Orbit');
    sheet = f.locator('dialog.work');
    assert.equal(await sheet.locator('li').count(), 25);
    await sheet.locator('#parts .pills button[value="19"]').click();
    await f.part('Issue #500').waitFor();
    await sheet.locator('[data-key=follow]').waitFor();
    await sheet.locator('#parts .pills button[value="0"]').click();
    // What is here and was not read yet counts too.
    const mine = async () =>
      (await api(f, 'acquire/requests')).body.requests.filter((r) => r.stage !== 'Cancelled');
    let issue = 1;
    for (let status = 201; ; issue++) {
      const reply = f.reply('POST', 'acquire/requests');
      await f.press(`Request Issue #${issue}`, sheet);
      status = (await reply).status();
      if (status === 409) break;
      assert.equal(status, 201);
      await f.part(`Issue #${issue}`).getByText('On the way').waitFor();
    }
    assert((await mine()).length >= 5);
    await f
      .part(`Issue #${issue}`)
      .getByText('Start reading a requested book or cancel a request to make room.')
      .waitFor();
    await sheet.getByRole('button', { name: `Request Issue #${issue}` }).waitFor();
    await check(f);
    await f.keyboard.press('Escape');

    say('declined, cancelled and tried again');
    await o.requests();
    const first = o.entry('Issue #1', 'Waiting for your answer');
    await o.press('Decline', first);
    await o.entry('Issue #1', 'Earlier').getByText('Cancelled').waitFor();
    await o.press('Approve', o.entry('Night Ferry', 'Waiting for your answer'));
    // Nobody has this one, so it needs someone to look at it.
    const stuck = o.entry('Vol. 5', 'Needs attention');
    await stuck.getByText('Needs attention').waitFor();
    await stuck.getByRole('button', { name: 'Try again' }).waitFor();
    await check(o);
    await f.requests();
    await f.entry('Vol. 5', 'Needs attention').getByText('Needs attention').waitFor();
    assert.equal(await f.getByRole('button', { name: 'Try again' }).count(), 0);
    const before = (await mine()).length;
    await f.press('Cancel', f.entry('Issue #2', 'On the way'));
    await f.entry('Issue #2', 'Earlier').getByText('Cancelled').waitFor();
    assert.equal((await mine()).length, before - 1);
    world.copies.set('Night Ferry', [5]);
    await o.press('Try again', stuck);
    await o.entry('Vol. 5', 'Earlier').getByText('Ready to read').waitFor();

    say('following collected comic volumes');
    await o.tab('Find');
    await o.search('The Salt Road');
    const trade = await o.title('The Salt Road');
    await trade.getByText(/^Gets the first volume,/).waitFor();
    await trade.locator('[data-key=follow]').click();
    // This source has no copies of The Salt Road. Wait for the settled state.
    await o.part('Vol. 1').getByText('Needs attention').waitFor();
    await trade.getByText(/^Gets the first volume,/).waitFor();
    await trade.getByLabel('How to follow', { exact: true }).selectOption('ongoing_only');
    await trade.getByText('Gets only the volumes that come out from now on.').waitFor();
    await o.keyboard.press('Escape');

    if (viewport.width === 768) {
      say('new issues without a default unit');
      const { DatabaseSync } = await import('node:sqlite');
      const db = new DatabaseSync(join(home.data, 'acquire.db'));
      db.exec('PRAGMA busy_timeout = 5000');
      try {
        const path = 'discover/work/metron/10';
        const { workId } = (await api(o, path)).body;
        const follow = { workId, policy: 'ongoing_only', lookaheadUnits: 1 };
        assert.equal((await api(o, 'acquire/follows', 'POST', follow)).status, 201);
        const issues = async () =>
          (await api(o, 'acquire/requests')).body.requests
            .filter((r) => r.title === world.ongoing.title)
            .sort((a, b) => a.span.start - b.span.start);
        const refresh = async (n) => {
          world.ongoing.count = n;
          db.prepare('UPDATE work_external_refs SET expires_at=0 WHERE work_id=?').run(workId);
          assert.equal((await api(o, path)).body.latestUnit, n);
          assert.equal(
            db.prepare('SELECT default_unit FROM works WHERE id=?').get(workId).default_unit,
            null,
          );
          assert.equal(
            db.prepare('SELECT began_after FROM follows WHERE work_id=?').get(workId).began_after,
            n,
          );
        };
        await refresh(3);
        await refresh(4);
        const list = await issues();
        assert.deepEqual(
          list.map((r) => r.span.start),
          [3, 4],
        );
        assert.equal((await api(o, 'acquire/requests/' + list[0].id, 'DELETE')).status, 200);
        await refresh(4);
        assert.deepEqual(
          (await issues()).map((r) => r.id),
          list.map((r) => r.id),
        );
      } finally {
        db.close();
      }
    }

    say('the next volume, from the end of the last');
    const { items } = (await api(o, 'library?group=series')).body;
    world.copies.set('Night Ferry', [4, 5, 7]);
    const from = items.find((b) => b.nextUnowned && /Night Ferry/.test(b.title));
    assert(from, 'nothing to ask for');
    await o.tab('Library');
    await o.locator('#shelf').waitFor();
    await o.evaluate(
      (id) =>
        (
          document.querySelector(`#shelf [data-book="${id}"]`) ?? document.querySelector('.cap[data-stack]')
        ).click(),
      from.editionId,
    );
    await o.waitForTimeout(400);
    if (await o.locator('dialog.series').count())
      await o.locator(`dialog [data-book="${from.editionId}"]`).click();
    await o.locator('#stage[data-ready]').waitFor();
    // The end is a page of its own, past the last one.
    for (let i = 0; i < 9 && !(await o.locator('#end .button').count()); i++) {
      await o.keyboard.press('ArrowLeft');
      await o.waitForTimeout(350);
    }
    const next = o.reply('POST', 'acquire/requests');
    await o
      .locator('#end')
      .getByRole('button', { name: 'Get ' + from.nextUnowned.label })
      .click();
    assert.equal((await next).status(), 201);
    await o
      .locator('.notice')
      .getByText(from.nextUnowned.label + ' is on')
      .waitFor();

    say('a server that can only look');
    assert.deepEqual(f.referred, [], 'cover sites are not told where they are shown');
    await f.context().close();
    f = await visitor(running, viewport, home, 'friend', errors, { look: true });
    assert.equal(await f.locator('#coming').count(), 0);
    await f.tab('Account');
    await f.locator('#devices .setting').first().waitFor();
    assert.equal(await f.locator('[data-key=arrivals], [data-key=requests]').count(), 0);
    await f.tab('Find');
    await f.search('Night Ferry');
    sheet = await f.title('Night Ferry');
    await f.part('Vol. 1').getByRole('button', { name: /^Open/ }).waitFor();
    assert.equal(await sheet.getByRole('button', { name: /Request|Follow/ }).count(), 0);
    await check(f);
    assert.deepEqual(errors, []);
    say('PASS');
  } catch (e) {
    for (const p of [f, o].filter(Boolean)) {
      console.log(p.who, p.calls.slice(-8), await p.evaluate(() => document.body.innerText.slice(0, 600)));
      await p.screenshot({ path: join(process.env.READWAN_E2E_LOG_DIR ?? tmpdir(), `${name}-${p.who}.png`) });
    }
    console.log(errors);
    throw e;
  } finally {
    await running.close();
    await home.close();
  }
}

/** A library that cannot look for books shows no sign of it, and fetches none of the code for it. */
async function without(browser) {
  const data = join(temp, 'without-' + browser.name()),
    library = join(data, 'library');
  mkdirSync(data);
  await fill(library, join(data, 'data'));
  const { child, url } = await serve(
    ['--bind', '127.0.0.1:0', '--data-dir', join(data, 'data'), '--library-dir', library],
    { READWAN_PASSWORD: 'only-for-this-test' },
  );
  children.push(child);
  const running = await browser.launch();
  try {
    const p = await running.newPage({ viewport: { width: 390, height: 844 } });
    p.setDefaultTimeout(24000);
    const fetched = [];
    p.on('request', (r) => fetched.push(r.url()));
    await p.goto(url);
    await p.locator('#password').fill('only-for-this-test');
    await p.getByText('Sign in', { exact: true }).click();
    await toLibrary(p);
    const { body } = await api(p, 'capabilities');
    assert.equal(Boolean(body.discoverEnabled || body.acquireEnabled), false);
    assert.equal(await p.locator('#coming').count(), 0);
    await p.locator('.search input').fill('nothing like this');
    await p.getByText('No matching titles.').waitFor();
    for (const words of ['Find more', 'Not on your shelf?'])
      assert.equal(await p.getByText(words).count(), 0);
    await p.locator('nav').getByText('Account', { exact: true }).click();
    await p.locator('#devices .setting').first().waitFor();
    assert.equal(await p.locator('[data-key=arrivals], [data-key=requests]').count(), 0);
    assert.deepEqual(
      fetched.filter((u) => /\/api\/(discover|acquire)|\/(discover|arrivals)[-.]/.test(u)),
      [],
    );
    console.log(browser.name(), 'without', 'PASS');
  } finally {
    await running.close();
    await stop(child);
  }
}

try {
  build();
  const [only, folder, size] = process.argv.slice(2);
  if (only === 'pictures') {
    const { capture } = await import('./pictures.mjs');
    const sizes = SIZES.filter(([width]) => !size || width === +size);
    await capture({ folder, opened, visitor, api, sizes });
  } else
    for (const browser of [chromium, webkit]) {
      const wanted = (part) => !only || new RegExp(only).test(`${browser.name()}-${part}`);
      if (wanted('without')) await without(browser);
      for (const [width, height] of SIZES) if (wanted(width)) await walk(browser, { width, height });
    }
} finally {
  for (const child of children) await stop(child);
  rmSync(temp, { recursive: true, force: true });
}
