/**
 * How to drive each reader. A target only opens books and presses keys; every number is taken from the screen or the
 * operating system by probe.mjs, the same way for all of them.
 *
 *   start()             make the reader reachable and its library ready
 *   prepare(page, kind) anything that must not be timed: sign-in, theme, landing page
 *   open(page, kind)    the timed action; may return the epoch ms at which the reader actually got the book
 *   keys[kind]          key that moves forward; a kind that is absent is not supported
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { CACHE_DIR, loadManifest } from '../fixtures/lib/registry.ts';
import { startMockReader } from './mock-reader.mjs';

/** The books every reader is measured on. */
export const BOOKS = {
  manga: ['synthetic-manga-200'],
  webtoon: ['synthetic-webtoon-ch01', 'synthetic-webtoon-ch02', 'synthetic-webtoon-ch03'],
  epub: ['synthetic-epub-120-chapters'],
};

export function bookPaths(kind) {
  const fixtures = loadManifest().fixtures;
  return BOOKS[kind].map((id) => {
    const file = path.join(CACHE_DIR, fixtures.find((f) => f.id === id).path);
    if (!fs.existsSync(file)) throw new Error(`${id} is not in the cache. Run: node bench/fixtures/fetch-and-verify.mjs --synthetic-only`);
    return file;
  });
}

/** Path of a kind's first book as the containers see it. */
const mounted = (kind) => `/fixtures/${path.relative(CACHE_DIR, bookPaths(kind)[0])}`;

export function mockTarget(source = {}) {
  let server;
  return {
    id: 'mock',
    version: 'probe self-test',
    keys: source.keys ?? { manga: 'ArrowLeft', webtoon: 'PageDown', epub: 'ArrowRight' },
    async start() {
      const read = (kind) => source[kind] ?? fs.readFileSync(bookPaths(kind)[0]);
      server = await startMockReader({ manga: read('manga'), webtoon: read('webtoon'), epub: read('epub'), flaws: source.flaws });
    },
    async prepare() {},
    open: async (page, kind) => void (await page.goto(`${server.url}/${kind}`, { waitUntil: 'commit' })),
    stop: () => server.stop(),
  };
}

const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.webmanifest': 'application/manifest+json' };

/** Static build of MangaReader: `dist` serves a local build, otherwise the Compose service is used. */
function mangaReader({ dist }) {
  let server;
  let base = 'http://127.0.0.1:25603';
  return {
    id: 'mangareader',
    version: '1.1.0 (7b5c12d)',
    keys: { manga: 'PageDown', webtoon: 'PageDown' },
    async start() {
      if (!dist) return;
      const files = new Map(fs.readdirSync(dist, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => {
        const file = path.join(e.parentPath, e.name);
        return [`/${path.relative(dist, file)}`, file];
      }));
      server = http.createServer((request, response) => {
        const file = files.get(request.url === '/' ? '/index.html' : request.url);
        if (!file) return response.writeHead(404).end();
        response.setHeader('content-type', TYPES[path.extname(file)] ?? 'application/octet-stream').end(fs.readFileSync(file));
      });
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      base = `http://127.0.0.1:${server.address().port}`;
    },
    async prepare(page) {
      await page.addInitScript(() => {
        localStorage.setItem('manga-reader:prefs', JSON.stringify({ theme: 'dark' }));
        addEventListener('change', () => { globalThis.__handedOver = Date.now(); }, { capture: true, once: true });
      });
      await page.goto(base);
    },
    // It picks paged or strip mode by itself from the page shapes. Timing starts when the reader receives the file, so
    // the time the test driver spends copying it into the browser is not held against it.
    async open(page, kind) {
      await page.locator('input[type=file]').first().setInputFiles(bookPaths(kind));
      return page.evaluate(() => globalThis.__handedOver);
    },
    stop: async () => server?.close(),
  };
}

/** Throwaway sign-in for servers that live in tmpfs on loopback and are deleted after the run. */
const USER = { email: 'bench@example.org', username: 'bench', password: 'readwan-bench-local' };
const LIBRARIES = ['manga', 'webtoon', 'epub'];

