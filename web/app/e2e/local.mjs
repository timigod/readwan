// A plain static host with no Readwan endpoints and a completely fresh profile.
import { toLibrary } from './harness.mjs';
import { preview } from 'vite';
import { webkit, chromium } from 'playwright';
import { readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { unzipSync, zipSync, strToU8, strFromU8 } from 'fflate';
import assert from 'node:assert/strict';
const dir = mkdtempSync(join(tmpdir(), 'readwan-static-'));
const host = await preview({ preview: { host: '127.0.0.1', port: 0, open: false } });
const origin = 'http://127.0.0.1:' + host.httpServer.address().port;
function fixture(fixed) {
  const content = unzipSync(readFileSync('dist/assets/demo/moby-dick.epub'));
  const replace = (name, from, to) => (content[name] = strToU8(strFromU8(content[name]).replace(from, to)));
  if (fixed) {
    replace(
      'book.opf',
      '</metadata>',
      '<meta property="rendition:layout">pre-paginated</meta><meta property="rendition:viewport">width=640,height=880</meta></metadata>',
    );
    replace('chapter.xhtml', /<body>.*<\/body>/s, '<body><h1>First plate</h1></body>');
  } else {
    replace('book.opf', '<spine>', '<spine page-progression-direction="rtl">');
    replace('book.opf', '>en<', '>ja<');
    replace('chapter.xhtml', '</head>', '<style>html{writing-mode:vertical-rl}</style></head>');
    replace(
      'chapter.xhtml',
      /<body>.*<\/body>/s,
      '<body>' + '<p>吾輩は猫である。名前はまだ無い。</p>'.repeat(80) + '</body>',
    );
  }
  return {
    name: fixed ? 'Plates.epub' : 'Cat.epub',
    mimeType: 'application/epub+zip',
    buffer: Buffer.from(zipSync(content)),
  };
}
try {
  for (const browser of [chromium, webkit]) {
    const context = await browser.launchPersistentContext(join(dir, browser.name()), {
      viewport: { width: 390, height: 844 },
    });
    try {
      const p = context.pages()[0] ?? (await context.newPage());
      p.setDefaultTimeout(15000);
      const errors = [];
      p.on('pageerror', (e) => errors.push(e.message));
      p.on('console', (m) => {
        if (m.type() === 'error') errors.push(m.text());
      });
      p.on('request', (r) => {
        if (new URL(r.url()).pathname.startsWith('/api/')) errors.push('Unexpected server request');
      });
      await p.goto(origin + '/?demo=1');
      await toLibrary(p);
      assert.equal(await p.locator('.shelf li').count(), 5);
      const picker = p.locator('input[type=file]').first();
      assert((await picker.getAttribute('accept')).split(',').includes('.cbr'));
      await picker.setInputFiles({ name: 'Sample.CBR', mimeType: 'application/octet-stream', buffer: Buffer.from('test') });
      await p.locator('.notice').filter({ hasText: 'library folder on your server' }).waitFor();
      assert.equal(await p.locator('.shelf li').count(), 5);
      await p.evaluate(() => navigator.serviceWorker.ready.then(() => true));
      // These bundled pages have known panel boxes, independent of the server's detector.
      await p.locator('.shelf strong').getByText('Harbour Cat').click();
      await p.locator('#stage[data-ready]').waitFor();
      if (!(await p.locator('body.controls').count())) await p.mouse.click(195, 422);
      // There is one switch for it, in the bar under the page.
      const controls = async () => {
        if (!(await p.locator('body.controls').count())) await p.mouse.click(195, 422);
      };
      await p.getByLabel('Appearance', { exact: true }).click();
      assert.equal(await p.locator('.panel #guided').count(), 0);
      await p.locator('.panel header button').click();
      await controls();
      await p.locator('#guided').click();
      await p.locator('#stage[data-panel="0"]').waitFor();
      // The arrows still turn after a button in the bars was used.
      await p.keyboard.press('ArrowLeft');
      await p.locator('#stage[data-panel="1"][data-page="0"]').waitFor();
      await controls();
      await p.locator('#guided').click();
      await p.locator('#stage[data-guided=false]').waitFor();
      assert.match(await p.locator('.scrub-label span').first().textContent(), /^Page 1 of \d+/);
      await controls();
      await p.locator('.hud .title').click();
      await p.locator('.toc button').nth(1).click();
      await p.locator('#stage[data-page="1"]').waitFor();
      await p.locator('.chip', { hasText: 'Back to p. 1' }).click();
      await p.locator('#stage[data-page="0"]').waitFor();
      if (!(await p.locator('body.controls').count())) await p.mouse.click(195, 422);
      await p.locator('#back').click();
      await toLibrary(p);
      for (const fixed of [true, false]) {
        await p.goto(origin + '/?local=1');
        await p.locator('nav').getByText('Library', { exact: true }).click();
        await p.locator('input[type=file]').first().setInputFiles(fixture(fixed));
        await p.locator('#stage[data-ready]').waitFor();
        const ctrl = p.frames().find((f) => f.url() === 'about:srcdoc');
        const info = await ctrl.evaluate(async () => {
          const view = window.readwanRenderer.current.view;
          const doc = view.renderer
            .getContents()
            .map((c) => c.doc)
            .find((d) => d?.body.innerText.trim());
          if (view.isFixedLayout) {
            const { book, editionHash, highlights } = window.readwanRenderer.current;
            const { index, overlayer } = view.renderer.getContents().find(page => page.doc === doc);
            if (index !== 0 || !overlayer) throw Error('Missing overlayer on the first plate');
            const range = doc.createRange();
            range.selectNodeContents(doc.querySelector('h1').firstChild);
            const via = highlights.set({
              id: 'plate', color: 'yellow',
              anchor: {
                editionHash, spineHref: book.sections[index].id, cfiRange: view.getCFI(index, range),
                exactQuote: range.toString(), prefix: '', suffix: '', normalizedTextOffset: 0,
              },
            });
            const rect = overlayer.element.querySelector('rect')?.getBoundingClientRect();
            const frame = doc.defaultView.frameElement.getBoundingClientRect();
            if (via !== 'position' || !rect?.width || rect.left < frame.left || rect.right > frame.right)
              throw Error('Fixed-layout highlight did not cover the heading on its plate');
            highlights.delete('plate');
            if (overlayer.element.querySelector('rect')) throw Error('The highlight was not erased');
          }
          const initial = view.lastLocation?.cfi;
          const mode = doc.defaultView.getComputedStyle(doc.body).writingMode;
          const text = doc.body.innerText;
          await view.next();
          return { fixed: view.isFixedLayout, mode, text, turned: initial !== view.lastLocation?.cfi };
        });
        assert.equal(info.fixed, fixed);
        if (fixed) assert.match(info.text, /First plate/);
        else {
          assert.equal(info.mode, 'vertical-rl');
          assert.match(info.text, /猫/);
        }
        assert(info.turned);
      }
      assert.deepEqual(errors, []);
      console.log(
        browser.name(),
        'PASS static demo, guided panel turn, jump return, local picker, fixed-layout and vertical Japanese EPUB',
      );
    } finally {
      await context.close();
    }
  }
} finally {
  await host.close();
  rmSync(dir, { recursive: true, force: true });
}
