// Spike server: two origins, one process.
//
//   app       http://127.0.0.1:<port>   signed-in shell, API, cookies
//   renderer  http://localhost:<port>   untrusted books; no cookies, no API
//
// Different hosts, not just different ports: cookies ignore the port.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ReferenceSyncServer } from './src/offline/reference-server.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.resolve(here, process.env.READWAN_DIST ?? 'dist');
const pdfjs = path.join(here, 'node_modules/pdfjs-dist');
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css',
  '.wasm': 'application/wasm', '.json': 'application/json',
};
const PDF_ASSET = /^\/pdf-assets\/((?:cmaps|standard_fonts|iccs|wasm)\/[\w.-]+)$/;
const ASSET = /^\/assets\/[\w.-]+$/;

const COMMON = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'cache-control': 'no-cache',
};

const appPolicy = (rendererOrigin) => [
  "default-src 'none'", "script-src 'self'", "style-src 'self' 'unsafe-inline'", "connect-src 'self'",
  "worker-src 'self'", "img-src 'self'", `frame-src ${rendererOrigin}`,
  "base-uri 'none'", "form-action 'none'", "frame-ancestors 'none'",
].join('; ');

// chapters are blob: documents inside the renderer and inherit this policy, so the
// renderer has to be allowed as an ancestor too (WebKit checks, Chromium does not)
const rendererPolicy = (appOrigin, rendererOrigin) => [
  "default-src 'none'", "script-src 'self'", "style-src 'self' 'unsafe-inline' blob:", "connect-src 'none'",
  "worker-src 'self'", "img-src blob: data: 'self'", 'font-src blob: data:', 'media-src blob:', 'frame-src blob:',
  "object-src 'none'", "base-uri 'none'", "form-action 'none'", `frame-ancestors ${appOrigin} ${rendererOrigin}`,
].join('; ');

// PDF.js fetches its own fonts and character maps, from this folder and nowhere else
const pdfWorkerPolicy = (rendererOrigin) =>
  `default-src 'none'; script-src 'self' 'wasm-unsafe-eval'; connect-src ${rendererOrigin}/pdf-assets/`;

function sendFile(res, file, headers) {
  fs.readFile(file, (error, body) => {
    if (error) return res.writeHead(404).end();
    res.writeHead(200, { ...COMMON, 'content-type': TYPES[path.extname(file)] ?? 'application/octet-stream', ...headers });
    res.end(body);
  });
}

function sendPage(res, name, replacements, headers) {
  let html = fs.readFileSync(path.join(dist, name), 'utf8');
  for (const [from, to] of Object.entries(replacements)) html = html.replaceAll(from, to);
  res.writeHead(200, { ...COMMON, 'content-type': TYPES['.html'], ...headers }).end(html);
}

const readBody = async (req) => {
  let body = '';
  for await (const chunk of req) body += chunk;
  return JSON.parse(body);
};

/**
 * @param {{ library?: Array<{ record: object, file: string }>, appPort?: number, rendererPort?: number }} options
 */
