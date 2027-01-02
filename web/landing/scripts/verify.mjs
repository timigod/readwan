/**
 * Opens the built page in Chromium and WebKit, at a desk, a tablet and a phone, with the computer
 * set light and set dark, and checks what a visitor gets. Pictures go to $SCREENS, or
 * .try-pack/screens. Run `npm run verify` to build first.
 *
 * `node scripts/verify.mjs webkit phone` runs one engine at one size.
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
const SCHEMES = { light: 'paper', dark: 'oled-dark' };
const SCENES = ['hero', 'find', 'ask', 'offline', 'friends'];
const VIEWS = [['desktop', 1440, 900], ['tablet', 768, 1024], ['phone', 390, 844], ['small-phone', 320, 568], ['ipad-air', 820, 1180]];
/** The sections, in the order the page has them, and what each is called. */
const SECTIONS = [
  ['find', 'Find your next read.'],
  ['ask', 'Ask without spoilers.'],
  ['offline', 'Read without a connection.'],
  ['share', 'Share your library, not a password.'],
  ['more', 'Also in Readwan'],
  ['install', 'Install Readwan'],
];
/** The picture each scene rests on, as the words in it. A scene rests on the screen its section is about. */
const ENDS = {
  hero: /Give My Regards to Black Jack.*Page 12 of 58/,
  find: /hound of the bask.*The Hound of the Baskervilles.*In library.*Read.*Source: Open Library/,
  ask: /Little Nemo.*Page 1.*No spoilers past page 1.*Allow spoilers.*What is happening here\?.*An Oomp, a messenger from Slumberland/,
  offline: /Page 87 of 324.*Offline\. Open at the page you left\./,
  friends: /Theo.*Device limit.*Revoke access/,
};

// Words. The files people and their agents read, as they are served.
const html = readFileSync(join(dist, 'index.html'), 'utf8');
const words = html.replace(/<(script|style)[\s\S]*?<\/\1>/g, ' ');
const text = { 'index.html': words, 'install.md': readFileSync(join(dist, 'install.md'), 'utf8'), 'llms.txt': readFileSync(join(dist, 'llms.txt'), 'utf8') };
const sources = [
  ...readdirSync(join(root, 'src'), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && !entry.parentPath.includes('stageshow') && /\.(tsx?|css)$/.test(entry.name))
    .map((entry) => join(entry.parentPath, entry.name)),
  ...['index.html', 'install.html', 'public/theme.js', 'scripts/og.mjs'].map((name) => join(root, name)),
].map((file) => readFileSync(file, 'utf8')).join('\n');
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
// Words only the people who built it use.
for (const [name, body] of Object.entries(text)) {
  const plain = body.replace(/<[^>]*>/g, ' ');
  for (const word of ['CFI', 'WebPub', 'manifest']) assert(!new RegExp(`\\b${word}\\b`, 'i').test(plain), `${name} says ${word}`);
}
for (const [name, body] of Object.entries(text)) assert(!body.includes('{{'), `${name} has an address that was not filled in`);
// What the page is for, in the words it opens with, and the real names of what Find searches.
const said = words.replace(/<[^>]*>/g, '').replace(/\s+/g, ' ');
assert(said.includes('Read your library anywhere.'), 'the page has lost its headline');
for (const catalogue of ['Open Library', 'Apple Books', 'AniList', 'MangaUpdates', 'MangaDex', 'Grand Comics Database'])
  assert(said.includes(catalogue), `the page does not name ${catalogue}`);
for (const kind of ['books', 'PDFs', 'comics', 'manga', 'webtoons']) assert(said.includes(kind), `the page does not say it reads ${kind}`);

