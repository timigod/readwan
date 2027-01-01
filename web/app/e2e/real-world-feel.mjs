// Permanent real-world brownfield feel gates: retail multi-chapter EPUB front-matter, real touch
// swipes without JS backdoors, live search-as-you-type with cover art, live download progress and
// post-arrival cover survival, server deletion/edit lifecycle, series stacking, and mobile density.
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { zipSync } from 'fflate';
import { chromium, webkit } from 'playwright';
import { bin, build, fill, serve, stop } from './harness.mjs';
import { catalogue, pictures } from './catalogue.mjs';
import { check } from './check.mjs';
import { newcomer, secure } from './people.mjs';

const PHONE = { viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true };
const TABLET = { viewport: { width: 768, height: 1024 }, hasTouch: true };
const DESKTOP = { viewport: { width: 1280, height: 820 } };

async function jpg(w, h, r, g, b) {
  return sharp({ create: { width: w, height: h, channels: 3, background: { r, g, b } } })
    .jpeg({ quality: 85 })
    .toBuffer();
}

/** Realistic 12-chapter retail EPUB: linear="no" cover, full-bleed titleplate img, no bodymatter. */
async function retailNovelEpub(title = 'Starlight Crossing', author = 'Orson Vance') {
  const enc = (s) => new TextEncoder().encode(s);
  const coverImg = await jpg(400, 600, 34, 52, 74);
  const titleImg = await jpg(400, 600, 240, 236, 228);
  const figImg = await jpg(240, 160, 120, 96, 72);
  const para = (n, ch) =>
    `<p>Chapter ${ch}, paragraph ${n}. In the quiet orbit above the pale harbour, the watchkeepers measured every turning tide and kept their charts folded beside the brass lamp while the long winter dusk settled across the outer islands.</p>`;
  const chapters = Array.from({ length: 12 }, (_, idx) => {
    const ch = idx + 1;
    const body = Array.from({ length: 18 }, (_, p) => para(p + 1, ch)).join('');
    const fig =
      ch === 1 ? '<p><img src="images/map.jpg" alt="Harbour chart" width="240" height="160"/></p>' : '';
    return [
      `OEBPS/ch${String(ch).padStart(2, '0')}.xhtml`,
      enc(
        `<?xml version="1.0" encoding="utf-8"?><html xmlns="http://www.w3.org/1999/xhtml"><head><title>Chapter ${ch}</title></head><body><h1>Chapter ${ch}</h1>${body}${fig}</body></html>`,
      ),
    ];
  });
  const spineItems = [
    '<itemref idref="cov" linear="no"/>',
    '<itemref idref="tp" linear="yes"/>',
    '<itemref idref="copy" linear="yes"/>',
    '<itemref idref="ded" linear="yes"/>',
    ...Array.from({ length: 12 }, (_, idx) => `<itemref idref="c${idx + 1}" linear="yes"/>`),
  ].join('');
  const manifestItems = [
    '<item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>',
    '<item id="cov" href="cover.xhtml" media-type="application/xhtml+xml"/>',
    '<item id="tp" href="titlepage.xhtml" media-type="application/xhtml+xml"/>',
    '<item id="copy" href="copyright.xhtml" media-type="application/xhtml+xml"/>',
    '<item id="ded" href="dedication.xhtml" media-type="application/xhtml+xml"/>',
    // Retail ISBN-named cover asset with no "cover" substring in href or id.
    '<item id="p9780812509250" href="images/9780812509250.jpg" media-type="image/jpeg"/>',
    '<item id="tpimg" href="images/titleplate.jpg" media-type="image/jpeg"/>',
    '<item id="mapimg" href="images/map.jpg" media-type="image/jpeg"/>',
    ...Array.from(
      { length: 12 },
      (_, idx) =>
        `<item id="c${idx + 1}" href="ch${String(idx + 1).padStart(2, '0')}.xhtml" media-type="application/xhtml+xml"/>`,
    ),
  ].join('');
  const navPoints = Array.from(
    { length: 12 },
    (_, idx) =>
      `<navPoint id="np${idx + 1}" playOrder="${idx + 1}"><navLabel><text>Chapter ${idx + 1}</text></navLabel><content src="ch${String(idx + 1).padStart(2, '0')}.xhtml"/></navPoint>`,
  ).join('');
  const files = {
    mimetype: [enc('application/epub+zip'), { level: 0 }],
    'META-INF/container.xml': enc(
      '<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
    ),
    'OEBPS/content.opf': enc(
      `<?xml version="1.0" encoding="utf-8"?><package xmlns="http://www.idpf.org/2007/opf" version="2.0" unique-identifier="uid"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="uid">urn:uuid:retail-novel-fixture</dc:identifier><dc:title>${title}</dc:title><dc:creator>${author}</dc:creator><dc:language>en</dc:language></metadata><manifest>${manifestItems}</manifest><spine toc="ncx">${spineItems}</spine><guide><reference type="cover" title="Cover" href="cover.xhtml"/></guide></package>`,
    ),
    'OEBPS/toc.ncx': enc(
      `<?xml version="1.0" encoding="utf-8"?><ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1"><head><meta name="dtb:uid" content="urn:uuid:retail-novel-fixture"/></head><docTitle><text>${title}</text></docTitle><navMap>${navPoints}</navMap></ncx>`,
    ),
    'OEBPS/cover.xhtml': enc(
      '<?xml version="1.0" encoding="utf-8"?><html xmlns="http://www.w3.org/1999/xhtml"><head><title>Cover</title></head><body><svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 600"><image xmlns:xlink="http://www.w3.org/1999/xlink" width="400" height="600" xlink:href="images/9780812509250.jpg"/></svg></body></html>',
    ),
    'OEBPS/titlepage.xhtml': enc(
      '<?xml version="1.0" encoding="utf-8"?><html xmlns="http://www.w3.org/1999/xhtml"><head><title>Title Page</title></head><body><p><img src="images/titleplate.jpg" alt="Title" style="width:100%;height:100%"/></p></body></html>',
    ),
    'OEBPS/copyright.xhtml': enc(
      '<?xml version="1.0" encoding="utf-8"?><html xmlns="http://www.w3.org/1999/xhtml"><head><title>Copyright</title></head><body><p>Copyright 2026.</p></body></html>',
    ),
    'OEBPS/dedication.xhtml': enc(
      '<?xml version="1.0" encoding="utf-8"?><html xmlns="http://www.w3.org/1999/xhtml"><head><title>Dedication</title></head><body><p>For readers everywhere.</p></body></html>',
    ),
    'OEBPS/images/9780812509250.jpg': coverImg,
    'OEBPS/images/titleplate.jpg': titleImg,
    'OEBPS/images/map.jpg': figImg,
    ...Object.fromEntries(chapters),
  };
  return Buffer.from(zipSync(files));
}

