// Run after building web/app. Exercise the reader modules with a fresh JS realm on every restart.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';

const app = resolve(import.meta.dirname, '../../web/app');
const require = createRequire(resolve(app, 'package.json'));
const { build } = await import(require.resolve('vite'));
const { chromium, webkit } = require('playwright');
const manifest = require(resolve(app, 'dist/assets/dictionaries/en-wordnet-3.0.manifest.json'));
const bytes = readFileSync(resolve(app, 'dist/assets/dictionaries', manifest.file));
const [bundle] = await build({
  configFile: false,
  logLevel: 'error',
  build: {
    write: false,
    target: 'es2023',
    rollupOptions: { output: { codeSplitting: false } },
    lib: { entry: resolve(app, 'src/dictionary/index.ts'), formats: ['iife'], name: 'Dictionary' },
  },
});
const cases = [
  'still',
  'spleen',
  'languor',
  'circulation',
  'palpitated',
  'asylum',
  'octavo',
  'harpooneers',
  'running',
  'children',
  'better',
  'ephemeral',
  'ubiquitous',
  'Queequeg',
  'Ingolstadt',
];
for (const engine of [chromium, webkit]) {
  const browser = await engine.launch();
  try {
    const context = await browser.newContext({ serviceWorkers: 'block' });
    const page = await context.newPage();
    let downloads = 0;
    const origin = 'https://dictionary.test/';
    await page.route('**/*', async (route) => {
      const request = route.request();
      if (request.url() === origin)
        return route.fulfill({ contentType: 'text/html', body: '<title>Reading</title>' });
      assert.equal(request.url(), origin + 'assets/dictionaries/' + manifest.file);
      assert.equal(request.headers().referer, undefined);
      downloads++;
      // A corrupt download, the original file and a response decoded by the static host.
      const body = downloads === 1 ? bytes.subarray(1) : downloads === 2 ? bytes : gunzipSync(bytes);
      return route.fulfill({ body });
    });
    async function restart() {
      await context.setOffline(false);
      await page.goto(origin);
      await page.addScriptTag({ content: bundle.output[0].code });
    }
    await restart();
    assert.equal(
      await page.evaluate(() =>
        Dictionary.ensureEnglishPack('a').then(
          () => false,
          (err) => err.message.includes('did not download correctly'),
        ),
      ),
      true,
    );
    assert.equal(await page.evaluate(async () => !!(await Dictionary.loadPack('a', 'en'))), false);
    for (const account of ['a', 'b']) {
      await restart();
      const installed = await page.evaluate(async (account) => {
        if (account === 'b') navigator.storage.getDirectory = () => Promise.reject(Error());
        const start = performance.now();
        const [pack, same] = await Promise.all([
          Dictionary.ensureEnglishPack(account),
          Dictionary.ensureEnglishPack(account),
        ]);
        const install = performance.now() - start;
        const db = await new Promise((resolve) => {
          const req = indexedDB.open('readwan-words-' + account);
          req.onsuccess = () => resolve(req.result);
        });
        const record = await new Promise((resolve) => {
          const req = db.transaction('packs').objectStore('packs').get('en');
          req.onsuccess = () => resolve(req.result);
        });
        const firstPage = await new Promise((resolve) => {
          const req = db.transaction('packs').objectStore('packs').get(['en', 0]);
          req.onsuccess = () => resolve(req.result);
        });
        db.close();
        if (!record.file && !(firstPage instanceof ArrayBuffer)) throw Error('Page is not stored as bytes');
        return {
          install,
          same: pack === same,
          count: pack.size,
          storage: record.file ? 'opfs' : record.header instanceof ArrayBuffer ? 'idb' : 'other',
        };
      }, account);
      assert.equal(installed.same, true);
      assert.equal(installed.count, manifest.headwords);
      if (account === 'b') assert.equal(installed.storage, 'idb');
      else if (engine === chromium) assert.equal(installed.storage, 'opfs');
      assert(['idb', 'opfs'].includes(installed.storage));
      await restart();
      await context.setOffline(true);
      const report = await page.evaluate(
        async ({ account, cases }) => {
          const start = performance.now();
          const first = await Dictionary.ensureEnglishPack(account, 'spleen');
          if (!Dictionary.lookup('spleen', first).found) throw Error('Missing first word');
          const restored = performance.now() - start;
          const hits = [];
          for (const word of cases) {
            const pack = await Dictionary.ensureEnglishPack(account, word);
            hits.push(Dictionary.lookup(word, pack));
          }
          // Include the reader's synchronous check for missing pages in the warm timings.
          const card = document.createElement('div');
          card.id = 'pop';
          document.body.append(card);
          const pack = await Dictionary.loadPack(account, 'en');
          const averages = [];
          // Batches keep sub-millisecond measurements above the browser clock resolution.
          for (let i = 0; i < 200; i++) {
            const before = performance.now();
            for (let j = 0; j < 100; j++) Dictionary.lookup(cases[(i + j) % cases.length], pack);
            averages.push((performance.now() - before) / 100);
          }
          card.remove();
          averages.sort((a, b) => a - b);
          return { restored, p50: averages[99], p95: averages[189], hits };
        },
        { account, cases },
      );
      const { hits, ...timing } = report;
      for (const [i, hit] of hits.entries()) {
        if (i < cases.length - 2) assert(hit.found && hit.source === 'pack', cases[i]);
        else assert(!hit.found && hit.suggestedQuestion === 'Who is ' + cases[i] + '?');
      }
      console.log(engine.name(), JSON.stringify({ ...installed, ...timing }));
      assert(timing.p95 < 20);
    }
    assert.equal(downloads, 3);
    assert.deepEqual(
      await page.evaluate(async () => {
        const first = await Dictionary.ensureEnglishPack('a');
        const second = await Dictionary.ensureEnglishPack('b');
        await Dictionary.purgePacks('a');
        const gone = !first.size && !(await Dictionary.loadPack('a', 'en'));
        const kept = Dictionary.lookup('spleen', second).found;
        await Dictionary.purgePacks('b');
        return [gone, kept, second.size];
      }),
      [true, true, 0],
    );
    await restart();
    // Revocation can race both a dynamic import and the card's deferred first lookup.
    assert.deepEqual(
      await page.evaluate(async () => {
        const pending = Dictionary.ensureEnglishPack('a').then(
          () => false,
          (error) => error.name === 'AbortError',
        );
        await Dictionary.purgePacks('a');
        const cancelled = await pending;
        const card = document.createElement('div');
        card.id = 'pop';
        document.body.append(card);
        const reader = await Dictionary.loadPack('b', 'en');
        Dictionary.lookup('still', reader);
        await Dictionary.purgePacks('b');
        // Wait behind any queued installs, without opening another database.
        await navigator.locks.request('readwan-words-b', () => {});
        const names = (await indexedDB.databases()).map(({ name }) => name);
        return [cancelled, reader.size, names.filter((name) => name.startsWith('readwan-words-'))];
      }),
      [true, 0, []],
    );
    assert.equal(downloads, 3);
  } finally {
    await browser.close();
  }
}
