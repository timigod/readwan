// The offline promises with a real server, real tabs and a real browser going away.
import { createHash } from 'node:crypto';
import { Checks } from './check.mjs';
import { downloadBook, openApp, openBook, openBrowser, rendererFrame, startServers } from './harness.mjs';

const listFiles = (page) => page.evaluate(async () => {
  const files = [];
  const walk = async (directory, path) => {
    for await (const [name, handle] of directory.entries()) {
      if (handle.kind === 'directory') await walk(handle, `${path}/${name}`);
      else {
        const bytes = await (await handle.getFile()).arrayBuffer();
        const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
        files.push({ path: `${path}/${name}`, sha256: [...digest].map((b) => b.toString(16).padStart(2, '0')).join('') });
      }
    }
  };
  await walk(await navigator.storage.getDirectory(), '');
  return files.sort((a, b) => a.path.localeCompare(b.path));
});

const snapshot = (page) => page.evaluate(() => globalThis.readwan.store.snapshot());

/** Two tabs, one library, the same book at the same moment. */
async function twoTabs(checks, { browser, servers, library }) {
  const [first, second] = [await openApp(browser, servers), await openApp(browser, servers)];
  const { record } = library.find((item) => item.record.editionId === 'mixed');
  const get = (page) => page.evaluate((publication) => globalThis.readwan.download(publication), record);
  checks.equal('both tabs finish the same download', await Promise.all([get(first), get(second)]), [{ ok: true }, { ok: true }]);
  const files = await listFiles(first);
  checks.equal('exactly one verified file is left', files, [{ path: `/accounts/reader-one/objects/${record.sha256}`, sha256: record.sha256 }]);

  // both tabs change things; the other one sees it
  await downloadBook(first, 'notes');
  await openBook(first, 'notes');
  await first.waitForFunction(async () => (await globalThis.readwan.store.getProgress('notes')) !== null);
  await second.evaluate(() => globalThis.readwan.showLibrary());
  checks.expect('the other tab has the place too', await second.evaluate(async () => (await globalThis.readwan.store.getProgress('notes')) !== null), 'no progress');
}

/** A tab closed halfway through a download, then a normal start. */
async function interrupted(checks, { browser, servers, library }) {
  const { record } = library.find((item) => item.record.editionId === 'mixed');
  const page = await openApp(browser, servers);
  let halfway;
  const isHalfway = new Promise((resolve) => (halfway = resolve));
  // half the file arrives, then the connection stalls
  servers.stall({ sha256: record.sha256, onHalf: halfway });
  page.evaluate((publication) => void globalThis.readwan.download(publication), record);
  await isHalfway;
  await page.waitForTimeout(300);
  const during = await listFiles(page).catch(() => null);
  await page.close();
  servers.stall(null);

  const next = await openApp(browser, servers);
  checks.expect('there was something half-written', during === null || during.some(({ path }) => path.includes('/partial/')), JSON.stringify(during));
  checks.equal('nothing is listed as downloaded', await next.evaluate(() => globalThis.readwan.store.listPublications()), []);
  // starting removes leftovers, unless the closed tab's lock had not gone yet
  await next.evaluate(() => new Promise((resolve) => setTimeout(resolve, 300)));
  await next.reload();
  await next.locator('body[data-ready=true]').waitFor({ state: 'attached' });
  checks.equal('the half-written file is gone', await listFiles(next), []);
  checks.equal('downloading again works', await next.evaluate((publication) => globalThis.readwan.download(publication), record), { ok: true });

  // wrong bytes from the server never become a book
  const { record: other } = library.find((item) => item.record.editionId === 'notes');
  const reply = await next.evaluate((publication) => globalThis.readwan.download(publication), { ...other, sha256: other.sha256.replace(/^./, (c) => (c === '0' ? '1' : '0')) });
  checks.equal('a file that does not match is refused', reply.ok, false);
  checks.equal('and leaves nothing behind', (await listFiles(next)).length, 1);
}

/** The browser's own limit, not a simulated one. Only Chromium can lower it. */
async function quota(checks, { browser, servers, library, name }) {
  if (name !== 'chromium') return;
  const page = await openApp(browser, servers);
  await downloadBook(page, 'notes');
  const before = await listFiles(page);
  const cdp = await browser.context.newCDPSession(page);
  const { usage } = await page.evaluate(() => navigator.storage.estimate());
  await cdp.send('Storage.overrideQuotaForOrigin', { origin: servers.appOrigin, quotaSize: Math.ceil(usage) + 200_000 });
  const { record } = library.find((item) => item.record.editionId === 'mixed');
  const reply = await page.evaluate((publication) => globalThis.readwan.download(publication), record);
  checks.equal('a book that does not fit is refused', reply.ok, false);
  checks.expect('in words a reader understands', /space/i.test(reply.reason ?? ''), JSON.stringify(reply));
  checks.equal('and leaves nothing behind', await listFiles(page), before);
  await openBook(page, 'notes');
  checks.expect('the books already here still open', true);
  await page.evaluate(() => globalThis.readwan.closeBook());
  await cdp.send('Storage.overrideQuotaForOrigin', { origin: servers.appOrigin });
  checks.equal('with room again it downloads', await page.evaluate((publication) => globalThis.readwan.download(publication), record), { ok: true });
}

