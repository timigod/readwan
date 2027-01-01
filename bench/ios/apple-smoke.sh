#!/bin/bash
set -eu
umask 077

# Disposable Apple WebKit (macOS Playwright WebKit + Xcode iOS Simulator Mobile Safari)
# validation harness for Readwan. Uses a private CoreSimulator device set and deletes all
# temporary profiles, simulator devices, and artifacts cleanly on exit.

export PATH=/opt/homebrew/bin:/usr/local/bin:$PATH

ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
export READWAN_DIST="${READWAN_DIST:-$ROOT/web/app/dist}"
test -f "$READWAN_DIST/index.html" || { echo "Build web/app first" >&2; exit 1; }
D="${READWAN_APPLE_TMPDIR:-/tmp/readwan-apple-probe-$$}"
mkdir "$D"
cd "$D"

export TMPDIR="$D"
export PLAYWRIGHT_BROWSERS_PATH="${READWAN_PLAYWRIGHT_BROWSERS_PATH:-$D/pw}"
export PW="${READWAN_PLAYWRIGHT_PATH:-$ROOT/web/app/node_modules/playwright}"
export IOS_DEVICE="${READWAN_IOS_DEVICE:-iPhone 16}"
export IOS_RUNTIME="${READWAN_IOS_RUNTIME:-com.apple.CoreSimulator.SimRuntime.iOS-18-1}"

trap 'cd /tmp; node -e "require(\"fs\").rmSync(process.env.TMPDIR,{recursive:true,force:true})"' EXIT

mkdir sims

if [ -f "$PW/cli.js" ]; then
  node "$PW/cli.js" install webkit >/dev/null
fi

node <<'NODE'
const fs = require('fs');
const http = require('http');
const { webkit } = require(process.env.PW);
const exec = require('util').promisify(require('child_process').execFile);

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

const sim = async (...args) => (
  await exec('xcrun', ['simctl', '--set', fs.realpathSync('sims'), ...args], { timeout: 180000 })
).stdout.trim();

async function worker() {
  try {
    const root = await navigator.storage.getDirectory();
    const name = 'readwan.tmp';
    const h = await root.getFileHandle(name, { create: true });
    const b = new Uint8Array(4);
    try {
      const f = await h.createSyncAccessHandle();
      try {
        f.write(Uint8Array.of(1, 2, 3, 4), { at: 0 });
        f.flush();
        f.read(b, { at: 0 });
      } finally {
        f.close();
      }
    } finally {
      await root.removeEntry(name);
    }
    postMessage({ sync: b.join() === '1,2,3,4', createWritable: !!h.createWritable });
  } catch (e) {
    postMessage(String(e));
  }
}