export async function startServers({ library = [], appPort = 0, rendererPort = 0 } = {}) {
  const sync = new ReferenceSyncServer();
  const rendererRequests = [];
  // for tests: a download that stops halfway, and no connection at all
  let stalled = null;
  let isReachable = true;
  let appOrigin;
  let rendererOrigin;

  const app = http.createServer(async (req, res) => {
    if (!isReachable) return void req.socket.destroy();
    try {
      const url = new URL(req.url, appOrigin);
      const session = /(?:^|; )session=([\w-]+)/.exec(req.headers.cookie ?? '')?.[1];
      const json = (status, body, headers = {}) =>
        res.writeHead(status, { ...COMMON, 'content-type': TYPES['.json'], 'cache-control': 'no-store', ...headers })
          .end(JSON.stringify(body));
      const headers = {
        'content-security-policy': appPolicy(rendererOrigin),
        'cross-origin-opener-policy': 'same-origin',
        'cross-origin-resource-policy': 'same-origin',
      };

      if (url.pathname === '/api/session') {
        // stands in for real sign-in: the first visit is signed in as a demo reader
        const account = session ?? url.searchParams.get('as') ?? 'reader-one';
        return json(200, { account }, { 'set-cookie': `session=${account}; HttpOnly; SameSite=Strict; Path=/` });
      }
      if (url.pathname.startsWith('/api/')) {
        if (!session) return json(401, {});
        if (req.method === 'POST' && req.headers.origin !== appOrigin) return json(403, {});
        if (url.pathname === '/api/sign-out') return json(200, {}, { 'set-cookie': 'session=; Max-Age=0; Path=/' });
        if (url.pathname === '/api/library') return json(200, library.map(({ record }) => record));
        if (url.pathname === '/api/sync' && req.method === 'POST') return json(200, sync.sync(session, await readBody(req)));
        const item = library.find(({ record }) => url.pathname === `/api/objects/${record.sha256}`);
        if (item && item.record.sha256 === stalled?.sha256) {
          const bytes = fs.readFileSync(item.file);
          res.writeHead(200, { ...COMMON, 'content-length': bytes.length });
          return void res.write(bytes.subarray(0, bytes.length / 2), stalled.onHalf);
        }
        return item ? sendFile(res, item.file, {}) : json(404, {});
      }
      if (url.pathname === '/') return sendPage(res, 'index.html', { __RENDERER_ORIGIN__: rendererOrigin }, headers);
      if (url.pathname === '/fault.html') return sendPage(res, 'fault.html', {}, headers);
      if (ASSET.test(url.pathname)) return sendFile(res, path.join(dist, url.pathname), headers);
      res.writeHead(404).end();
    } catch (error) {
      console.error(error);
      res.writeHead(500).end();
    }
  });

  const renderer = http.createServer((req, res) => {
    if (!isReachable) return void req.socket.destroy();
    const { pathname } = new URL(req.url, rendererOrigin);
    rendererRequests.push({ method: req.method, path: pathname, cookie: req.headers.cookie ?? null });
    const policy = rendererPolicy(appOrigin, rendererOrigin);
    // PDF.js loads its replacement fonts from this origin; books never need that
    const headers = {
      'content-security-policy': pathname === '/pdf.html'
        ? policy.replace('font-src', `font-src ${rendererOrigin}/pdf-assets/`) : policy,
    };
    if (pathname === '/epub.html' || pathname === '/pdf.html') {
      return sendPage(res, pathname.slice(1), { __APP_ORIGIN__: appOrigin }, headers);
    }
    if (/^\/assets\/pdf\.worker[\w.-]*$/.test(pathname)) {
      return sendFile(res, path.join(dist, pathname), { 'content-security-policy': pdfWorkerPolicy(rendererOrigin) });
    }
    if (ASSET.test(pathname)) return sendFile(res, path.join(dist, pathname), headers);
    const asset = PDF_ASSET.exec(pathname);
    if (asset) return sendFile(res, path.join(pdfjs, asset[1]), headers);
    res.writeHead(404).end();
  });

  const listen = (server, port) => new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(server.address().port));
  });
  const [a, r] = await Promise.all([listen(app, appPort), listen(renderer, rendererPort)]);
  appOrigin = `http://127.0.0.1:${a}`;
  rendererOrigin = `http://localhost:${r}`;

  const stop = (server) => new Promise((resolve) => {
    server.close(resolve);
    server.closeAllConnections();
  });
  const stall = (options) => void (stalled = options);
  const setReachable = (value) => void (isReachable = value);
  return { appOrigin, rendererOrigin, sync, rendererRequests, stall, setReachable, close: () => Promise.all([stop(app), stop(renderer)]) };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { buildFixtures } = await import('../../../bench/offline/fixtures.mjs');
  const { library } = await buildFixtures();
  const servers = await startServers({ library, appPort: 4310, rendererPort: 4311 });
  console.log(`Readwan spike: ${servers.appOrigin}`);
}
