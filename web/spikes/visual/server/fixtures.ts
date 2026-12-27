import fs from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import path from 'node:path';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { drawPage } from '../src/fixtures/raster.ts';
import { FIXTURE_VERSION, buildManifest, type FixtureId } from '../src/fixtures/spec.ts';
import { encodePng } from './png.ts';

const IDS: FixtureId[] = ['manga', 'comic', 'webtoon'];
const CACHE = path.join(import.meta.dirname, '..', '.fixture-cache', `v${FIXTURE_VERSION}`);
const THREADS = 4;

interface Job {
  id: FixtureId;
  index: number;
  out: string;
}

function missing(): Job[] {
  return IDS.flatMap((id) => {
    fs.mkdirSync(path.join(CACHE, id), { recursive: true });
    return buildManifest(id).pages.flatMap((page, index) => {
      const out = path.join(CACHE, page.file);
      return fs.existsSync(out) ? [] : [{ id, index, out }];
    });
  });
}

/** Draws whatever is not on disk yet. Returns how many files it had to make. */
export async function ensureFixtures(): Promise<number> {
  const jobs = missing();
  if (jobs.length === 0) return 0;
  await Promise.all(
    Array.from({ length: Math.min(THREADS, jobs.length) }, (_, t) => {
      const worker = new Worker(import.meta.filename, { workerData: jobs.filter((_, i) => i % THREADS === t) });
      return new Promise<void>((resolve, reject) => {
        worker.once('message', () => resolve());
        worker.once('error', reject);
      });
    }),
  );
  return jobs.length;
}

/** Serves /fixtures/<id>.json and /fixtures/<id>/<page>.png. Returns false for any other path. */
export function serveFixture(req: IncomingMessage, res: ServerResponse): boolean {
  const { pathname } = new URL(req.url ?? '/', 'http://local');
  const match = /^\/fixtures\/(manga|comic|webtoon)(?:\.json|\/(\d{4}\.png))$/.exec(pathname);
  if (!match) return false;
  const [, id, file] = match;
  if (!file) {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify(buildManifest(id as FixtureId)));
    return true;
  }
  fs.readFile(path.join(CACHE, id as string, file), (error, body) => {
    if (error) {
      res.statusCode = 404;
      res.end();
      return;
    }
    res.setHeader('content-type', 'image/png');
    res.setHeader('cache-control', 'public, max-age=31536000, immutable');
    res.end(body);
  });
  return true;
}

if (!isMainThread && Array.isArray(workerData)) {
  const manifests = new Map(IDS.map((id) => [id, buildManifest(id)] as const));
  for (const job of workerData as Job[]) {
    const png = encodePng(drawPage(manifests.get(job.id) as ReturnType<typeof buildManifest>, job.index));
    // Rename last, so an interrupted run never leaves a half-written page behind.
    fs.writeFileSync(`${job.out}.partial`, png);
    fs.renameSync(`${job.out}.partial`, job.out);
  }
  parentPort?.postMessage('done');
}