async function probe() {
  const r = {
    ua: navigator.userAgent,
    secure: isSecureContext,
    visible: document.visibilityState,
    gpu: !!navigator.gpu,
    storage: !!navigator.storage,
  };
  const wait = async (selector) => {
    for (let i = 0; i < 300; i++) {
      const el = document.querySelector(selector);
      if (el) return el;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw Error('Missing ' + selector);
  };
  const cover = await wait('.shelf [data-book="demo-low-orbit"]');
  cover.click();
  const stage = await wait('#stage[data-ready]');
  r.engine = stage.dataset.engine;
  r.format = document.body.dataset.format;
  r.pages = !!stage.querySelector('canvas');
  const back = await wait('body.controls #back');
  r.back = back.innerText.trim();
  back.click();
  await wait('.shelf [data-book="demo-low-orbit"]');
  r.returned = location.hash === '#library';
  r.standalone = !!navigator.standalone;

  async function test(key, fn) {
    try {
      r[key] = await Promise.race([
        fn(),
        new Promise((_, reject) => setTimeout(() => reject(Error('timeout')), 8000)),
      ]);
    } catch (e) {
      r[key] = String(e);
    }
  }

  await test('gl2', async () => {
    const g = document.createElement('canvas').getContext('webgl2');
    const b = new Uint8Array(4);
    if (!g) return false;
    g.clearColor(0, 1, 0, 1);
    g.clear(g.COLOR_BUFFER_BIT);
    g.readPixels(0, 0, 1, 1, g.RGBA, g.UNSIGNED_BYTE, b);
    return b.join() === '0,255,0,255' && !g.getError();
  });

  if (r.gpu) {
    await test('device', async () => {
      const adapter = await navigator.gpu.requestAdapter();
      if (!adapter) return 'no adapter';
      const device = await adapter.requestDevice();
      try {
        device.queue.submit([device.createCommandEncoder().finish()]);
        await device.queue.onSubmittedWorkDone();
        return true;
      } finally {
        device.destroy();
      }
    });
  }

  await test('opfs', async () => {
    const w = new Worker('/worker.js');
    try {
      return await new Promise((resolve, reject) => {
        w.onmessage = e => resolve(e.data);
        w.onerror = () => reject(Error('worker'));
      });
    } finally {
      w.terminate();
    }
  });

  await test('raf', async () => {
    const t = [];
    for (let i = 0; i <= 30; i++) t.push(await new Promise(requestAnimationFrame));
    const dt = t.slice(1).map((x, i) => x - t[i]).sort((a, b) => a - b);
    return [t.length, t[30] - t[0], dt[14], dt[28]];
  });

  await fetch(location.pathname, { method: 'POST', body: JSON.stringify(r) });
}

const { join, extname, resolve, sep } = require('node:path');
const root = resolve(process.env.READWAN_DIST);
const html = fs.readFileSync(join(root, 'index.html'), 'utf8').replace('</body>',
  `<script type="module">(${probe})().catch(error => fetch(location.pathname,
    {method:'POST',body:JSON.stringify({error:error.message})}))</script></body>`);
const types = { '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json',
  '.html': 'text/html', '.wasm': 'application/wasm', '.jpg': 'image/jpeg', '.webp': 'image/webp',
  '.woff2': 'font/woff2', '.svg': 'image/svg+xml', '.png': 'image/png', '.webmanifest': 'application/manifest+json' };
let base;
const got = new Map();

const server = http.createServer(async (q, s) => {
  s.setHeader('Cache-Control', 'no-store');
  if (q.url === '/worker.js') {
    return s.writeHead(200, { 'Content-Type': 'text/javascript' }).end('(' + worker + ')()');
  }
  const path = new URL(q.url, base).pathname;
  if (!['/mac', '/ios'].includes(path)) {
    const file = resolve(root, '.' + path);
    if (q.method !== 'GET' || !file.startsWith(root + sep) || !fs.statSync(file, {throwIfNoEntry:false})?.isFile())
      return s.writeHead(404).end();
    s.writeHead(200, { 'Content-Type': types[extname(file)] || 'application/octet-stream' });
    return fs.createReadStream(file).pipe(s);
  }
  if (q.method === 'GET') return s.writeHead(200, { 'Content-Type': 'text/html' }).end(html);
  if (q.method !== 'POST' || q.headers.origin !== base) return s.writeHead(403).end();
  let body = '';
  for await (const b of q) body += b;
  got.set(path, JSON.parse(body));
  s.writeHead(204).end();
});

async function check(path) {
  for (let i = 0; i < 900 && !got.has(path); i++) await sleep(100);
  if (!got.has(path)) throw Error('missing POST ' + path);
  const r = got.get(path);
  console.log(path, JSON.stringify(r));
  if (
    !r.returned || r.engine !== 'gpu-canvas' || r.format !== 'comic' ||
    !r.pages || r.back !== 'Library' ||
    r.raf[0] !== 31 ||
    !(r.raf[1] > 0) ||
    r.gl2 !== true ||
    r.opfs.sync !== true
  ) {
    process.exitCode = 1;
  }
}

async function main() {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  base = 'http://127.0.0.1:' + server.address().port;
  console.log(base, process.pid);

  // Disk-backed persistent context is required for WebKit OPFS.
  const context = await webkit.launchPersistentContext(fs.realpathSync('.') + '/profile', { headless: true });
  try {
    const page = context.pages()[0] || (await context.newPage());
    await page.goto(base + '/mac?demo=1#library');
    await check('/mac');
    await page.screenshot({ path: 'mac.png' });
  } finally {
    await context.close();
  }

  const id = await sim('create', 'Readwan', process.env.IOS_DEVICE, process.env.IOS_RUNTIME);
  console.log('device', id);
  try {
    await sim('bootstatus', id, '-b');
    await sim('openurl', id, base + '/ios?demo=1#library');
    try {
      await check('/ios');
    } finally {
      await sleep(900);
      await sim('io', id, 'screenshot', 'ios.png');
    }
  } finally {
    try {
      await sim('shutdown', id);
    } finally {
      await sim('delete', id);
    }
    console.log(await sim('list', 'devices', '-j'));
  }
}

main()
  .finally(() => server.close())
  .catch(e => {
    console.error(e);
    process.exitCode = 1;
  });
NODE

for f in mac.png ios.png; do
  sips -g pixelWidth -g pixelHeight "$f"
  shasum -a 256 "$f"
done