const REPO = 'https://github.com/timigod/readwan', IMAGE = 'ghcr.io/timigod/readwan', TRY = 'https://try.readwan.org';
for (const [name, body] of Object.entries(text)) {
  for (const [link] of body.matchAll(/https:\/\/github\.com\/[\w.-]+\/readwan/g)) assert.equal(link, REPO, name);
  assert(body.includes(REPO), `${name} does not link to the source code`);
}
for (const name of ['index.html', 'llms.txt']) assert(text[name].includes(TRY), `${name} does not link to the live demo`);
for (const name of ['index.html', 'install.md']) {
  assert(text[name].includes(IMAGE), `${name} does not name the image`);
  assert(!/docker build -t readwan|build: \./.test(text[name]), `${name} still builds a local image`);
  // A password in a command stays in the shell's history, and an example one gets used as it is.
  assert(!/PASSWORD\s*=/.test(text[name]), `${name} puts a password in a command`);
  assert(text[name].includes('set-password'), `${name} does not say how to set a password`);
}
// The theme is chosen before anything is painted: the script is in the head, and nothing puts it off.
for (const name of ['index.html', 'install.html'])
  assert.match(readFileSync(join(dist, name), 'utf8').split('</head>')[0], /<script src="\/theme\.js"><\/script>/, `${name} chooses its theme too late`);
// The mark is the app's own, and it is drawn, not a photograph of a drawing.
const mark = readFileSync(join(dist, 'icon.svg'), 'utf8');
assert.equal(mark, readFileSync(join(root, '../app/public/assets/icon.svg'), 'utf8'), 'the mark is not the app\'s own');
assert(!/<image|data:image|base64/.test(mark), 'the mark has a picture inside it');

// What a shared link shows.
const tag = (name) => {
  const [, content] = html.match(new RegExp(`<meta (?:property|name)="${name}" content="([^"]+)"`)) ?? [];
  assert(content, `index.html has no ${name}`);
  return content;
};
for (const name of ['description', 'og:title', 'og:description', 'og:site_name', 'og:image:alt', 'twitter:title', 'twitter:description', 'twitter:image:alt']) tag(name);
assert.equal(tag('og:type'), 'website');
assert.equal(tag('og:url'), 'https://readwan.org/');
assert.equal(tag('twitter:card'), 'summary_large_image');
for (const name of ['og:image', 'twitter:image']) assert.equal(tag(name), 'https://readwan.org/og.png');
const shared = await sharp(join(dist, 'og.png')).metadata();
assert.deepEqual([shared.format, shared.width, shared.height], ['png', 1200, 630], 'og.png is not a 1200 x 630 PNG');
assert.deepEqual([tag('og:image:type'), tag('og:image:width'), tag('og:image:height')], ['image/png', '1200', '630']);
// Words on the left and books on the right: each half has something drawn in it.
for (const left of [60, 600]) {
  const { channels } = await sharp(await sharp(join(dist, 'og.png')).extract({ left, top: 60, width: 520, height: 510 }).toBuffer()).stats();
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

/** One visitor: an engine, a size, and how their computer is set. */
async function withPage(browser, engine, view, { scheme = 'light', still = true, script = true, path = '' }, check) {
  const [size, width, height] = view;
  const context = await browser.newContext({
    viewport: { width, height }, deviceScaleFactor: width < 700 ? 2 : 1, hasTouch: width < 700, colorScheme: scheme,
    reducedMotion: still ? 'reduce' : 'no-preference', javaScriptEnabled: script,
  });
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(60_000);
    const problems = [];
    page.on('console', (message) => ['error', 'warning'].includes(message.type()) && problems.push(message.text()));
    page.on('pageerror', (error) => problems.push(error.message));
    page.on('response', (response) => response.status() >= 400 && problems.push(response.status() + ' ' + response.url()));
    await page.goto(site.url + path, { waitUntil: 'load' });
    if (script) {
      if (!path) await page.locator('[data-scene=hero][data-live] .ss-stage').waitFor();
      await page.evaluate(() => document.fonts.ready);
    }
    return await check({ page, problems, engine, view, scheme, where: `${engine} ${size} ${scheme}` });
  } finally {
    await context.close();
  }
}
const fits = async (page, where) =>
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), 0, `${where} scrolls sideways`);
const scene = (page, name) => page.locator(`[data-scene=${name}]`);
const show = (page, name) => scene(page, name).evaluate((el) => el.scrollIntoView({ block: 'center', behavior: 'instant' }));
/** What a scene shows, as words, so two pictures can be compared. */
const picture = (page, name) =>
  scene(page, name).locator('.ss-stage').evaluate((stage) => {
    const walk = document.createTreeWalker(stage, NodeFilter.SHOW_TEXT), seen = [];
    while (walk.nextNode()) if (walk.currentNode.parentElement.checkVisibility({ opacityProperty: true, visibilityProperty: true })) seen.push(walk.currentNode.data);
    return seen.join('').replace(/\s+/g, ' ');
  });
