import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { ensureFixtures, serveFixture } from '../../../web/spikes/visual/server/fixtures.ts';

const APP = path.resolve(import.meta.dirname, '../../../web/spikes/visual');
const DIST = path.join(APP, 'dist');
const fromApp = createRequire(path.join(APP, 'package.json'));
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };

/** Builds the spike, draws any missing fixture pages and serves both. */
export async function startHost() {
  const { build } = await import(fromApp.resolve('vite'));
  const [made] = await Promise.all([
    ensureFixtures(),
    build({ root: APP, configFile: path.join(APP, 'vite.config.ts'), logLevel: 'warn' }),
  ]);
  const server = http.createServer((req, res) => {
    if (serveFixture(req, res)) return;
    const { pathname } = new URL(req.url, 'http://local');
    const file = path.join(DIST, pathname === '/' ? 'index.html' : path.normalize(pathname));
    if (!file.startsWith(DIST) || !fs.existsSync(file)) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { 'content-type': TYPES[path.extname(file)] ?? 'application/octet-stream' });
    fs.createReadStream(file).pipe(res);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}/`,
    fixturesMade: made,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

export const VIEWPORTS = {
  phone: { width: 390, height: 844, dpr: 3 },
  ipad: { width: 1024, height: 768, dpr: 2 },
  desktop: { width: 1440, height: 900, dpr: 1 },
};

export const BROWSERS = ['chromium', 'webkit'];

/**
 * `emulateGpu` runs WebGPU and WebGL in software, to check those code paths on machines without a GPU.
 * Never count a timing from a browser started that way: it measures the emulator.
 */
export async function launch(name, { emulateGpu = false } = {}) {
  // Browsers in the home folder. A machine without them uses Playwright's own default folder.
  const shared = path.join(os.homedir(), '.cache', 'ms-playwright');
  if (!process.env.PLAYWRIGHT_BROWSERS_PATH && fs.existsSync(shared)) process.env.PLAYWRIGHT_BROWSERS_PATH = shared;
  const playwright = fromApp('playwright-core');
  if (name === 'webkit') return playwright.webkit.launch();
  const args = [
    '--enable-unsafe-webgpu',
    '--enable-unsafe-swiftshader',
    '--enable-features=Vulkan',
    '--use-vulkan=swiftshader',
    '--use-angle=swiftshader',
    '--use-webgpu-adapter=swiftshader',
  ];
  // Chromium eases mouse-wheel steps, which hides the first frame of movement. Touch and trackpads are not eased.
  const timing = ['--disable-smooth-scrolling'];
  return playwright.chromium.launch({ channel: 'chromium', args: emulateGpu ? args : timing });
}

/** A fresh, empty app page. `dpr` defaults to the device's real pixel density. */
export async function openApp(browser, url, viewportName, { dpr, ...context } = {}) {
  const { width, height, dpr: realDpr } = VIEWPORTS[viewportName];
  const page = await (
    await browser.newContext({
      viewport: { width, height },
      deviceScaleFactor: dpr ?? realDpr,
      hasTouch: viewportName !== 'desktop',
      ...context,
    })
  ).newPage();
  const problems = [];
  page.on('pageerror', (e) => problems.push(String(e)));
  page.on('console', (m) => m.type() === 'error' && problems.push(m.text()));
  await page.addInitScript({ path: path.join(import.meta.dirname, 'in-page.js') });
  await page.goto(`${url}?idle`);
  await page.waitForFunction(() => window.__spike);
  return { page, problems };
}
