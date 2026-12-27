import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

const fromApp = createRequire(new URL('../../web/app/package.json', import.meta.url));
const { build } = await import(fromApp.resolve('vite'));
const { chromium, webkit } = fromApp('playwright');
export const cases = JSON.parse(readFileSync(new URL('cases.json', import.meta.url)));
let bundle;
export async function replay(engine, checks = true) {
  bundle ??= await build({
    configFile: false,
    logLevel: 'error',
    build: {
      write: false,
      target: 'es2022',
      minify: false,
      lib: { entry: resolve(import.meta.dirname, 'replay.mjs'), formats: ['iife'], name: 'Replay' },
    },
  });
  const browser = await { chromium, webkit }[engine].launch();
  try {
    const context = await browser.newContext({ serviceWorkers: 'block' });
    const page = await context.newPage();
    const external = [];
    await page.route('**/*', async (route) => {
      if (route.request().url() === 'https://readwan.test/')
        return route.fulfill({
          contentType: 'text/html',
          body: '<!doctype html><title>Offline reading</title>',
        });
      external.push(route.request().url());
      await route.abort();
    });
    await page.goto('https://readwan.test/');
    await page.addScriptTag({ content: bundle[0].output[0].code });
    await context.setOffline(true);
    const report = await page.evaluate(({ cases, checks }) => window.Replay.run(cases, checks), {
      cases,
      checks,
    });
    if (external.length) throw Error('Unexpected network activity.');
    return report;
  } finally {
    await browser.close();
  }
}