const loaded = (page) => page.evaluate(() => Promise.all([...document.images].map((image) => image.decode().catch(() => {}))));

/**
 * The page as its HTML alone draws it, before any script: no scene is an empty plate. Each has its
 * opening picture, as wide as its room, with its words and pictures in it.
 */
async function first({ page, where }) {
  await page.waitForTimeout(300);
  const plates = await page.evaluate(() => [...document.querySelectorAll('.scene')].map((scene) => {
    const stills = [...scene.querySelectorAll('.scene-still')].filter((still) => getComputedStyle(still).display !== 'none');
    const room = scene.querySelector('.scene-fit').getBoundingClientRect();
    const drawn = stills[0]?.getBoundingClientRect();
    return {
      name: scene.dataset.scene,
      stills: stills.length,
      room: [room.width, room.height].map(Math.round),
      drawn: drawn ? [drawn.width, drawn.height].map(Math.round) : null,
      words: stills[0]?.innerText.trim().length ?? 0,
      pictures: [...(stills[0]?.querySelectorAll('img') ?? [])].every((image) => image.complete && image.naturalWidth > 0),
    };
  }));
  assert.deepEqual(plates.map(({ name }) => name), SCENES, where);
  for (const plate of plates) {
    const at = `${where} without scripts, ${plate.name}`;
    assert.equal(plate.stills, 1, `${at}: ${plate.stills} opening pictures are showing`);
    assert(plate.room[0] > 200 && plate.room[1] > 200, `${at}: its room is ${plate.room}`);
    for (const side of [0, 1]) assert(Math.abs(plate.drawn[side] - plate.room[side]) <= 2, `${at}: drawn ${plate.drawn} in a room of ${plate.room}`);
    assert(plate.words > 20, `${at}: it has no words in it`);
    assert(plate.pictures, `${at}: a picture in it did not load`);
  }
  assert.deepEqual(await page.locator('main h2').allTextContents(), SECTIONS.map(([, title]) => title), where);
  await fits(page, `${where} without scripts`);
  await page.screenshot({ path: join(screens, `first-paint-${where.replaceAll(' ', '-')}.png`), fullPage: true });
}

