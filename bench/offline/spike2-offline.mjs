// Runs every Spike 2 check in Chromium and WebKit and writes two files:
//   bench/reports/spike2.json          the numbers bench/gate.mjs compares with the scorecard
//   bench/reports/spike2-detail.json   everything behind them
//
//   node spike2-offline.mjs [--only faults,dark] [--browser webkit] [--seeds 1000]
//                           [--seed 369] [--processes 4] [--quiet-wait 120]
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { buildFixtures } from './fixtures.mjs';
import { BROWSERS } from './harness.mjs';
import { waitForQuiet } from './quiet.mjs';
import { runDark } from './suite-dark.mjs';
import { runFaultControls, runFaults } from './suite-faults.mjs';
import { runOffline } from './suite-offline.mjs';
import { runPdf } from './suite-pdf.mjs';
import { runReading } from './suite-reading.mjs';
import { runSecurity } from './suite-security.mjs';
import { runTiming } from './suite-timing.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '../..');
const SUITES = ['security', 'reading', 'offline', 'pdf', 'dark', 'controls', 'faults', 'timing'];

const { values: options } = parseArgs({
  options: {
    only: { type: 'string', default: SUITES.join(',') },
    browser: { type: 'string', default: BROWSERS.join(',') },
    seeds: { type: 'string', default: '1000' },
    seed: { type: 'string' },
    processes: { type: 'string', default: '4' },
    'quiet-wait': { type: 'string', default: '120' },
    'skip-build': { type: 'boolean', default: false },
  },
});
const only = options.only.split(',');
const browsers = options.browser.split(',');
for (const [given, known] of [[only, SUITES], [browsers, BROWSERS]]) {
  const unknown = given.filter((name) => !known.includes(name));
  if (unknown.length) throw new Error(`Unknown: ${unknown.join(', ')}. Choose from ${known.join(', ')}`);
}
const seeds = options.seed ? [Number(options.seed)] : Array.from({ length: Number(options.seeds) }, (_, i) => i + 1);
const processes = Number(options.processes);

if (!options['skip-build']) {
  const spike = path.join(root, 'web/spikes/literary');
  const built = spawnSync(process.execPath, [path.join(spike, 'node_modules/vite/bin/vite.js'), 'build', '--logLevel', 'warn'], { cwd: spike, stdio: 'inherit' });
  if (built.status !== 0) process.exit(1);
}
const fixtures = await buildFixtures();

