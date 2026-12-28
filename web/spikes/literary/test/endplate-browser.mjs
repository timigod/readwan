// Exercise the optional shelf callbacks without needing a live acquisition account.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import { build, preview } from 'vite';

const app = resolve(import.meta.dirname, '../../../app');
const require = createRequire(resolve(app, 'package.json'));
const { chromium } = require('playwright');
process.chdir(app);
const bundle = await build({
  root: app,
  logLevel: 'silent',
  build: { write: false },
  plugins: [
    {
      name: 'reader-test-shelf',
      enforce: 'pre',
      transform(source, id) {
        if (id !== resolve(app, 'src/reader.ts')) return;
        const entry = 'export async function reader(';
        assert.ok(source.includes(entry));
        return source.replace(
          entry,
          `
        export function reader(...args) {
          args[8] = window.testShelf;
          return openReader(...args);
        }
        async function openReader(`,
        );
      },
    },
  ],
});
const files = new Map(bundle.output.map((item) => ['/' + item.fileName, item]));
const host = await preview({ root: app, configFile: false, preview: { host: '127.0.0.1', port: 0 } });
const origin = 'http://127.0.0.1:' + host.httpServer.address().port;
const browser = await chromium.launch();
try {
  const page = await browser.newPage({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
    serviceWorkers: 'block',
  });
  page.setDefaultTimeout(6000);
  await page.route('**/*', (route) => {
    const path = new URL(route.request().url()).pathname;
    const file = files.get(path === '/' ? '/index.html' : path);
    if (!file || !(path === '/' || path.endsWith('.js'))) return route.continue();
    return route.fulfill({
      body: file.code ?? file.source,
      contentType: path === '/' ? 'text/html' : 'application/javascript',
    });
  });
  await page.addInitScript(() => {
    window.completions = [];
    window.requests = 0;
    window.testShelf = {
      nextUnowned: { label: 'Episode 2' },
      onComplete: (id) => window.completions.push(id),
      onRequestNext: () => {
        window.requests++;
      },
    };
  });
  await page.goto(origin + '/?demo=1');
  await page.locator('.shelf strong').getByText('Moonlit Laundry').click();
  await page.locator('#stage[data-ready]').waitFor();
  await page.mouse.move(195, 430);
  await page.mouse.wheel(0, 6000);
  await page.getByRole('button', { name: 'Get Episode 2' }).waitFor();
  assert.equal(await page.getByRole('button', { name: 'Back to Library', exact: true }).isVisible(), true);
  assert.equal(await page.evaluate(() => window.requests), 0);
  await page.getByRole('button', { name: 'Get Episode 2' }).tap();
  await page.locator('#continue').waitFor({ state: 'detached' });
  await page.locator('.fin #library').waitFor();
  assert.deepEqual(await page.evaluate(() => [window.requests, window.completions]), [
    1,
    ['demo-moonlit-laundry'],
  ]);
  console.log('PASS one tap issues one next-episode request after one genuine completion');
} finally {
  await browser.close();
  await host.close();
}
