import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { writeServiceWorker } from '../service-worker.mjs';

test('install saves the demo index, and opening one sample caches only that sample', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'readwan-worker-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'assets/demo'), { recursive: true });
  for (const file of [
    'manifest.webmanifest',
    'assets/offline.txt',
    'assets/demo/books.json',
    'assets/demo/book.cbz',
    'assets/demo/book.epub',
    'assets/demo/book.pdf',
    'assets/demo/cover.jpg',
  ])
    writeFileSync(join(dir, file), file);
  writeServiceWorker(dir);
  const shell: string[] = [];
  const samples = new Map<string, Response>();
  const cache = {
    addAll: (files: string[]) => shell.push(...files),
    match: (request: Request) => samples.get(request.url)?.clone(),
    put: async (request: Request, response: Response) => samples.set(request.url, response),
  };
  const origin = 'https://library.example';
  const events = new EventTarget();
  let downloads = 0;
  runInNewContext(readFileSync(join(dir, 'sw.js'), 'utf8'), {
    URL, location: { origin }, caches: { open: () => cache },
    self: { addEventListener: events.addEventListener.bind(events), skipWaiting() {} },
    fetch: () => { downloads++; return new Response('comic'); },
  });
  let installed: Promise<void> | undefined;
  events.dispatchEvent(Object.assign(new Event('install'), { waitUntil(p: Promise<void>) { installed = p; } }));
  await installed;
  assert.deepEqual(shell, ['/assets/demo/books.json', '/assets/offline.txt', '/manifest.webmanifest']);
  assert.equal(downloads, 0);
  for (let i = 0; i < 2; i++) {
    const request = new Request(origin + '/assets/demo/book.cbz');
    let response: Promise<Response> | undefined;
    events.dispatchEvent(Object.assign(new Event('fetch'), {
      request, respondWith(p: Promise<Response>) { response = p; },
    }));
    assert.equal(await (await response)?.text(), 'comic');
    assert.deepEqual([...samples.keys()], [request.url]);
  }
  assert.equal(downloads, 1);
});