async function touchDrag(ctrl, x1, x2, y = 420) {
  await ctrl.evaluate(
    async ({ x1, x2, y }) => {
      const [{ doc }] = window.readwanRenderer.current.view.renderer.getContents();
      const frame = doc.defaultView.frameElement.getBoundingClientRect();
      const target = doc.body;
      const mk = (x) => ({
        identifier: 1,
        target,
        clientX: x - frame.left,
        clientY: y - frame.top,
        pageX: x - frame.left,
        pageY: y - frame.top,
        // Simulate sandboxed browsers that mask screen coordinates to 0.
        screenX: 0,
        screenY: 0,
      });
      const fire = (type, touches, changed) => {
        const ev = new doc.defaultView.Event(type, { bubbles: true, cancelable: true });
        Object.defineProperties(ev, {
          touches: { value: touches },
          targetTouches: { value: touches },
          changedTouches: { value: changed },
        });
        target.dispatchEvent(ev);
      };
      const start = mk(x1);
      fire('touchstart', [start], [start]);
      const steps = 8;
      for (let i = 1; i <= steps; i++) {
        const cur = mk(x1 + ((x2 - x1) * i) / steps);
        fire('touchmove', [cur], [cur]);
        await new Promise((r) => setTimeout(r, 12));
      }
      const end = mk(x2);
      fire('touchend', [], [end]);
    },
    { x1, x2, y },
  );
}