/** Read and mark offline, come back online, lose the device, get everything back. */
async function restore(checks, { browser, servers, library, name }) {
  const page = await openApp(browser, servers);
  const renderer = rendererFrame(page, 'epub');
  await downloadBook(page, 'notes');
  // the server goes away; Playwright's own offline switch also breaks blob: reads in WebKit
  servers.setReachable(false);
  await openBook(page, 'notes');
  await renderer.evaluate(() => globalThis.readwanRenderer.current.view.goTo(2));
  await renderer.evaluate(() => {
    const { doc } = globalThis.readwanRenderer.current.view.renderer.getContents()[0];
    doc.getSelection().selectAllChildren(doc.querySelector('p'));
  });
  await page.waitForFunction(() => globalThis.readwan.selection !== null);
  await page.evaluate(() => globalThis.readwan.addHighlight(globalThis.readwan.selection));
  await page.evaluate(() => globalThis.readwan.closeBook());
  const made = await snapshot(page);
  checks.equal('the highlight was saved offline', Object.keys(made).filter((key) => key.startsWith('annotation:')).length, 1);
  checks.expect('and is waiting to be sent', (await page.evaluate(() => globalThis.readwan.store.pendingMutations())).length > 0, 'nothing pending');

  // signing out now would lose them, so it is refused
  await page.locator('#sign-out').click();
  await page.getByText('not saved to your library yet').waitFor({ timeout: 45_000 });
  checks.equal('signing out offline keeps unsent changes', await snapshot(page), made);

  servers.setReachable(true);
  await page.evaluate(() => globalThis.readwan.sync());
  checks.equal('nothing is left to send', await page.evaluate(() => globalThis.readwan.store.pendingMutations()), []);
  await browser.close();

  // a new device: an empty profile, the same account
  const device = await openBrowser(name);
  try {
    const fresh = await openApp(device, servers);
    checks.equal('a new device gets the same place and highlight', await snapshot(fresh), made);
    await downloadBook(fresh, 'notes');
    checks.equal('and the same bytes', (await listFiles(fresh)).map((f) => f.sha256), [library.find((i) => i.record.editionId === 'notes').record.sha256]);
    await openBook(fresh, 'notes');
    checks.equal('and opens at the same chapter', await rendererFrame(fresh, 'epub').evaluate(() => globalThis.readwanRenderer.current.view.renderer.getContents()[0].index), 2);
    await fresh.evaluate(() => globalThis.readwan.closeBook());

    // sign out for real, then someone else signs in on the same browser
    await Promise.all([fresh.waitForEvent('load'), fresh.locator('#sign-out').click()]);
    await fresh.locator('body[data-ready=true]').waitFor({ state: 'attached' });
    const left = await fresh.evaluate(async () => ({ databases: (await indexedDB.databases()).map(({ name }) => name) }));
    checks.equal('signing out removes every file', await listFiles(fresh), []);
    await fresh.goto(`${servers.appOrigin}/api/sign-out`).catch(() => {});
    await device.context.clearCookies();
    await fresh.goto(`${servers.appOrigin}/api/session?as=reader-two`);
    const other = await openApp(device, servers);
    checks.equal('another account starts empty', [
      await other.evaluate(() => globalThis.readwan.store.account), await snapshot(other),
      await other.evaluate(() => globalThis.readwan.store.listPublications()), await listFiles(other),
    ], ['reader-two', {}, [], []]);
    checks.equal('and opens nothing of the first reader ahead of time', await other.evaluate(() => globalThis.readwan.ahead ?? null), null);
    checks.expect('databases are per account', left.databases.every((db) => !db.includes('reader-two')), JSON.stringify(left));
  } finally {
    await device.close();
  }
}

/** What the uncovered page looks like at the moment the app says it is open. */
async function uncovered(checks, { browser, servers }) {
  const page = await openApp(browser, servers);
  await downloadBook(page, 'notes');
  await openBook(page, 'notes');
  const { width, height } = page.viewportSize();
  const clip = { x: 0, y: 60, width, height: height - 120 };
  await page.evaluate(() => globalThis.readwan.closeBook());
  await page.waitForFunction(() => globalThis.readwan.ahead !== undefined);
  await page.evaluate(() => globalThis.readwan.ahead);
  await openBook(page, 'notes');
  const atOnce = createHash('sha256').update(await page.screenshot({ clip })).digest('hex');
  await page.waitForTimeout(800);
  const later = createHash('sha256').update(await page.screenshot({ clip })).digest('hex');
  checks.equal('the page is complete as soon as the book is open', atOnce, later);
  await page.setViewportSize({ width: 820, height: 1180 });
  await page.evaluate(() => globalThis.readwan.closeBook());
  // a change made elsewhere while the book waits behind the library is not missed
  await page.evaluate(() => globalThis.readwan.ahead);
  await page.evaluate(async () => {
    const { store } = globalThis.readwan;
    const { resumeLocator } = await store.getProgress('notes');
    await store.recordProgress('notes', { ...resumeLocator, canonical: 'epubcfi(/6/8!/4/2)', fraction: 0.6 }, { kind: 'explicit_resume' });
  });
  await openBook(page, 'notes');
  checks.equal('a newer place wins over the page that was ready', await rendererFrame(page, 'epub').evaluate(() => globalThis.readwanRenderer.current.view.renderer.getContents()[0].index), 3);
}

const parts = { twoTabs, interrupted, quota, restore, uncovered };

export async function runOffline(name, { library }, only = Object.keys(parts)) {
  const checks = new Checks('offline', name);
  const totals = {};
  const queue = [...only];
  const work = async () => {
    for (let part = queue.shift(); part; part = queue.shift()) {
      const servers = await startServers({ library });
      const browser = await openBrowser(name);
      try {
        await checks.within(60, part, () => parts[part](checks, { browser, servers, library, name }));
      } finally {
        await browser.close().catch(() => {});
        await servers.close();
      }
    }
  };
  await Promise.all([work(), work()]);
  return { checks: checks.results, totals };
}