async function api(url, { body, method = body ? 'POST' : 'GET', headers = {} } = {}) {
  const response = await fetch(url, { method, headers: { 'content-type': 'application/json', ...headers }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const text = await response.text();
  if (!response.ok) throw new Error(`${method} ${url}: HTTP ${response.status} ${text.slice(0, 200)}`);
  return { data: text.startsWith('{') || text.startsWith('[') ? JSON.parse(text) : text, cookie: response.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ') };
}

/** Polls until `find` returns something: library scans are background jobs with no completion call. */
async function eventually(what, find) {
  for (const deadline = Date.now() + 180_000; Date.now() < deadline; await new Promise((resolve) => setTimeout(resolve, 2000))) {
    const found = await find();
    if (found) return found;
  }
  throw new Error(`Timed out waiting for ${what}`);
}

/** A container counts as up before its server is listening. */
const listening = (id, base) => eventually(`${id} to answer at ${base}`, () => fetch(base).then((r) => r.status < 500, () => false));

const setCookies = (page, base, cookie) =>
  page.context().addCookies(cookie.split('; ').map((pair) => ({ name: pair.slice(0, pair.indexOf('=')), value: pair.slice(pair.indexOf('=') + 1), url: base })));

const ROOT = path.resolve(import.meta.dirname, '../..');

/**
 * Readwan itself, held to the same probe as everyone else: the release build of the server, a new data folder, and the
 * web app it serves. Nothing is switched on for the occasion.
 *
 *   cargo build --release --locked -p readwan-server && npm run build --prefix web/app
 */
function readwan({ program = path.join(process.env.CARGO_TARGET_DIR ?? path.join(ROOT, 'target'), 'release/readwan') } = {}) {
  const ids = {};
  let base, server, folder;
  return {
    id: 'readwan',
    version: `${JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version} (this commit)`,
    keys: { manga: 'ArrowLeft', webtoon: 'PageDown', epub: 'ArrowRight' },
    async start() {
      const web = path.join(ROOT, 'web/app/dist');
      for (const needed of [program, path.join(web, 'index.html')]) if (!fs.existsSync(needed)) throw new Error(`${needed} is missing. Build the server and the web app first.`);
      const port = await new Promise((resolve) => {
        const probe = net.createServer().listen(0, '127.0.0.1', () => {
          const { port } = probe.address();
          probe.close(() => resolve(port));
        });
      });
      base = `http://localhost:${port}`;
      folder = fs.mkdtempSync(path.join(os.tmpdir(), 'readwan-compared-'));
      server = spawn(program, ['serve', '--bind', `127.0.0.1:${port}`, '--data-dir', path.join(folder, 'data'), '--library-dir', path.join(CACHE_DIR, 'library'), '--web-dir', web], { stdio: 'ignore' });
      await listening('Readwan', base);
      for (const kind of LIBRARIES) {
        const file = path.basename(bookPaths(kind)[0]);
        const hash = loadManifest().fixtures.find((f) => f.id === BOOKS[kind][0]).sha256;
        ids[kind] = await eventually(`Readwan to add ${file}`, async () => (await api(`${base}/api/library?limit=200`)).data.items.find((b) => b.contentHash === hash)?.editionId);
      }
    },
    async prepare(page) {
      await page.addInitScript(() => localStorage.setItem('readwan-theme', 'oled-dark'));
      await page.goto(`${base}/#library`);
      await page.locator('[data-book]').first().waitFor();
    },
    // A book has no address of its own, so it is opened as a person opens it. The shelf is already on the screen.
    open: async (page, kind) => void (await page.locator(`[data-book="${ids[kind]}"]`).first().evaluate((link) => link.click())),
    async stop() {
      if (server?.exitCode === null) {
        const gone = new Promise((resolve) => server.once('exit', resolve));
        server.kill();
        await gone;
      }
      if (folder) fs.rmSync(folder, { recursive: true, force: true });
    },
  };
}

/**
 * Readest in the browser. It keeps books in the browser and has no server library, so each one is given to it through
 * its own import button, and opened from its shelf. It reads EPUB; its comic support is not compared here.
 */
function readest() {
  const base = 'http://127.0.0.1:25604';
  return {
    id: 'readest',
    version: '0.12.26 (web)',
    verified: false,
    keys: { epub: 'ArrowRight' },
    start: () => listening('Readest', base),
    async prepare(page, kind) {
      await page.goto(`${base}/library`);
      const chooser = page.waitForEvent('filechooser', { timeout: 60_000 });
      await page.getByRole('button', { name: /import/i }).first().click();
      await (await chooser).setFiles(bookPaths(kind)[0]);
      await page.locator('[role=button][aria-label]:has(.bookitem-main)').first().waitFor({ timeout: 60_000 });
    },
    open: async (page) => void (await page.locator('[role=button][aria-label]:has(.bookitem-main)').first().click()),
    async stop() {},
  };
}

// The three server targets follow the APIs in the pinned releases' source. `verified: false` until someone has run
// them against live containers; the runner says so in its output.

function komga() {
  const base = 'http://127.0.0.1:25600';
  const headers = { authorization: `Basic ${Buffer.from(`${USER.email}:${USER.password}`).toString('base64')}` };
  const ids = {};
  let cookie;
  return {
    id: 'komga',
    version: '1.30.3',
    verified: false,
    keys: { manga: 'ArrowLeft', webtoon: 'ArrowDown', epub: 'ArrowRight' },
    async start() {
      await listening('Komga', base);
      const { data } = await api(`${base}/api/v1/claim`);
      if (!data.isClaimed) {
        await api(`${base}/api/v1/claim`, { method: 'POST', headers: { 'X-Komga-Email': USER.email, 'X-Komga-Password': USER.password } });
        for (const name of LIBRARIES) await api(`${base}/api/v1/libraries`, { headers, body: { name, root: `/fixtures/library/${name}` } });
      }
      cookie = (await api(`${base}/api/v2/users/me`, { headers })).cookie;
      for (const kind of LIBRARIES) {
        const book = await eventually(`Komga to scan ${kind}`, async () => {
          const { data: list } = await api(`${base}/api/v1/books/list?unpaged=true`, { headers, body: {} });
          return list.content.find((b) => b.url === mounted(kind) && b.media.status === 'READY');
        });
        ids[kind] = book.id;
        if (kind === 'webtoon') await api(`${base}/api/v1/series/${book.seriesId}/metadata`, { method: 'PATCH', headers, body: { readingDirection: 'WEBTOON' } });
      }
    },
    async prepare(page) {
      await setCookies(page, base, cookie); // the default theme follows the system, which the probe sets to dark
      await page.goto(base);
    },
    open: async (page, kind) => void (await page.goto(`${base}/book/${ids[kind]}/${kind === 'epub' ? 'read-epub' : 'read?page=1'}`, { waitUntil: 'commit' })),
    async stop() {},
  };
}

function kavita() {
  const base = 'http://127.0.0.1:25601';
  const type = { manga: 0, webtoon: 0, epub: 2 };
  const paths = {};
  let user;
  return {
    id: 'kavita',
    version: '0.9.2',
    verified: false,
    keys: { manga: 'ArrowLeft', webtoon: 'ArrowDown', epub: 'ArrowRight' },
    async start() {
      await listening('Kavita', base);
      const credentials = { username: USER.username, email: USER.email, password: USER.password };
      const login = async () => (await api(`${base}/api/Account/login`, { body: credentials })).data;
      user = await login().catch(() => undefined);
      const fresh = !user;
      user ??= (await api(`${base}/api/Account/register`, { body: credentials })).data;
      const headers = { authorization: `Bearer ${user.token}` };
      if (fresh) {
        for (const name of LIBRARIES) {
          await api(`${base}/api/Library/create`, {
            headers,
            body: {
              id: 0, name, type: type[name], folders: [`/fixtures/library/${name}`], fileGroupTypes: [1, 2, 3, 4], excludePatterns: [],
              includeInDashboard: true, includeInSearch: true, manageCollections: false, manageReadingLists: false, allowScrobbling: false,
              allowMetadataMatching: false, enableMetadata: true, removePrefixForSortName: false, inheritWebLinksFromFirstChapter: false, defaultLanguage: '',
            },
          });
        }
      }
      for (const kind of LIBRARIES) {
        const file = mounted(kind);
        paths[kind] = await eventually(`Kavita to scan ${kind}`, async () => {
          const { data: series } = await api(`${base}/api/Series/all-v2`, { headers, body: { statements: [], combination: 1, limitTo: 0, sortOptions: { sortField: 1, isAscending: true } } });
          for (const s of series) {
            const { data: volumes } = await api(`${base}/api/Series/volumes?seriesId=${s.id}`, { headers });
            const chapter = volumes.flatMap((v) => v.chapters).find((c) => c.files.some((f) => f.filePath === file));
            if (chapter) return `/library/${s.libraryId}/series/${s.id}/${kind === 'epub' ? 'book' : 'manga'}/${chapter.id}?incognitoMode=true`;
          }
          return undefined;
        });
      }
    },
    async prepare(page) {
      await page.addInitScript((value) => localStorage.setItem('kavita-user', value), JSON.stringify(user));
      await page.goto(base);
    },
    open: async (page, kind) => void (await page.goto(`${base}${paths[kind]}`, { waitUntil: 'commit' })),
    async stop() {},
  };
}

function stump() {
  const base = 'http://127.0.0.1:25602';
  const ids = {};
  let cookie;
  return {
    id: 'stump',
    version: '0.1.16',
    verified: false,
    keys: { manga: 'ArrowLeft', webtoon: 'ArrowDown', epub: 'ArrowRight' },
    async start() {
      await listening('Stump', base);
      const body = { username: USER.username, password: USER.password };
      const { data: claim } = await api(`${base}/api/v2/claim`);
      if (!claim.isClaimed) await api(`${base}/api/v2/auth/register`, { body });
      cookie = (await api(`${base}/api/v2/auth/login?create_session=true`, { body })).cookie;
      const graphql = async (query, variables) => {
        const { data } = await api(`${base}/api/graphql`, { headers: { cookie }, body: { query, variables } });
        if (data.errors) throw new Error(`Stump: ${data.errors[0].message}`);
        return data.data;
      };
      if (!claim.isClaimed) {
        for (const name of LIBRARIES) {
          const config = {
            convertRarToZip: false, hardDeleteConversions: false, generateFileHashes: false, generateKoreaderHashes: false, processMetadata: true, watch: false,
            libraryPattern: 'SERIES_BASED', libraryType: { manga: 'MANGA', webtoon: 'MANHWA', epub: 'BOOK' }[name], defaultLibraryViewMode: 'SERIES', hideSeriesView: false,
            skipBookOverview: false, processThumbnailColorsEvenWithoutConfig: false, defaultReadingDir: name === 'manga' ? 'RTL' : 'LTR',
            defaultReadingMode: name === 'webtoon' ? 'CONTINUOUS_VERTICAL' : 'PAGED', defaultReadingImageScaleFit: name === 'webtoon' ? 'WIDTH' : 'HEIGHT',
          };
          await graphql('mutation($input: CreateOrUpdateLibraryInput!) { createLibrary(input: $input) { id } }', { input: { name, path: `/fixtures/library/${name}`, config } });
        }
      }
      for (const kind of LIBRARIES) {
        const { id } = await eventually(`Stump to scan ${kind}`, async () =>
          (await graphql('query($path: String!) { media(filter: { path: { eq: $path } }) { nodes { id } } }', { path: mounted(kind) })).media.nodes[0]);
        ids[kind] = id;
      }
    },
    async prepare(page) {
      await setCookies(page, base, cookie);
      await page.goto(base);
    },
    open: async (page, kind) => void (await page.goto(`${base}/books/${ids[kind]}/${kind === 'epub' ? 'epub-reader' : 'reader'}`, { waitUntil: 'commit' })),
    async stop() {},
  };
}

export const TARGETS = { mock: () => mockTarget(), readwan, mangareader: mangaReader, komga, kavita, stump, readest };