/** Reduced motion: every scene is its finished picture at once. Also the theme, the words, the contrast and the width. */
async function still({ page, problems, engine, view, scheme, where }) {
  assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), SCHEMES[scheme], `${where} is not in the computer's own mode`);
  const [bright] = await page.evaluate(() => getComputedStyle(document.body).backgroundColor.match(/\d+/g).map(Number));
  assert(scheme === 'dark' ? bright < 40 : bright > 215, `${where}: the page is painted ${bright}`);
  assert.deepEqual(await page.locator('main h2').allTextContents(), SECTIONS.map(([, title]) => title), where);
  assert.equal(await page.locator('h1').innerText(), 'Read your library anywhere.', where);
  const ends = {};
  for (const name of SCENES) {
    await show(page, name);
    await scene(page, name).locator('.ss-stage').waitFor();
    assert.equal(await scene(page, name).locator('.scene-still').count(), 0, `${where} ${name} still has its opening picture`);
    assert(await scene(page, name).getAttribute('data-done'), `${where} ${name} is not finished under reduced motion`);
    assert.equal(await scene(page, name).locator('.again').count(), 0);
    assert.equal(await scene(page, name).locator('.ss-cursor').count(), 0, 'a still picture has no pointer');
    ends[name] = await picture(page, name);
    assert.match(ends[name], ENDS[name], `${where}: ${name} rests on the wrong picture`);
    const box = await scene(page, name).locator('.ss-stage').boundingBox();
    assert(box.width > 200 && box.height > 200, `${where} ${name} is drawn ${box.width} by ${box.height}`);
  }
  // Find rests on Find: the place marked at its foot is Find, with what was found open.
  assert.equal(await page.locator('[data-scene=find] .d-nav [data-on]').innerText(), 'Find', where);
  // The slip lies inside the reader, and the line that says where answers stop is one line.
  assert.equal(await page.evaluate(() => {
    const [slip, reader, cue] = ['.a-paper', '.a-reader', '.a-cue'].map((part) => document.querySelector(`[data-scene=ask] ${part}`));
    const [paper, room] = [slip, reader].map((part) => part.getBoundingClientRect());
    const inside = paper.left >= room.left - 0.5 && paper.right <= room.right + 0.5 && paper.top > room.top && paper.bottom <= room.bottom + 0.5;
    return (inside ? '' : 'the slip leaves the reader') + (cue.getClientRects().length === 1 && cue.scrollWidth <= cue.clientWidth ? '' : ' the spoiler line is broken');
  }), '', where);
  // Words beside a picture are level with it. Words over a picture are in the middle above it.
  if (view[1] >= 700) {
    const placed = await page.evaluate(() => [...document.querySelectorAll('main > section.split, main > section.wide')].map((section) => {
      const words = section.querySelector('.words').getBoundingClientRect();
      const room = section.querySelector('.scene-room').getBoundingClientRect();
      const middle = (box) => [box.left + box.width / 2, box.top + box.height / 2];
      return section.classList.contains('split')
        ? { id: section.id, off: Math.abs(middle(words)[1] - 23 - middle(room)[1]), beside: words.right <= room.left || room.right <= words.left }
        : { id: section.id, off: Math.abs(middle(words)[0] - middle(room)[0]), beside: false, above: words.bottom <= room.top };
    }));
    for (const { id, off, beside, above } of placed) {
      assert(off <= 2, `${where}: the words of ${id} are ${off.toFixed(0)} px off the middle of its picture`);
      assert(beside || above, `${where}: the words of ${id} are not clear of its picture`);
    }
  }
  assert.deepEqual(await page.locator('.more dt').allTextContents(), ['Your files', 'KOReader and OPDS', 'A page of downloads', 'Private', 'Free and open source', 'Read-only if you want'], where);
  assert.match(await page.locator('#install #measured').innerText(), /Measured on \w+ \d{1,2}, 20\d\d/, where);
  let worst = 21;
  for (const panel of ['agent', 'self']) {
    await page.locator(`#tab-${panel}`).click();
    const result = await page.evaluate(contrast);
    assert(result.checked > 60, `${where} found only ${result.checked} pieces of text`);
    assert.deepEqual(result.low, [], `${where} has text under 7:1`);
    worst = Math.min(worst, result.worst);
    await fits(page, `${where} ${panel}`);
    await loaded(page);
    if (panel === 'self') await page.locator('#install').screenshot({ path: join(screens, `install-self-${view[0]}-${scheme}-${engine}.png`) });
  }
  await page.locator('#tab-agent').click();
  await page.evaluate(() => scrollTo({ top: 0, behavior: 'instant' }));
  await page.screenshot({ path: join(screens, `page-${view[0]}-${scheme}-${engine}.png`), fullPage: true });
  await page.screenshot({ path: join(screens, `top-${view[0]}-${scheme}-${engine}.png`) });
  let n = 0;
  for (const section of await page.locator('main > section, footer').all()) {
    const id = (await section.getAttribute('id')) ?? (n ? 'footer' : 'opening');
    await section.screenshot({ path: join(screens, `section-${n++}-${id}-${view[0]}-${scheme}-${engine}.png`) });
  }
  assert.deepEqual(problems, [], where);
  return { ends, worst };
}

