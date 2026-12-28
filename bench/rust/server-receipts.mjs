/**
 * The numbers readwan.org gives about the server, measured on the program people run: the release build of `readwan`,
 * held to 2 CPUs and 2 GiB. First it adds books it has never seen while 8 readers open pages. Then it is started
 * again on the finished library, and the same 8 readers open pages and nothing else happens.
 *
 *   bench/rust/run-spike3.sh                # makes the library, once
 *   cargo build --release --locked -p readwan-server
 *   node bench/rust/server-receipts.mjs [--books 60] [--seconds 20] [--corpus <folder>]
 *
 * Writes bench/reports/server-receipts.json. Linux only: memory is read from /proc.
 */
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { percentile } from '../browser/lib/stats.ts';
import { whereAndWhen } from '../lib/environment.mjs';

process.env.XDG_RUNTIME_DIR ??= `/run/user/${process.getuid()}`; // where systemd listens
const root = path.resolve(import.meta.dirname, '../..');
const { values: args } = parseArgs({
  options: {
    books: { type: 'string', default: '60' },
    seconds: { type: 'string', default: '20' },
    corpus: { type: 'string', default: process.env.READWAN_SPIKE3_CORPUS ?? '/tmp/readwan-spike3-corpus' },
  },
});
const READERS = 8;
const PAUSE = 50; // ms between a reader's pages
const program = path.join(process.env.CARGO_TARGET_DIR ?? path.join(root, 'target'), 'release/readwan');
const web = path.join(root, 'web/app/dist');
for (const needed of [program, path.join(web, 'index.html'), path.join(args.corpus, 'library')]) if (!fs.existsSync(needed)) throw new Error(`${needed} is missing. See the top of this file.`);

const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'readwan-receipts-'));
const port = await new Promise((done) => {
  const probe = net.createServer().listen(0, '127.0.0.1', () => {
    const { port } = probe.address();
    probe.close(() => done(port));
  });
});
// What the image ships: the same program without its symbols.
const shipped = path.join(folder, 'readwan');
execFileSync('strip', ['-o', shipped, program]);

const library = path.join(folder, 'library');
fs.mkdirSync(library);
const chosen = fs.readdirSync(path.join(args.corpus, 'library')).filter((name) => name.endsWith('.cbz')).sort().slice(0, Number(args.books));
for (const name of chosen) fs.copyFileSync(path.join(args.corpus, 'library', name), path.join(library, name));

const command = [shipped, 'serve', '--bind', `127.0.0.1:${port}`, '--data-dir', path.join(folder, 'data'), '--library-dir', library, '--web-dir', web];
const scope = ['systemd-run', '--user', '--scope', '--quiet', '-p', 'CPUWeight=1000', '-p', 'CPUQuota=200%', '-p', 'MemoryMax=2G', '-p', 'MemorySwapMax=0'];
if (spawnSync(scope[0], [...scope.slice(1), 'true']).status !== 0) throw new Error('This needs systemd user scopes, which hold the server to 2 CPUs and 2 GiB.');
const agent = new http.Agent({ keepAlive: true, maxSockets: READERS + 2 });
/** Resolves with the milliseconds to the first byte of the answer, and the answer itself. */
const get = (address) =>
  new Promise((resolve, reject) => {
    const from = performance.now();
    http.get({ host: '127.0.0.1', port, path: address, agent }, (response) => {
      response.once('readable', () => {
        const firstByte = performance.now() - from;
        const parts = [];
        response.on('data', (part) => parts.push(part)).on('end', () => resolve({ status: response.statusCode, firstByte, body: Buffer.concat(parts) })).on('error', reject);
      });
    }).on('error', reject);
  });
const wait = (ms) => new Promise((done) => setTimeout(done, ms));
const books = async () => JSON.parse((await get('/api/library?limit=200')).body).items.filter((book) => book.pageCount);

/** Starts the server, has 8 readers turn pages until `finished` says so, and stops it. */
async function round(finished) {
  const started = performance.now();
  // `systemd-run --scope` and `taskset` both become the program they start, so the child is the server itself.
  const server = spawn(scope[0], [...scope.slice(1), 'taskset', '-c', '0,1', ...command], { stdio: ['ignore', 'ignore', 'pipe'] });
  let complaints = '';
  server.stderr.on('data', (data) => (complaints = (complaints + data).slice(-2000)));
  try {
    while ((await get('/api/capabilities').catch(() => ({}))).status !== 200) {
      if (server.exitCode !== null || performance.now() - started > 30_000) throw new Error(`The server did not start. ${complaints}`);
      await wait(5);
    }
    const startMs = performance.now() - started;
    let shelf = await books();
    for (; !shelf.length; shelf = await books()) await wait(50);
    const from = performance.now();
    const times = [];
    let reading = true;
    await Promise.all([
      ...Array.from({ length: READERS }, async (_, reader) => {
        for (let turn = reader; reading; turn++) {
          const book = shelf[(turn * 7 + reader) % shelf.length];
          const page = await get(`/api/editions/${book.editionId}/pages/${turn % book.pageCount}`);
          if (page.status !== 200 || !page.body.length) throw new Error(`A page answered ${page.status}`);
          times.push(page.firstByte);
          await wait(PAUSE);
        }
      }),
      (async () => {
        while (!finished(shelf.length, performance.now() - from)) {
          if (performance.now() - from > 180_000) throw new Error(`Only ${shelf.length} books after three minutes`);
          await wait(500);
          shelf = await books();
        }
        reading = false;
      })(),
    ]);
    const kB = fs.readFileSync(`/proc/${server.pid}/status`, 'utf8').match(/VmHWM:\s+(\d+) kB/)[1];
    return { startMs, seconds: (performance.now() - from) / 1000, books: shelf.length, pages: times.length, firstByteP50Ms: percentile(times, 0.5), firstByteP95Ms: percentile(times, 0.95), peakMemoryMiB: kB / 1024 };
  } finally {
    if (server.exitCode === null) {
      const gone = new Promise((done) => server.once('exit', done));
      server.kill();
      await gone;
    }
  }
}

try {
  let before = -1, same = 0;
  // Some files of the corpus are broken or copies on purpose, so the import is over when the shelf stops growing.
  const adding = await round((count) => (same = count === before ? same + 1 : 0, before = count, same >= 30));
  const reading = await round((_, ms) => ms > Number(args.seconds) * 1000);
  const report = {
    ...whereAndWhen('node bench/rust/server-receipts.mjs'),
    conditions: { cpus: 2, memoryLimitMiB: 2048, readers: READERS, pauseMs: PAUSE, filesGiven: chosen.length },
    programMB: fs.statSync(shipped).size / 1e6,
    adding,
    reading,
  };
  fs.mkdirSync(path.join(root, 'bench/reports'), { recursive: true });
  fs.writeFileSync(path.join(root, 'bench/reports/server-receipts.json'), JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify(report, null, 2));
} finally {
  agent.destroy();
  fs.rmSync(folder, { recursive: true, force: true });
}