async function runBrowser(browser) {
  const name = browser.name();
  const root = mkdtempSync(join(tmpdir(), `readwan-feel-${name}-`));
  const library = join(root, 'library');
  const data = join(root, 'data');
  mkdirSync(library, { recursive: true });
  mkdirSync(data, { recursive: true });
  await fill(library, data);
  writeFileSync(join(library, 'Books', 'Starlight Crossing.epub'), await retailNovelEpub());
  execFileSync(bin, ['import', library, '--library-dir', library, '--data-dir', data], { stdio: 'inherit' });

  const world = await catalogue(root);
  const front = await secure(root);
  const mode = ['--data-dir', data, '--mode', 'friends', '--public-url', front.origin];
  const link = execFileSync(bin, ['owner-link', ...mode], { encoding: 'utf8' }).trim();
  const { child, url } = await serve([
    '--bind',
    '127.0.0.1:0',
    '--library-dir',
    library,
    ...mode,
    '--acquire-enabled',
    '--acquire-config',
    world.settings,
  ]);
  front.upstream = url;
  const authBrowser = await chromium.launch({ args: ['--ignore-certificate-errors'] });
  const authPage = await newcomer(authBrowser, link, 'Owner');
  const cookies = await authPage.context().cookies();
  await authBrowser.close();
  const running = await browser.launch(name === 'chromium' ? { args: ['--ignore-certificate-errors'] } : {});
  const shots = process.env.READWAN_SHOTS_DIR;
  let holdSearch, holdFetch;
  try {
    const owner = await running.newContext({ ...PHONE, ignoreHTTPSErrors: true });
    await owner.addCookies(cookies);
    await pictures(owner);
    const p = await owner.newPage();
    p.setDefaultTimeout(24000);
    await p.goto(front.origin);
    await p.locator('.shelf, .hero').first().waitFor();
    console.log(name, 'gate 7a reading');

    // Gate 7a: Phone density budget on Reading and Library.
    await check(p);
    const heroH = await p.locator('.hero').boundingBox();
    assert(heroH && heroH.height <= 185, `${name}: hero height ${heroH?.height} exceeds 185px`);
    if (shots) {
      mkdirSync(shots, { recursive: true });
      await p.screenshot({ path: join(shots, `${name}-phone-paper-reading.png`) });
      await p.evaluate(() => (document.documentElement.dataset.theme = 'oled-dark'));
      await p.screenshot({ path: join(shots, `${name}-phone-dark-reading.png`) });
      await p.evaluate(() => (document.documentElement.dataset.theme = 'paper'));
    }

    await p.locator('nav').getByText('Library', { exact: true }).click();
    await p.locator('#shelf .shelf li').first().waitFor();
    await check(p);
    const firstCard = await p.locator('#shelf .shelf li').first().boundingBox();
    assert(firstCard && firstCard.y <= 280, `${name}: Library chrome ${firstCard?.y}px exceeds 280px`);
    // Gate 1a: Retail ISBN-named cover image survives import cleanly.
    const novelCard = p.locator('#shelf li').filter({ hasText: 'Starlight Crossing' });
    await novelCard.locator('img').waitFor();
    const novelCoverOk = await novelCard
      .locator('img')
      .evaluate((img) => img.complete && img.naturalWidth > 16);
    assert(novelCoverOk, `${name}: Starlight Crossing ISBN-named cover failed to load on shelf`);
    if (shots) {
      await p.screenshot({ path: join(shots, `${name}-phone-paper-library.png`) });
      await p.evaluate(() => (document.documentElement.dataset.theme = 'oled-dark'));
      await p.screenshot({ path: join(shots, `${name}-phone-dark-library.png`) });
      await p.evaluate(() => (document.documentElement.dataset.theme = 'paper'));
    }

    // Gate 1b & Gate 2: Open retail multi-chapter EPUB, verify prose first-open, real touch swipe, gutter, back.
    await novelCard.locator('a[data-book]').click();
    await p.locator('#stage[data-ready]').waitFor();
    // Brand-new open shows < Library and honest total pages (never bare 0% or p. 1 without total).
    await p.locator('#back').getByText('Library').waitFor();
    const labelText = await p.locator('.scrub-label').innerText();
    assert(/Page \d+ of \d+/.test(labelText), `${name}: expected honest Page X of Y, got "${labelText}"`);
    const totalMatch = labelText.match(/of (\d+)/);
    assert(Number(totalMatch?.[1] ?? 0) >= 15, `${name}: expected >=15 total pages, got ${labelText}`);

    const ctrl = p.frames().find((f) => f.url() === 'about:srcdoc');
    assert(ctrl, `${name}: missing epub srcdoc controller`);
    const startText = await ctrl.evaluate(
      () => window.readwanRenderer.current.view.renderer.getContents()[0].doc.body.innerText,
    );
    assert(
      startText.includes('Chapter 1'),
      `${name}: expected first-open directly on Chapter 1 prose, got: ${startText.slice(0, 100)}`,
    );

    // Real horizontal touch swipe forward (with screenX=0 masked!) advances page without JS .next().
    const beforeFrac = Number(await p.locator('#stage').getAttribute('data-fraction'));
    await touchDrag(ctrl, 310, 120);
    await p.waitForFunction(
      (prev) => Number(document.querySelector('#stage')?.dataset.fraction) > prev,
      beforeFrac,
      { timeout: 5000 },
    );
    const afterSwipe = Number(await p.locator('#stage').getAttribute('data-fraction'));
    assert(
      afterSwipe > beforeFrac,
      `${name}: touch swipe failed to advance (${beforeFrac} -> ${afterSwipe})`,
    );

    // Left-edge 20px iOS gutter drag must NOT turn the page.
    await touchDrag(ctrl, 10, 190);
    await p.waitForTimeout(300);
    assert.equal(
      Number(await p.locator('#stage').getAttribute('data-fraction')),
      afterSwipe,
      `${name}: 10px edge gutter triggered page turn`,
    );

    // Tap center to reveal HUD in 1 tap, tap < Library to return cleanly.
    if (!(await p.locator('body.controls').count())) await p.touchscreen.tap(195, 422);
    await p.locator('body.controls #back').waitFor();
    await p.locator('#back').tap();
    await p.locator('#shelf').waitFor();

    // Gate 3: Live search-as-you-type with zero Search button and zero per-card "From ..." links.
    await p.locator('nav').getByText('Find', { exact: true }).click();
    assert.equal(
      await p.locator('.finder button.button').count(),
      0,
      `${name}: bulky Search button still present`,
    );
    const searchRes = p.waitForResponse((r) => r.url().includes('/api/discover?'));
    await p.locator('.finder input').pressSequentially('Middlemarch');
    await searchRes;
    await p.locator('#found[aria-busy=false] li').first().waitFor();
    assert.equal(
      await p.locator('#found li .credits').count(),
      0,
      `${name}: per-card From credits link present`,
    );
    const findFirst = await p.locator('#found li').first().boundingBox();
    assert(findFirst && findFirst.y <= 280, `${name}: Discover chrome ${findFirst?.y}px exceeds 280px`);
    await check(p);
    if (shots) {
      await p.screenshot({ path: join(shots, `${name}-phone-paper-discover.png`) });
      await p.evaluate(() => (document.documentElement.dataset.theme = 'oled-dark'));
      await p.screenshot({ path: join(shots, `${name}-phone-dark-discover.png`) });
      await p.evaluate(() => (document.documentElement.dataset.theme = 'paper'));
    }

    // Gate 4: Live download progress on Library + Reading + cover survival on arrival.
    console.log(name, 'gate 4 live progress');
    world.copies.set('Middlemarch', [1]);
    holdSearch = world.hold('search');
    holdFetch = world.hold('fetch');
    await p.locator('#found li').filter({ hasText: 'Middlemarch' }).locator('h3 button').click();
    const sheet = p.locator('dialog.work');
    await sheet.waitFor();
    await sheet.getByRole('button', { name: 'Add to library' }).click();
    await sheet.getByText('On the way').waitFor();
    await p.keyboard.press('Escape');
    await p.locator('nav').getByText('Library', { exact: true }).click();
    await p.locator('#shelf strong').getByText('Middlemarch').waitFor();
    await p.locator('nav .badge').waitFor();
    holdSearch();
    holdSearch = undefined;
    holdFetch();
    holdFetch = undefined;
    await p.locator('.notice').getByRole('button', { name: 'Read' }).waitFor({ timeout: 15000 });
    const midCard = p.locator('#shelf li').filter({ hasText: 'Middlemarch' });
    await midCard.locator('img:not(.was)').waitFor();
    assert(
      await midCard.locator('img:not(.was)').evaluate((img) => img.complete && img.naturalWidth > 16),
      `${name}: Middlemarch lost its cover after arrival`,
    );

    // Gate 5: Owner Manage sheet -> Delete from library.
    console.log(name, 'gate 5 server delete');
    await midCard.locator('button.manage').click();
    const manageSheet = p.locator('dialog').last();
    await manageSheet.waitFor();
    await manageSheet.getByRole('button', { name: /Delete from library/ }).click();
    const confirm = p.locator('dialog').last();
    const delReply = p.waitForResponse(
      (r) => r.url().includes('/api/owner/editions/') && r.request().method() === 'DELETE',
    );
    await confirm.getByRole('button', { name: /Delete from library/ }).click();
    assert.equal((await delReply).status(), 200);
    await p.waitForFunction(() => !document.querySelector('#shelf')?.textContent?.includes('Middlemarch'));

    // Optional iPad & Desktop visual captures on the real merged app.
    if (shots && name === 'chromium') {
      console.log(name, 'capturing ipad & desktop');
      // A picture is named after the theme that is on the screen, and after nothing else.
      const inEach = async (label, screen) => {
        for (const [theme, short] of [
          ['paper', 'paper'],
          ['oled-dark', 'dark'],
        ]) {
          await p.evaluate((theme) => (document.documentElement.dataset.theme = theme), theme);
          await check(p);
          assert.equal(await p.evaluate(() => document.documentElement.dataset.theme), theme);
          await p.screenshot({ path: join(shots, `${name}-${label}-${short}-${screen}.png`) });
        }
      };
      for (const [label, spec] of [
        ['ipad', TABLET],
        ['desktop', DESKTOP],
      ]) {
        await p.setViewportSize(spec.viewport);
        await p.locator('nav').getByText('Library', { exact: true }).click();
        await p.locator('#shelf').waitFor();
        await inEach(label, 'library');
        await p.locator('nav').getByText('Find', { exact: true }).click();
        await p.locator('.finder input').fill('Middlemarch');
        await p.locator('#found[aria-busy=false] li').first().waitFor();
        await inEach(label, 'discover');
      }
    }
    console.log(`PASS real-world-feel ${name}`);
  } catch (err) {
    console.error(`FAIL real-world-feel ${name}:`, err);
    throw err;
  } finally {
    holdSearch?.();
    holdFetch?.();
    await running.close();
    front.close();
    await stop(child);
    await world.close();
    rmSync(root, { recursive: true, force: true });
  }
}

build();
const only = process.argv[2];
for (const browser of [chromium, webkit].filter((b) => !only || b.name() === only)) {
  await runBrowser(browser);
}
