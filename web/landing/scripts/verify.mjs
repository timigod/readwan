/**
 * Opens the built page in Chromium and WebKit, on a desk and on a phone, and checks what a visitor
 * gets. Pictures go to $SCREENS, or .try-pack/screens. Run `npm run verify` to build first.
 */
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { chromium, webkit } from 'playwright';
import sharp from 'sharp';
import { serve } from './serve.mjs';

const root = resolve(import.meta.dirname, '..');
const dist = join(root, 'dist');
const screens = process.env.SCREENS ?? join(root, '.try-pack/screens');
mkdirSync(screens, { recursive: true });
const THEMES = ['paper', 'warm', 'sepia', 'oled-dark'];
const SCENES = ['hero', 'find', 'ask', 'friends', 'offline'];
const VIEWS = [['desktop', 1280, 820], ['tablet', 768, 1024], ['phone', 390, 844]];
/** Where a link at the top of the page goes, and the picture it is there to show. */
const PLACES = [['find', '[data-scene=find]'], ['ask', '[data-scene=ask]'], ['share', '[data-scene=friends]'], ['offline', '[data-scene=offline]'], ['install', '.install']];

// Words. The files people and their agents read, as they are served.
const html = readFileSync(join(dist, 'index.html'), 'utf8');
const words = html.replace(/<(script|style)[\s\S]*?<\/\1>/g, ' ');
const text = { 'index.html': words, 'install.md': readFileSync(join(dist, 'install.md'), 'utf8'), 'llms.txt': readFileSync(join(dist, 'llms.txt'), 'utf8') };
const sources = readdirSync(join(root, 'src'), { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile() && !entry.parentPath.includes('stageshow') && /\.(tsx?|css)$/.test(entry.name))
  .map((entry) => readFileSync(join(entry.parentPath, entry.name), 'utf8'))
  .join('\n');
const extra = { CREDITS: readFileSync(join(root, 'CREDITS.md'), 'utf8'), README: readFileSync(join(root, 'README.md'), 'utf8'), manifest: readFileSync(join(root, 'demo-manifest.json'), 'utf8') };
// Spelled in two parts, so this list is not itself a mention.
const BRANDS = ['Clau|de', 'Anth|ropic', 'Cod|ex', 'Open|AI', 'Chat|GPT', 'Gem|ini', 'Copi|lot', 'Gr|ok', 'Anti|gravity', 'Cur|sor AI'].map((name) => name.replace('|', ''));
// A reader can connect an account of their own, and the page has to say whose. That one line may name them.
const CONNECT = 'Sign in with a Chat|GPT, Clau|de, or Google subscription you already pay for.'.replaceAll('|', '');
assert(words.includes(CONNECT), 'the page does not say whose account can be connected');
for (const [name, body] of Object.entries({ ...text, ...extra, sources })) {
  assert(!/[\u2013\u2014]/.test(body), `${name} has a long dash`);
  for (const brand of BRANDS) assert(!new RegExp(`\\b${brand}\\b`, 'i').test(body.replaceAll(CONNECT, '')), `${name} names ${brand}`);
  // Asking is a pencil in the margin. It is never sold as a machine, and nothing about it glitters.
  assert(!/\bA\.?I\b|artificial intelligence|sparkl|[\u2728\u2B50\u{1F31F}\u{1FA84}]/u.test(body), `${name} sells asking as a machine`);
}
for (const [name, body] of Object.entries(text)) {
  const plain = body.replace(/<[^>]*>/g, ' ');
  const checked = name === 'index.html'
    ? plain.replace('Your own API key or local model', '').replace('Use your own API key, or a model that runs on your computer.', '')
    : plain;
  for (const word of ['CFI', 'WebPub', 'API key', 'manifest', 'OPDS'])
    assert(!new RegExp(`\\b${word}\\b`, 'i').test(checked), `${name} says ${word}`);
}
for (const [name, body] of Object.entries(text)) assert(!body.includes('{{'), `${name} has an address that was not filled in`);

const REPO = 'https://github.com/timigod/readwan', IMAGE = 'ghcr.io/timigod/readwan';
for (const [name, body] of Object.entries(text)) {
  for (const [link] of body.matchAll(/https:\/\/github\.com\/[\w.-]+\/readwan/g)) assert.equal(link, REPO, name);
  assert(body.includes(REPO), `${name} does not link to the source code`);
}
for (const name of ['index.html', 'install.md']) {
  assert(text[name].includes(IMAGE), `${name} does not name the image`);
  assert(!/docker build -t readwan|build: \./.test(text[name]), `${name} still builds a local image`);
  // A password in a command stays in the shell's history, and an example one gets used as it is.
  assert(!/PASSWORD\s*=/.test(text[name]), `${name} puts a password in a command`);
  assert(text[name].includes('set-password'), `${name} does not say how to set a password`);
}

// What a shared link shows.
const tag = (name) => {
  const [, content] = html.match(new RegExp(`<meta (?:property|name)="${name}" content="([^"]+)"`)) ?? [];
  assert(content, `index.html has no ${name}`);
  return content;
};
for (const name of ['og:title', 'og:description', 'og:site_name', 'og:image:alt', 'twitter:title', 'twitter:description', 'twitter:image:alt']) tag(name);
assert.equal(tag('og:type'), 'website');
assert.equal(tag('og:url'), 'https://readwan.org/');
assert.equal(tag('twitter:card'), 'summary_large_image');
for (const name of ['og:image', 'twitter:image']) assert.equal(tag(name), 'https://readwan.org/og.png');
const shared = await sharp(join(dist, 'og.png')).metadata();
assert.deepEqual([shared.format, shared.width, shared.height], ['png', 1200, 630], 'og.png is not a 1200 x 630 PNG');
assert.deepEqual([tag('og:image:type'), tag('og:image:width'), tag('og:image:height')], ['image/png', '1200', '630']);
// Words on the left and books on the right: each half has something drawn in it.
for (const left of [100, 620]) {
  const { channels } = await sharp(await sharp(join(dist, 'og.png')).extract({ left, top: 60, width: 480, height: 510 }).toBuffer()).stats();
  assert(Math.max(...channels.map((channel) => channel.stdev)) > 20, `og.png is blank from ${left} px`);
}

const site = await serve(dist);
const PROMPT = 'Read https://readwan.org/install.md and set up Readwan for me. Ask whether I want solo local mode or Friends & Family mode with HTTPS and passkeys, then install it, point it at my books folder, and verify it opens cleanly.';

/** The lowest contrast between words and what is behind them. */
function contrast() {
  const canvas = Object.assign(document.createElement('canvas'), { width: 1, height: 1 }).getContext('2d', { willReadFrequently: true });
  const rgba = (color) => {
    canvas.clearRect(0, 0, 1, 1);
    canvas.fillStyle = color;
    canvas.fillRect(0, 0, 1, 1);
    const [r, g, b, a] = canvas.getImageData(0, 0, 1, 1).data;
    return [r, g, b, a / 255];
  };
  const light = ([r, g, b]) => [r, g, b].map((v) => (v /= 255) <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4).reduce((sum, v, i) => sum + v * [0.2126, 0.7152, 0.0722][i], 0);
  const low = [];
  let checked = 0, worst = 21;
  const walk = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  while (walk.nextNode()) {
    const element = walk.currentNode.parentElement;
    if (!walk.currentNode.data.trim() || element.closest('script, .sr') || !element.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
    const style = getComputedStyle(element);
    let behind;
    for (let node = element; node; node = node.parentElement) {
      const color = rgba(getComputedStyle(node).backgroundColor);
      if (color[3] > 0.99) { behind = color; break; }
    }
    const [a, b] = [light(rgba(style.color)), light(behind ?? [255, 255, 255])].sort((x, y) => y - x);
    const ratio = (a + 0.05) / (b + 0.05);
    checked++;
    worst = Math.min(worst, ratio);
    if (ratio < 7) low.push(`${walk.currentNode.data.trim().slice(0, 30)} ${ratio.toFixed(2)}`);
  }
  return { low, checked, worst };
}

async function withPage(browser, engine, view, still, check, theme = 'paper') {
  const [size, width, height] = view;
  const context = await browser.newContext({
    viewport: { width, height }, deviceScaleFactor: size === 'phone' ? 2 : 1, hasTouch: size === 'phone', reducedMotion: still ? 'reduce' : 'no-preference',
  });
  try {
    const page = await context.newPage();
    const problems = [];
    page.on('console', (message) => ['error', 'warning'].includes(message.type()) && problems.push(message.text()));
    page.on('pageerror', (error) => problems.push(error.message));
    page.on('response', (response) => response.status() >= 400 && problems.push(response.status() + ' ' + response.url()));
    await page.addInitScript((name) => localStorage.setItem('readwan-theme', name), theme);
    await page.goto(site.url, { waitUntil: 'load' });
    await page.locator('[data-scene=hero] .ss-stage').waitFor();
    await page.evaluate(() => document.fonts.ready);
    return await check({ page, problems, engine, view });
  } finally {
    await context.close();
  }
}
const fits = async (page, where) =>
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0, `${where} scrolls sideways`);
const scene = (page, name) => page.locator(`[data-scene=${name}]`);
const show = (page, name) => scene(page, name).evaluate((el) => el.scrollIntoView({ block: 'center', behavior: 'instant' }));
/** What a scene shows, as words, so two endings can be compared. */
const picture = (page, name) =>
  scene(page, name).locator('.ss-stage').evaluate((stage) => {
    const walk = document.createTreeWalker(stage, NodeFilter.SHOW_TEXT), seen = [];
    while (walk.nextNode()) if (walk.currentNode.parentElement.checkVisibility({ opacityProperty: true, visibilityProperty: true })) seen.push(walk.currentNode.data);
    return seen.join('').replace(/\s+/g, ' ');
  });

/** Reduced motion: finished pictures at once, every theme, and the install card. */
async function still({ page, problems, engine, view }) {
  const where = `${engine} ${view[0]}`;
  const ends = {};
  assert.equal(await page.locator('.r-view').count(), 1);
  assert.equal(await page.locator('[data-scene=offline] img').count(), 0);
  for (const name of SCENES) {
    await show(page, name);
    await scene(page,name).locator('.ss-stage').waitFor();
    assert(await scene(page, name).getAttribute('data-done'), `${where} ${name} is not finished under reduced motion`);
    assert.equal(await scene(page, name).locator('.again').count(), 0);
    ends[name] = await picture(page, name);
    assert.equal(await scene(page, name).locator('.ss-cursor').count(), 0, 'a still picture has no pointer');
  }
  assert.match(ends.hero, /Calculus Made Easy.*Page 22 of 292/);
  assert.equal(await page.locator('.d-spine > span').count(), 4);
  assert.match(ends.find, /Sherlock Holmes.*4 books/);
  await page.getByRole('group', { name: 'Open a kind of book' }).getByRole('button', { name: 'Book', exact: true }).click();
  // The footnote opens right under its number and stays inside the reader, whenever the fonts arrive.
  const placed = () => page.evaluate(() => {
    const [note, number, reader] = ['.r-note', '.r-fn', '.r-reader'].map((part) => document.querySelector(`[data-scene=hero] ${part}`).getBoundingClientRect());
    const under = note.top - number.bottom;
    return under > 0 && under < number.height * 1.5 && note.bottom <= reader.bottom ? '' : `the footnote is ${under.toFixed(0)} px under its number and ends ${(note.bottom - reader.bottom).toFixed(0)} px past the reader`;
  });
  for (let tries = 0; (await placed()) && tries < 20; tries++) await page.waitForTimeout(100);
  assert.equal(await placed(), '', where);
  assert.match(ends.ask, /Little Nemo.*Page 1.*No spoilers past page 1.*Allow spoilers.*What is happening here\?.*An Oomp, a messenger from Slumberland/, where);
  // The slip lies inside the reader, and the line that says where answers stop is one line.
  assert.equal(await page.evaluate(() => {
    const [slip, reader, cue] = ['.a-paper', '.a-reader', '.a-cue'].map((part) => document.querySelector(`[data-scene=ask] ${part}`));
    const [paper, room] = [slip, reader].map((part) => part.getBoundingClientRect());
    const inside = paper.left >= room.left - 0.5 && paper.right <= room.right + 0.5 && paper.top > room.top && paper.bottom <= room.bottom + 0.5;
    return (inside ? '' : 'the slip leaves the reader') + (cue.getClientRects().length === 1 && cue.scrollWidth <= cue.clientWidth ? '' : ' the spoiler line is broken');
  }), '', where);
  assert.deepEqual(await page.locator('.answers h3').allTextContents(), ['Your own subscription', 'Your own API key or local model', 'Friends, if you choose'], where);
  for (const answer of await page.locator('.answers li').all()) assert(await answer.isVisible(), where);
  assert.match(ends.friends, /Theo.*Device limit.*Revoke access/);
  assert.match(ends.offline, /Page 87 of 324.*Offline\. Open at the page you left\./);
  // The three other ways to read are words on the page, not part of the picture.
  assert.deepEqual(await page.locator('.ways h3').allTextContents(), ['Send to Kindle', 'Apple Books', 'KOReader'], where);
  for (const way of await page.locator('.ways li').all()) assert(await way.isVisible(), where);
  // The picture of each kind of book is there, and has loaded.
  assert.equal(await page.locator('.kinds img').count(), 5, where);
  assert(await page.locator('.kinds img').evaluateAll((images) => images.every((image) => image.complete && image.naturalWidth > 0)), `${where} is missing a cover`);
  let worst = 21;
  for (const panel of ['agent', 'self']) {
    await page.locator(`#tab-${panel}`).click();
    for (const theme of THEMES) {
      await page.locator(`.themes [data-theme=${theme}]`).click();
      await page.waitForFunction((name) => document.documentElement.dataset.theme === name, theme);
      await page.waitForTimeout(500); // colours ease over
      const result = await page.evaluate(contrast);
      assert(result.checked > 60, `${where} found only ${result.checked} pieces of text`);
      assert.deepEqual(result.low, [], `${where} ${theme} has text under 7:1`);
      worst = Math.min(worst, result.worst);
      await fits(page, `${where} ${theme} ${panel}`);
      if (engine === 'chromium' && (theme === 'paper' || theme === 'oled-dark')) {
        const light = theme === 'paper' ? 'light' : 'dark';
        await page.evaluate(() => Promise.all([...document.images].map((image) => image.decode().catch(() => {}))));
        if (panel === 'agent') await page.screenshot({ path: join(screens, `page-${view[0]}-${light}.png`), fullPage: true });
        else await page.locator('#install').screenshot({ path: join(screens, `install-self-${view[0]}-${light}.png`) });
        if (panel === 'agent') for (const name of SCENES) await scene(page, name).screenshot({ path: join(screens, `scene-${name}-${view[0]}-${light}.png`) });
      }
    }
  }
  assert.deepEqual(problems, [], where);
  return { ends, worst };
}

/** A link at the top goes to a section, and its picture starts on the first screen of it. The scenes also lead to the demo. */
async function places({ page, problems, engine, view }) {
  const where = `${engine} ${view[0]}`;
  for (const [id, picture] of PLACES) {
    const link = page.locator(`.bar nav a[href="#${id}"]`);
    assert(await link.isVisible(), `${where} has no link to ${id}`);
    assert((await link.boundingBox()).height >= 44, `${where} link to ${id} is too small to press`);
    await link.click();
    await page.waitForFunction((name) => location.hash === '#' + name, id);
    await page.waitForTimeout(100);
    const seen = await page.evaluate(([name, picture]) => ({
      words: document.querySelector(`#${name} h2`).getBoundingClientRect().top,
      picture: document.querySelector(`#${name} ${picture}`).getBoundingClientRect().top,
      high: innerHeight,
    }), [id, picture]);
    assert(seen.words >= 0 && seen.words < seen.high / 3, `${where}: the heading of ${id} is at ${seen.words.toFixed(0)} px`);
    assert(seen.picture < seen.high * 0.6, `${where}: the picture of ${id} starts at ${seen.picture.toFixed(0)} px of ${seen.high}`);
    await page.evaluate(() => scrollTo({ top: 0, behavior: 'instant' }));
  }
  for (const link of await page.locator('.quiet-try').all()) assert.equal(await link.getAttribute('href'), 'https://try.readwan.org', where);
  assert.equal(await page.locator('.quiet-try').count(), 3, where);
  // Numbers about the server stand with the steps to run one, and say when and how they were measured.
  assert.equal(await page.locator('#formats .numbers').count(), 0, where);
  assert.match(await page.locator('#install #measured').innerText(), /Measured on \w+ \d{1,2}, 20\d\d/, where);
  assert.deepEqual(problems, [], where);
}

/** Follow the same link a phone visitor uses, with a real mobile layout viewport. */
async function guide(browser, engine) {
  const page = await browser.newPage({
    viewport: { width: 393, height: 852 }, isMobile: true, hasTouch: true, reducedMotion: 'reduce',
  });
  try {
    await page.goto(site.url);
    const link = (name) => page.getByRole('link', { name, exact: true });
    for (const name of ['Installation steps', 'the same instructions'])
      assert.equal(await link(name).getAttribute('href'), '/install');
    await page.locator('#tab-self').tap();
    assert.equal(await link('Keep a backup').getAttribute('href'), '/install#back-up-and-restore');
    await link('Keep a backup').tap();
    await page.waitForURL(site.url + '/install#back-up-and-restore');
    await page.evaluate(() => document.fonts.ready);
    const heading = page.locator('h2#back-up-and-restore');
    assert.equal(await heading.textContent(), 'Back up and restore');
    await page.waitForFunction(() => scrollY > 0);
    const { y } = await heading.boundingBox();
    assert(y >= 0 && y < 100, `${engine}: backup heading starts at ${y}px`);
    assert.deepEqual(await page.evaluate(() => [document.documentElement.clientWidth, document.documentElement.scrollWidth]), [393, 393]);
    assert.equal(await link('Readwan').getAttribute('href'), '/');
    assert.equal(await link('Raw Markdown (/install.md)').getAttribute('href'), '/install.md');
    assert.deepEqual(await page.locator('main :is(h1, h2)').allTextContents(),
      [...text['install.md'].matchAll(/^#{1,2} (.+)$/gm)].map(([, title]) => title));
    assert(await page.evaluate(() => [...document.querySelectorAll('main a[href^="#"]')]
      .every((link) => document.getElementById(link.hash.slice(1)))));
    await page.screenshot({ path: join(screens, `install-backup-${engine}.png`) });
    console.log(`PASS ${engine} install 393x852: no overflow, backup heading at ${y}px, scroll ${await page.evaluate(() => scrollY)}px`);
  } finally {
    await page.close();
  }
}

/** The install card: opens on the agent's side, copies, and changes over. */
async function install({ page, problems, engine, view }) {
  const where = `${engine} ${view[0]}`;
  const agent = page.locator('#panel-agent'), self = page.locator('#panel-self');
  assert.equal(await page.locator('[role=tab][aria-selected=true]').textContent(), 'For an agent');
  assert(await agent.isVisible() && !(await self.isVisible()), where);
  assert.equal(await agent.locator('.prompt p').textContent(), PROMPT);
  await page.evaluate(() => {
    window.copied = [];
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (words) => void window.copied.push(words) } });
  });
  await agent.getByRole('button', { name: 'Copy prompt' }).click();
  await agent.getByRole('button', { name: 'Copied' }).waitFor();
  await agent.getByRole('button', { name: 'Copy prompt' }).waitFor();
  await page.locator('#tab-agent').press('ArrowRight');
  assert(await self.isVisible() && !(await agent.isVisible()), where);
  for (const button of await self.locator('.command button').all()) await button.click();
  const copied = await page.evaluate(() => window.copied);
  assert.equal(copied.length, 5);
  assert.equal(copied[0], PROMPT);
  assert.deepEqual(copied.slice(1), await self.locator('pre').allTextContents());
  await page.locator('#tab-agent').click();
  assert(await agent.isVisible(), where);
  assert.equal(await page.locator('.try').getAttribute('href'), 'https://try.readwan.org');
  assert.deepEqual(problems, [], where);
}

/** The five kinds of book above the reader are buttons. Each opens its own book and plays its part. */
const KINDS = [['Manga', /Give My Regards to Black Jack/], ['Comic', /Little Nemo.*Panel 3 of 13/], ['Webtoon', /The Potion of Flight/], ['Book', /Frankenstein.*Ancient Mariner/], ['PDF', /Calculus Made Easy/]];
async function formats(check) {
  for (const still of [true, false]) await check(async ({ page, problems, engine, view }) => {
    const where = `${engine} ${view[0]} ${still ? 'still' : 'moving'} formats`;
    const group = page.getByRole('group', { name: 'Open a kind of book' });
    assert.deepEqual(await group.getByRole('button').allTextContents(), KINDS.map(([name]) => name), where);
    // Any of them can be pressed at any time, in any order, while another is still playing.
    for (const [name, shows] of [KINDS[2], KINDS[0], KINDS[3], KINDS[4], KINDS[1]]) {
      const button = group.getByRole('button', { name, exact: true });
      const box = await button.boundingBox();
      assert(box.height >= 44, `${where}: ${name} is too small to press`);
      await button.click();
      assert.equal(await button.getAttribute('aria-pressed'), 'true', `${where}: ${name} is not marked`);
      assert.equal(await group.locator('[aria-pressed=true]').count(), 1, where);
      if (!still) {
        await page.waitForFunction(() => !document.querySelector('[data-scene=hero]').hasAttribute('data-done'));
        if (name === 'Webtoon') await page.waitForTimeout(1500); // pressed again part of the way through
        else await page.waitForFunction(() => document.querySelector('[data-scene=hero][data-done]'), null, { timeout: 60_000 });
      }
      await page.waitForTimeout(600);
      if (still || name !== 'Webtoon') assert.match(await picture(page, 'hero'), shows, `${where}: ${name} did not end on its own book`);
      await fits(page, where);
    }
    assert.deepEqual(problems, [], where);
  }, still);
}

/** One scene, at full speed: it waits to be seen, plays, rests on its finished picture, and plays again. */
async function play({ page, problems, engine, view }, name, end) {
  const where = `${engine} ${view[0]} ${name}`;
  const it = scene(page, name);
  if (name !== 'hero') {
    await page.waitForTimeout(600);
    assert.equal(await it.getAttribute('data-done'), null, `${where} did not wait to be seen`);
    if (await it.locator('.ss-stage').count()) assert.notEqual(await picture(page, name), end);
  }
  await show(page, name);
  const started = performance.now();
  const waiting = await picture(page, name);
  await page.waitForFunction((n) => document.querySelector(`[data-scene=${n}][data-done]`), name, { timeout: 90_000 });
  const seconds = (performance.now() - started) / 1000;
  assert.notEqual(waiting, end, `${where} had nothing to play`);
  // The last thing on it may still be fading, and slowly on a busy machine.
  for (let tries = 0; (await picture(page, name)) !== end && tries < 30; tries++) await page.waitForTimeout(100);
  await page.waitForTimeout(300);
  assert.equal(await picture(page, name), end, `${where} did not end on its finished picture`);
  if (engine === 'chromium') await it.screenshot({ path: join(screens, `played-${name}-${view[0]}.png`) });
  await it.getByRole('button', { name: 'Replay' }).click();
  await page.waitForFunction((n) => !document.querySelector(`[data-scene=${n}]`).hasAttribute('data-done'), name);
  assert.notEqual(await picture(page, name), end, `${where} did not start again`);
  await fits(page, where);
  assert.deepEqual(problems, [], where);
  return seconds;
}

const started = performance.now();
try {
  for (const [file, type] of [['/install.md', /^text\/markdown/], ['/llms.txt', /^text\/plain/], ['/licenses.txt', /^text\/plain/], ['/og.png', /^image\/png/]]) {
    const reply = await fetch(site.url + file);
    assert.equal(reply.status, 200, file);
    assert.match(reply.headers.get('content-type'), type);
    if (file === '/install.md') assert.equal(await reply.text(), text['install.md']);
  }
  const robots = await fetch(site.url + '/robots.txt');
  assert.equal(robots.status, 200);
  assert.match(robots.headers.get('content-type'), /^text\/plain/);
  assert.equal(await robots.text(), 'User-agent: *\nAllow: /\n');
  assert.match(text['install.md'], /^# Install Readwan\n/);
  assert(text['llms.txt'].includes('https://readwan.org/install.md'));
  const [only, size] = process.argv.slice(2); // `node scripts/verify.mjs webkit phone` runs one engine at one size
  const views = VIEWS.filter(([name]) => !size || name === size);
  assert(views.length, `No size is called ${size}`);
  await Promise.all(
    Object.entries({ chromium, webkit }).filter(([engine]) => !only || engine === only).map(async ([engine, type]) => {
      const guideBrowser = await type.launch();
      try {
        await guide(guideBrowser, engine);
      } finally {
        await guideBrowser.close();
      }
      for (const view of views) {
        const browser = await type.launch();
        try {
          const check = (test, still = true) => withPage(browser, engine, view, still, test);
          const [{ ends, worst }] = await Promise.all([check(still), check(install), formats(check), check(places)]);
          // Limit simultaneous animated pages in WebKit and keep timings in scene order.
          const limit = engine === 'webkit' ? 2 : SCENES.length;
          const playScene = (name) => check((opened) => play(opened, name, ends[name]), false);
          const times = [];
          for (let i = 0; i < SCENES.length; i += limit) {
            const batch = SCENES.slice(i, i + limit);
            times.push(...await Promise.all(batch.map(playScene)));
          }
          console.log(`PASS ${engine} ${view[0]}: lowest contrast ${worst.toFixed(2)}, ${SCENES.map((name, i) => `${name} ${times[i].toFixed(0)} s`).join(', ')}`);
        } finally {
          await browser.close();
        }
      }
    }),
  );
  console.log(`Page checks passed in ${((performance.now() - started) / 1000).toFixed(0)} s. Pictures in ${screens}`);
} finally {
  await site.close();
}