/** The ways off the page, and the links at its top. */
async function places({ page, problems, where }) {
  for (const link of await page.locator('a.try').all()) assert.equal(await link.getAttribute('href'), TRY, where);
  assert.equal(await page.locator('a.try').count(), 2, where);
  for (const name of ['GitHub', 'Try it live']) {
    const link = page.locator('.bar nav').getByRole('link', { name, exact: true });
    assert(await link.isVisible(), `${where} has no ${name} at the top`);
    assert((await link.evaluate((el) => Math.max(el.getBoundingClientRect().height, parseFloat(getComputedStyle(el, '::after').height) || 0))) >= 44, `${where}: ${name} is too small to press`);
  }
  assert.equal(await page.locator('.bar nav').getByRole('link', { name: 'GitHub' }).getAttribute('href'), REPO, where);
  await page.locator('.actions').getByRole('link', { name: 'Install', exact: true }).click();
  await page.waitForFunction(() => location.hash === '#install');
  await page.waitForTimeout(150);
  const top = await page.locator('#install h2').evaluate((el) => el.getBoundingClientRect().top);
  assert(top >= 0 && top < 300, `${where}: Install arrives with its heading at ${top.toFixed(0)} px`);
  assert.deepEqual(problems, [], where);
}

/** Follow the same link a phone visitor uses, with a real mobile layout viewport. */
async function guide(browser, engine) {
  for (const scheme of ['light', 'dark']) {
    const page = await browser.newPage({
      viewport: { width: 393, height: 852 }, isMobile: engine === 'chromium', hasTouch: true, reducedMotion: 'reduce', colorScheme: scheme,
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
      assert.equal(await page.evaluate(() => document.documentElement.dataset.theme), SCHEMES[scheme], `${engine}: the guide is not in the computer's own mode`);
      const heading = page.locator('h2#back-up-and-restore');
      assert.equal(await heading.textContent(), 'Back up and restore');
      await page.waitForFunction(() => scrollY > 0);
      const { y } = await heading.boundingBox();
      assert(y >= 0 && y < 100, `${engine}: backup heading starts at ${y}px`);
      assert.deepEqual(await page.evaluate(() => [document.documentElement.clientWidth, document.documentElement.scrollWidth]), [393, 393]);
      assert.equal(await link('Readwan').getAttribute('href'), '/');
      const steps = 'rustup target add wasm32-unknown-unknown\nnpm ci --prefix web/app && npm run build --prefix web/app';
      assert(text['install.md'].includes(steps));
      assert((await page.locator('main').textContent()).includes(steps));
      assert.equal(await link('Raw Markdown (/install.md)').getAttribute('href'), '/install.md');
      assert.deepEqual(await page.locator('main :is(h1, h2)').allTextContents(),
        [...text['install.md'].matchAll(/^#{1,2} (.+)$/gm)].map(([, title]) => title));
      assert(await page.evaluate(() => [...document.querySelectorAll('main a[href^="#"]')]
        .every((link) => document.getElementById(link.hash.slice(1)))));
      const result = await page.evaluate(contrast);
      assert.deepEqual(result.low, [], `${engine} ${scheme}: the guide has text under 7:1`);
      await page.screenshot({ path: join(screens, `guide-backup-phone-${scheme}-${engine}.png`) });
      console.log(`PASS ${engine} install 393x852 ${scheme}: no overflow, backup heading at ${y}px, lowest contrast ${result.worst.toFixed(2)}`);
    } finally {
      await page.close();
    }
  }
}
/** The guide from its top, at a desk and on a phone, light and dark. */
async function guideTop({ page, problems, engine, view, scheme, where }) {
  assert.equal(await page.locator('h1').innerText(), 'Install Readwan', where);
  await fits(page, `${where} guide`);
  await page.screenshot({ path: join(screens, `guide-${view[0]}-${scheme}-${engine}.png`) });
  assert.deepEqual(problems, [], where);
}

/** The install card: opens on the agent's side, copies, and changes over. */
async function install({ page, problems, where }) {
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
  assert.deepEqual(problems, [], where);
}

/** The five kinds of book above the reader are buttons. Each opens its own book, plays its part, and says what it does. */
const KINDS = [
  ['Manga', /Give My Regards to Black Jack/, /right to left/],
  ['Comic', /Little Nemo.*Panel 3 of 13/, /Guided View/],
  ['Webtoon', /The Potion of Flight/, /continuous strip/],
  ['Book', /Frankenstein.*Ancient Mariner/, /footnotes/],
  ['PDF', /Calculus Made Easy/, /Stays sharp/],
];
async function formats({ page, problems, where }, moving) {
  const group = page.getByRole('group', { name: 'Open a kind of book' });
  assert.deepEqual(await group.getByRole('button').allTextContents(), KINDS.map(([name]) => name), where);
  // Any of them can be pressed at any time, in any order, while another is still playing.
  for (const [name, shows, says] of [KINDS[2], KINDS[0], KINDS[3], KINDS[4], KINDS[1]]) {
    const button = group.getByRole('button', { name, exact: true });
    const box = await button.boundingBox();
    assert(box.height >= 44, `${where}: ${name} is too small to press`);
    assert(await button.evaluate(el => el.scrollWidth <= el.clientWidth &&
      el.getBoundingClientRect().right <= innerWidth && el.getBoundingClientRect().left >= 0),
      `${where}: ${name} does not fit`);
    await button.click();
    assert.equal(await button.getAttribute('aria-pressed'), 'true', `${where}: ${name} is not marked`);
    assert.equal(await group.locator('[aria-pressed=true]').count(), 1, where);
    assert.match(await page.locator('.kind-says').innerText(), says, `${where}: ${name} does not say what it does`);
    if (moving) {
      // On a short phone the buttons are visible before the scene can play.
      await page.locator('[data-scene=hero]').evaluate(el => el.scrollIntoView({ block: 'center', behavior: 'instant' }));
      await page.waitForFunction(() => !document.querySelector('[data-scene=hero]').hasAttribute('data-done'));
      if (name === 'Webtoon') await page.waitForTimeout(1500); // pressed again part of the way through
      else await page.waitForFunction(() => document.querySelector('[data-scene=hero][data-done]'), null, { timeout: 90_000 });
    }
    await page.waitForTimeout(600);
    if (!moving || name !== 'Webtoon') assert.match(await picture(page, 'hero'), shows, `${where}: ${name} did not end on its own book`);
    await fits(page, where);
  }
  if (!moving) {
    // The footnote opens right under its number and stays inside the reader, whenever the fonts arrive.
    await group.getByRole('button', { name: 'Book', exact: true }).click();
    const placed = () => page.evaluate(() => {
      const [note, number, reader] = ['.r-note', '.r-fn', '.r-reader'].map((part) => document.querySelector(`[data-scene=hero] ${part}`).getBoundingClientRect());
      const under = note.top - number.bottom;
      return under > 0 && under < number.height * 1.5 && note.bottom <= reader.bottom ? '' : `the footnote is ${under.toFixed(0)} px under its number and ends ${(note.bottom - reader.bottom).toFixed(0)} px past the reader`;
    });
    for (let tries = 0; (await placed()) && tries < 20; tries++) await page.waitForTimeout(100);
    assert.equal(await placed(), '', where);
  }
  assert.deepEqual(problems, [], where);
}

/** One scene, at full speed: it waits to be seen, plays, rests on its finished picture, and plays again. */
async function play({ page, problems, engine, view, where }, name, end) {
  const it = scene(page, name);
  await page.waitForTimeout(600);
  assert.equal(await it.getAttribute('data-done'), null, `${where} ${name} did not wait to be seen`);
  const opening = await picture(page, name);
  assert.notEqual(opening, end, `${where} ${name} had nothing to play`);
  assert(opening.length > 20, `${where} ${name} opens on an empty picture`);
  await show(page, name);
  const started = performance.now();
  await page.waitForFunction((n) => document.querySelector(`[data-scene=${n}][data-done]`), name, { timeout: 120_000 });
  const seconds = (performance.now() - started) / 1000;
  // The last thing on it may still be fading, and slowly on a busy machine.
  for (let tries = 0; (await picture(page, name)) !== end && tries < 30; tries++) await page.waitForTimeout(100);
  await page.waitForTimeout(300);
  assert.equal(await picture(page, name), end, `${where} ${name} did not end on its finished picture`);
  await it.screenshot({ path: join(screens, `played-${name}-${view[0]}-${engine}.png`) });
  await it.getByRole('button', { name: 'Replay' }).click();
  await page.waitForFunction((n) => !document.querySelector(`[data-scene=${n}]`).hasAttribute('data-done'), name);
  assert.notEqual(await picture(page, name), end, `${where} ${name} did not start again`);
  await fits(page, `${where} ${name}`);
  assert.deepEqual(problems, [], `${where} ${name}`);
  return seconds;
}

async function withBrowser(type, check) {
  for (let attempt = 0; ; attempt++) {
    const browser = await type.launch();
    try {
      return await check(browser);
    } catch (error) {
      if (type !== webkit || attempt !== 0 || error.name !== 'Error' ||
          !/Target page, context or browser has been closed/i.test(error.message)) throw error;
      console.warn('WebKit closed during a check. Repeating this phase once in a fresh browser.', error.message);
    } finally {
      await browser.close();
    }
  }
}

const started = performance.now();
try {
  for (const [file, type] of [['/install.md', /^text\/markdown/], ['/llms.txt', /^text\/plain/], ['/licenses.txt', /^text\/plain/], ['/og.png', /^image\/png/], ['/icon.svg', /^image\/svg/]]) {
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
  const [only, size] = process.argv.slice(2);
  const views = VIEWS.filter(([name]) => !size || name === size);
  assert(views.length, `No size is called ${size}`);
  await Promise.all(
    Object.entries({ chromium, webkit }).filter(([engine]) => !only || engine === only).map(async ([engine, type]) => {
      await withBrowser(type, (browser) => guide(browser, engine));
      for (const view of views) {
        // Release WebKit's graphics memory between the stills, the animated hero and each scene.
        const together = engine !== 'webkit';
        const shared = together ? await type.launch() : null;
        const phase = (check) => shared ? check(shared) : withBrowser(type, check);
        const stills = {};
        try {
          await phase(async (browser) => {
            const open = (options, test) => withPage(browser, engine, view, options, test);
            // The same page four ways: each mode, read still. One page at a time, so a slow machine keeps up.
            for (const scheme of ['light', 'dark']) {
              await open({ scheme, script: false }, first);
              stills[scheme] = await open({ scheme }, still);
              if (view[0] !== 'tablet') await open({ scheme, path: '/install' }, guideTop);
            }
            assert.deepEqual(stills.dark.ends, stills.light.ends, `${engine} ${view[0]}: the two modes rest on different pictures`);
            const three = [() => open({}, install), () => open({}, places), () => open({}, (opened) => formats(opened, false))];
            if (together) await Promise.all(three.map((run) => run()));
            else for (const run of three) await run();
          });
          const animated = (test) => phase((browser) => withPage(browser, engine, view, { still: false }, test));
          await animated((opened) => formats(opened, true));
          // The other four, played.
          const others = SCENES.slice(1), limit = together ? others.length : 1, times = [];
          for (let i = 0; i < others.length; i += limit)
            times.push(...await Promise.all(others.slice(i, i + limit).map((name) => animated((opened) => play(opened, name, stills.light.ends[name])))));
          console.log(`PASS ${engine} ${view[0]}: light and dark, lowest contrast ${Math.min(stills.light.worst, stills.dark.worst).toFixed(2)}, ${others.map((name, i) => `${name} ${times[i].toFixed(0)} s`).join(', ')}`);
        } finally {
          await shared?.close();
        }
      }
    }),
  );
  console.log(`Page checks passed in ${((performance.now() - started) / 1000).toFixed(0)} s. Pictures in ${screens}`);
} finally {
  await site.close();
}
