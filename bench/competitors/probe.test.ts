import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { buildManyChapters } from '../fixtures/lib/epub.ts';
import { buildWebtoonChapter } from '../fixtures/lib/webtoon.ts';
import { buildWestern } from '../fixtures/lib/western.ts';

// The probe needs the packages in bench/competitors/package.json and a Playwright Chromium. Without them (as in the
// root CI job) these tests are reported as skipped; the arithmetic behind the numbers is in metrics.test.ts.
const load = (file: string) => import(new URL(file, import.meta.url).href);
const playwright = await import('playwright' as string).catch(() => undefined);
const chromium = playwright?.chromium;
const skip = chromium && fs.existsSync(chromium.executablePath()) ? false : 'needs `npm --prefix bench/competitors ci` and Playwright Chromium';

const books = { manga: buildWestern().bytes, webtoon: buildWebtoonChapter(1).bytes, epub: buildManyChapters().bytes };
const KEYS = { manga: 'ArrowLeft', webtoon: 'PageDown', epub: 'ArrowRight' };

async function probeMock(flaws: string[], keys: Partial<typeof KEYS> = KEYS) {
  const [{ probeOnce }, { mockTarget }] = await Promise.all([load('./probe.mjs'), load('./targets.mjs')]);
  const target = mockTarget({ ...books, flaws, keys });
  await target.start();
  try {
    return await probeOnce({ browserType: chromium, target, viewport: { width: 390, height: 844 }, pageTurns: 3, chapterTurns: 6 });
  } finally {
    await target.stop();
  }
}

// One browser at a time: these measure timing, and parallel browsers would measure each other.
test('a clean reader scores clean', { skip }, async (t) => {
  const { metrics, evidence } = await probeMock([]);
  assert.equal(metrics.cls.value, 0);
  assert.equal(metrics.whiteFlashFrames.value, 0);
  assert.equal(evidence.turnsObserved, 6);
  assert.ok(metrics.ttfpMs.value > 0);
  assert.ok(process.platform !== 'linux' || metrics.peakRssMiB.value > 50);
  if (metrics.blankTileShare.value === null) t.diagnostic(metrics.blankTileShare.reason);
  else assert.ok(metrics.blankTileShare.value < 0.05, `blank ${metrics.blankTileShare.value}`);
});

test('a late first page, a layout jump and white chapter turns are caught', { skip }, async () => {
  const { metrics, evidence } = await probeMock(['slow', 'shift', 'flash']);
  assert.ok(metrics.ttfpMs.value >= 1000, `first page ${metrics.ttfpMs.value}`);
  assert.ok(metrics.cls.value > 0.1, `shift ${metrics.cls.value}`);
  assert.equal(evidence.turnsWithFlash, 6);
});

test('unpainted strip tiles are caught, and unsupported books are gaps rather than zeros', { skip }, async (t) => {
  const { TOO_BUSY } = await load('./probe.mjs');
  const { metrics } = await probeMock(['blank'], { webtoon: KEYS.webtoon });
  assert.deepEqual(metrics.whiteFlashFrames, { value: null, reason: 'the reader does not open epub files' });
  if (metrics.blankTileShare.reason === TOO_BUSY) return t.skip(TOO_BUSY);
  assert.ok(metrics.blankTileShare.value > 0.1, `blank ${metrics.blankTileShare.value}`);
});
