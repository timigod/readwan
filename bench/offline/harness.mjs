// Shared by every suite: servers, browsers and page access.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import playwright from 'playwright';
import { startServers } from '../../web/spikes/literary/server.mjs';

export const BROWSERS = ['chromium', 'webkit'];

/**
 * A real on-disk profile: WebKit has no OPFS in a private one.
 * Callers close it with `close()`, which also deletes the profile.
 */
export async function openBrowser(name, options = {}, root = os.tmpdir()) {
  const profile = fs.mkdtempSync(path.join(root, `readwan-${name}-`));
  const context = await playwright[name].launchPersistentContext(profile, {
    viewport: { width: 390, height: 844 },
    ...options,
  });
  return {
    name,
    context,
    async close() {
      await context.close();
      fs.rmSync(profile, { recursive: true, force: true });
    },
  };
}

/** Opens the app and waits until its library and both renderers are ready. */
export async function openApp(browser, servers) {
  const page = await browser.context.newPage();
  const problems = [];
  page.on('pageerror', (error) => problems.push(`pageerror: ${error.name}: ${error.message}`));
  await page.goto(servers.appOrigin);
  await page.locator('body[data-ready=true]').waitFor({ state: 'attached', timeout: 15_000 });
  return Object.assign(page, { problems });
}

/** Goes through the visible buttons, like a reader would. */
export async function downloadBook(page, editionId) {
  const button = page.locator(`button[data-edition="${editionId}"]`);
  await button.click();
  await button.getByText(/Start reading|%/).waitFor({ timeout: 30_000 });
}

export async function openBook(page, editionId) {
  await page.locator(`button[data-edition="${editionId}"]`).click();
  await page.waitForFunction(() => globalThis.readwan.lastResumeMs !== null, undefined, { timeout: 20_000 });
}

export const rendererFrame = (page, kind) => page.frames().find((f) => f.url().endsWith(`/${kind}.html`));

export { startServers };

export const percentile = (values, p) => {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * p) - 1)];
};
