/**
 * Counts technical words on the screens a friend sees: the invite, the sign-in, and the three parts of the app with a
 * friend signed in. It opens the built app (web/app/dist) in a browser and reads what is on the page, with the answers
 * a server gives a friend. The words are the ones in packages/core/interaction-contract.ts.
 *
 *   npm run build --prefix web/app && node --import tsx bench/friend-copy.mjs
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import path from 'node:path';
import { checkFriendCopyForBannedJargon } from '../packages/core/interaction-contract.ts';

const root = path.resolve(import.meta.dirname, '..');
const dist = path.join(root, 'web/app/dist');
const { chromium } = createRequire(path.join(root, 'web/app/package.json'))('playwright');
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.svg': 'image/svg+xml', '.woff2': 'font/woff2', '.webmanifest': 'application/manifest+json', '.json': 'application/json' };

const book = {
  editionId: 'a'.repeat(32), contentHash: 'a'.repeat(64), title: 'Frankenstein', creator: 'Mary Shelley', format: 'epub', libraryId: 'epub', pageCount: 324,
  defaultDirection: 'ltr', hasCover: false, coverRevision: 0, byteLength: 700_000, addedAt: 1_798_000_000_000, hidden: false, progress: null, language: 'en',
  series: null, seriesId: null, seriesOrdinal: null, seriesTitle: null, nextEditionId: null, nextTitle: null, qualityTier: null, unitKind: null, unitLabel: null, workId: 'w', workKey: null,
};
/** What the server says to a friend with every optional part switched on. */
const ANSWERS = {
  '/api/auth/capabilities': { mode: 'friends', password: false },
  '/api/account': { account_id: 'friend', device_id: 'phone', display_name: 'Theo', role: 'friend', auth_epoch: 1 },
  '/api/capabilities': { instanceName: 'Readwan', authMode: 'friends', companionEnabled: true, discoverEnabled: true, acquireEnabled: true, requestsEnabled: true, externalSearchEnabled: false, sendToKindleEnabled: true, koboSyncEnabled: true, opdsEnabled: true, webPushPublicKey: null },
  '/api/library': { items: [book], stacks: [], total: 1 },
  '/api/account/devices': { devices: [{ id: 'phone', label: 'iPhone', current: true, last_seen_at: 1_798_000_000 }] },
  '/api/account/passkeys': [{ id: 'key', label: 'iPhone', last_used_at: 1_798_000_000 }],
  '/api/account/grants': [],
  '/api/sync/state': { revision: 1, progress: [], annotations: [], items: [] },
  '/api/requests': { requests: [] },
  '/api/acquire/requests': { requests: [], items: [] },
};
const server = http.createServer((request, response) => {
  const { pathname } = new URL(request.url, 'http://local');
  if (pathname.startsWith('/api/')) {
    const answer = ANSWERS[pathname];
    return response.writeHead(answer ? 200 : 404, { 'content-type': 'application/json' }).end(JSON.stringify(answer ?? { error: 'not here' }));
  }
  const file = path.join(dist, { '/': 'index.html', '/invite': 'invite.html', '/signin': 'signin.html' }[pathname] ?? path.normalize(pathname));
  if (!file.startsWith(dist) || !fs.existsSync(file) || !fs.statSync(file).isFile()) return response.writeHead(404).end();
  response.writeHead(200, { 'content-type': TYPES[path.extname(file)] ?? 'application/octet-stream' }).end(fs.readFileSync(file));
});

/** Everything a screen says, on it or to a screen reader. The name of an app to install is the one thing set apart. */
const says = (page) =>
  page.evaluate(() => {
    const body = document.body.cloneNode(true);
    body.querySelectorAll('[data-app-label], script, style').forEach((part) => part.remove());
    const spoken = ['aria-label', 'placeholder', 'title', 'alt'].flatMap((name) => [...body.querySelectorAll(`[${name}]`)].map((el) => el.getAttribute(name)));
    const walk = document.createTreeWalker(body, NodeFilter.SHOW_TEXT), words = [];
    while (walk.nextNode()) if (walk.currentNode.data.trim()) words.push(walk.currentNode.data.trim());
    return [...words, ...spoken].join('\n');
  });

const SCREENS = [
  ['invite', '/invite#token', 'Create Passkey'],
  ['invite that has ended', '/invite', 'Ask for a new link'],
  ['sign-in', '/signin', 'Sign in with Passkey'],
  ['reading', '/#reading', 'Reading'],
  ['library', '/#library', 'Frankenstein'],
  ['account', '/#account', 'Theo'],
];

export async function friendCopy() {
  if (!fs.existsSync(path.join(dist, 'invite.html'))) throw new Error('Build the app first: npm run build --prefix web/app');
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const browser = await chromium.launch();
  const screens = [];
  try {
    for (const [name, address, sign] of SCREENS) {
      const context = await browser.newContext({ viewport: { width: 390, height: 844 }, serviceWorkers: 'block' });
      const page = await context.newPage();
      await page.goto(`http://127.0.0.1:${server.address().port}${address}`);
      // The screen is there when it says what only it says. A blank page has no technical words either.
      await page.waitForFunction((words) => document.body.textContent.includes(words) || [...document.querySelectorAll('input')].some((el) => el.value.includes(words)), sign, { timeout: 20_000 });
      await page.waitForTimeout(300);
      const text = await says(page);
      screens.push({ name, words: text.split(/\s+/).length, found: checkFriendCopyForBannedJargon(text) });
      if (name === 'account') {
        await page.evaluate(() => document.body.append('Paste the OPDS manifest address'));
        assert.equal(checkFriendCopyForBannedJargon(await says(page)).length >= 2, true, 'planted words were not noticed');
      }
      await context.close();
    }
  } finally {
    await browser.close();
    await new Promise((done) => { server.close(done); server.closeAllConnections(); });
  }
  return { metrics: { 'ux.friendSurfaceBannedJargon': screens.reduce((sum, { found }) => sum + found.length, 0) }, screens };
}

if (process.argv[1] === import.meta.filename) {
  const report = await friendCopy();
  fs.mkdirSync(path.join(root, 'bench/reports'), { recursive: true });
  fs.writeFileSync(path.join(root, 'bench/reports/friend-copy.json'), JSON.stringify(report.metrics, null, 2) + '\n');
  for (const { name, words, found } of report.screens) console.log(`${found.length ? 'FAIL' : 'ok  '} ${name}: ${words} words${found.length ? `, says ${found.join(', ')}` : ''}`);
  process.exitCode = report.metrics['ux.friendSurfaceBannedJargon'] ? 1 : 0;
}