// Suites can be run one at a time. Results are kept from an earlier run only if the
// app, the books and the checks are the same to the byte.
const reports = path.join(root, 'bench/reports');
const detailFile = path.join(reports, 'spike2-detail.json');
const fingerprint = createHash('sha256');
for (const folder of [path.join(root, 'web/spikes/literary/dist'), path.join(root, 'web/spikes/literary/dist/assets'), here]) {
  for (const entry of fs.readdirSync(folder, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    if (entry.isFile()) fingerprint.update(entry.name).update(fs.readFileSync(path.join(folder, entry.name)));
  }
}
for (const { record } of fixtures.library) fingerprint.update(record.sha256);
const build = fingerprint.digest('hex');
const earlier = fs.existsSync(detailFile) ? JSON.parse(fs.readFileSync(detailFile, 'utf8')) : null;
const detail = earlier?.build === build ? earlier.suites : {};

async function run(suite, browser, start) {
  if (!only.includes(suite)) return;
  const started = performance.now();
  let result;
  try {
    result = await start();
  } catch (error) {
    result = { checks: [{ name: 'suite finished', passed: false, detail: error.stack }], totals: {} };
  }
  const failed = result.checks.filter((check) => !check.passed);
  (detail[suite] ??= {})[browser] = { finishedAt: new Date().toISOString(), seconds: Math.round((performance.now() - started) / 1000), ...result };
  console.log(`${failed.length ? 'FAIL' : 'ok  '} ${suite.padEnd(9)} ${browser.padEnd(9)} ${result.checks.length - failed.length}/${result.checks.length} checks  ${JSON.stringify(result.totals)}`);
  for (const { name, detail: why } of failed) console.log(`     - ${name}: ${why}`);
}

const checkFaults = (result) => {
  const { violations, missing, unrepeatable, details } = result;
  const checks = Object.entries(violations).map(([name, count]) => ({
    name, passed: count === 0, detail: count === 0 ? '' : details.filter((line) => line.includes(name)).slice(0, 5).join('; '),
  }));
  checks.push({ name: 'every kind of fault happened', passed: missing.length === 0, detail: missing.join(', ') });
  checks.push({ name: 'the same seed tells the same story', passed: unrepeatable.length === 0, detail: unrepeatable.join(', ') });
  return { checks, totals: result };
};
const checkControls = (result) => ({
  checks: [{ name: 'every sabotage is noticed', passed: result.unnoticed.length === 0, detail: result.unnoticed.join(', ') }],
  totals: result,
});

// Everything that counts, side by side; what measures time, alone and afterwards.
const inBrowsers = (start) => Promise.all(browsers.map(start));
await inBrowsers(async (browser) => {
  await run('security', browser, () => runSecurity(browser, fixtures));
  await run('reading', browser, () => runReading(browser, fixtures));
  await run('offline', browser, () => runOffline(browser, fixtures));
  await run('pdf', browser, () => runPdf(browser, fixtures));
  await run('dark', browser, () => runDark(browser, fixtures));
});
await inBrowsers((browser) => run('controls', browser, async () => checkControls(await runFaultControls(browser, { processes }))));
await inBrowsers((browser) => run('faults', browser, async () => checkFaults(await runFaults(browser, { seeds, processes }))));
if (only.includes('timing')) {
  const pressure = await waitForQuiet(Number(options['quiet-wait']));
  if (pressure !== null) console.log(`     processor pressure before timing: ${pressure}%`);
  for (const browser of browsers) await run('timing', browser, () => runTiming(browser, fixtures));
}

// --- Report -----------------------------------------------------------------

/** The worst browser decides. A suite that never ran reports nothing. */
const worst = (suite, pick) => {
  const values = Object.values(detail[suite] ?? {}).map(({ totals }) => pick(totals));
  return values.length ? Math.max(...values.map((value) => (Number.isFinite(value) ? value : NaN))) : undefined;
};
// A slide with no reader in it has to hold the limit too, before and after the reader's own. Where it does not, the computer is what was measured, and
// that browser does not count. If none does, the metric is missing, and a gate that requires it fails.
const { hardLimit: turnLimit } = JSON.parse(fs.readFileSync(path.join(root, 'bench/baselines/scorecard.json'), 'utf8')).metrics['browser.cachedPageTurnP95Ms'];
const coped = Object.entries(detail.timing ?? {}).filter(([browser, { totals }]) => {
  const slow = (totals.plainSlides ?? []).filter(({ p95Ms }) => p95Ms > turnLimit);
  if (!slow.length) return true;
  console.log(`     ${browser} page turn not counted: a plain page took ${slow.map(({ p95Ms }) => p95Ms).join(' and ')} ms here, over the ${turnLimit} ms limit. Reader: ${totals.pageTurn?.p95Ms} ms`);
  return false;
}).map(([, { totals }]) => totals.pageTurn?.p95Ms ?? NaN);
const darkWhiteFrames = (t) => {
  const controlsValid =
    typeof t.captureRate === 'number' &&
    t.captureRate >= 0.9 &&
    typeof t.whiteControlFrames === 'number' &&
    t.whiteControlFrames >= 9 &&
    typeof t.blankControlFrames === 'number' &&
    t.blankControlFrames >= 9;
  return controlsValid ? t.whiteFrames : NaN;
};
const metrics = {
  'browser.offlineResumeP95Ms': worst('timing', (t) => t.offlineResume?.p95Ms),
  'browser.cachedPageTurnP95Ms': coped.length ? Math.max(...coped) : undefined,
  'browser.cachedChapterBoundaryP95Ms': worst('timing', (t) => t.chapterBoundary?.p95Ms),
  'browser.epubDarkWhiteFrames': worst('dark', darkWhiteFrames),
  'browser.leakedImageResources': worst('pdf', (t) => t.leaked),
  'offline.lostAckedMutations': worst('faults', (t) => t.violations.lostAckedMutations),
  'offline.duplicateCommittedMutations': worst('faults', (t) => t.violations.duplicateCommittedMutations),
  'offline.resurrectedHighlights': worst('faults', (t) => t.violations.resurrectedHighlights),
  'offline.divergentReplicas': worst('faults', (t) => t.violations.divergentReplicas),
  'offline.crossAccountExposure': worst('faults', (t) => t.violations.crossAccountExposure),
};
fs.mkdirSync(reports, { recursive: true });
fs.writeFileSync(path.join(reports, 'spike2.json'), `${JSON.stringify(metrics, null, 2)}\n`);
fs.writeFileSync(detailFile, `${JSON.stringify({
  build, finishedAt: new Date().toISOString(), node: process.version, metrics, suites: detail,
}, null, 2)}\n`);
console.log(JSON.stringify(metrics, null, 2));

const failures = Object.values(detail).flatMap((byBrowser) => Object.values(byBrowser)).flatMap(({ checks }) => checks).filter((check) => !check.passed);
console.log(failures.length ? `${failures.length} checks failed` : 'Every check passed');
process.exitCode = failures.length ? 1 : 0;
