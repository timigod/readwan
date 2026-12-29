/**
 * Measures Readwan and gates what it measured. Every push runs this, one part per job.
 *
 *   npm run bench:ci                                        every part, one after another
 *   npm run bench:ci -- --parts offline --browser webkit    one part, in one browser
 *   npm run bench:ci -- --ratchet                           and move the baselines this run improved
 *
 * It needs `npm ci` here and in web/app, web/spikes/visual, web/spikes/literary and bench/offline, the two browsers of
 * Playwright, a build of web/app and, for the server, a stable Rust. The report is bench/reports/ci-<parts>.json.
 *
 * Each part names the metrics it must bring back. One that is absent, null or over its limit fails the run, so a
 * broken benchmark cannot pass for a good result.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { whereAndWhen } from './lib/environment.mjs';
import { mergeReports } from './lib/measured-gate.ts';

const root = path.resolve(import.meta.dirname, '..');
const reports = path.join(root, 'bench/reports');
const { values: args } = parseArgs({
  options: {
    parts: { type: 'string', default: 'companion,words,rust,visual,offline,timing,faults' },
    browser: { type: 'string' },
    seeds: { type: 'string', default: '1000' },
    ratchet: { type: 'boolean', default: false },
  },
});
const node = (...command) => [process.execPath, ['--import', 'tsx', ...command]];
const browser = args.browser ? ['--browser', args.browser] : [];

const PARTS = {
  // The reading companion, replayed in both browsers over every kind of book. No model is called.
  companion: { run: [node('bench/companion/simulate.mjs')], metrics: [] },
  // Technical words on the screens friends see.
  words: { run: [node('bench/friend-copy.mjs')], report: 'friend-copy.json', metrics: ['ux.friendSurfaceBannedJargon'] },
  // Synthetic archive harness under load, plus separate production router contract checks.
  rust: {
    run: [['bash', ['bench/rust/run-spike3.sh']]],
    report: 'spike3/scorecard-report.json',
    metrics: [
      'rust.storedZipFirstByteP95Ms', 'rust.deflatedZipFirstByteP95Ms', 'rust.progressWriteDuringScanP95Ms', 'rust.peakRssMiB', 'security.postRevocationUnauthorized',
      'panels.cropInkClipRate', 'panels.guidedViewOrderExactness', 'panels.guidedViewGridCoverage',
    ],
  },
  // Seams, memory and leaks of the picture engine. WebKit has no performance.memory API.
  visual: {
    run: [node('bench/browser/spike1-visual.mjs', '--only', 'integrity', ...browser)],
    report: `spike1-visual-integrity${args.browser ? '-' + args.browser : ''}.json`,
    metrics: [
      'browser.webtoonHairlineSeams',
      'browser.mobileImageResidencyMiB',
      'browser.leakedImageResources',
      ...(args.browser === 'webkit' ? [] : ['browser.retainedMemoryGrowthRatio']),
    ],
  },
  // Hostile books, reading, offline storage, PDF, and dark chapter turns.
  offline: {
    run: [node('bench/offline/spike2-offline.mjs', '--only', 'security,reading,offline,pdf,dark', ...browser)],
    report: 'spike2.json',
    also: ['spike2-detail.json'],
    metrics: ['browser.epubDarkWhiteFrames', 'browser.leakedImageResources'],
  },
  // Turning a page, entering a chapter, and opening the last book without a connection.
  timing: {
    run: [node('bench/offline/spike2-offline.mjs', '--only', 'timing', '--quiet-wait', '30', ...browser)],
    report: 'spike2.json',
    also: ['spike2-detail.json'],
    metrics: ['browser.offlineResumeP95Ms', 'browser.cachedPageTurnP95Ms', 'browser.cachedChapterBoundaryP95Ms'],
  },
  // Two devices, one server, and everything that can go wrong between them.
  faults: {
    run: [node('bench/offline/spike2-offline.mjs', '--only', 'controls,faults', '--seeds', args.seeds, ...browser)],
    report: 'spike2.json',
    also: ['spike2-detail.json'],
    metrics: ['offline.lostAckedMutations', 'offline.duplicateCommittedMutations', 'offline.resurrectedHighlights', 'offline.divergentReplicas', 'offline.crossAccountExposure'],
  },
};

const parts = args.parts.split(',').map((name) => name.trim()).filter(Boolean);
const unknown = parts.filter((name) => !PARTS[name]);
if (!parts.length || unknown.length) throw new Error(`Choose parts from ${Object.keys(PARTS).join(', ')}`);

const failed = [];
const measured = [];
for (const name of parts) {
  const { run, report, also = [] } = PARTS[name];
  // An earlier run must never answer for this one.
  for (const file of [report, ...also].filter(Boolean)) fs.rmSync(path.join(reports, file), { force: true });
  const from = performance.now();
  console.log(`\n== ${name}`);
  for (const [program, options] of run) {
    const { status } = spawnSync(program, options, { cwd: root, stdio: 'inherit' });
    if (status !== 0) failed.push(`${name}: ${path.basename(options.find((option) => /\.(mjs|sh)$/.test(option)))} exited ${status}`);
  }
  console.log(`== ${name} took ${((performance.now() - from) / 1000).toFixed(0)} s`);
  const file = report && path.join(reports, report);
  if (file && fs.existsSync(file)) measured.push(JSON.parse(fs.readFileSync(file, 'utf8')));
}

const command = ['npm run bench:ci --', '--parts', parts.join(','), ...browser].join(' ');
const scorecard = JSON.parse(fs.readFileSync(path.join(root, 'bench/baselines/scorecard.json'), 'utf8'));
const out = path.join(reports, `ci-${parts.join('-')}${args.browser ? '-' + args.browser : ''}.json`);
fs.mkdirSync(reports, { recursive: true });
fs.writeFileSync(out, JSON.stringify({ ...whereAndWhen(command), parts, ...(parts.includes("rust") ? { rustScope: "Synthetic archive harness latency, memory and revocation. Production router smoke tested separately." } : {}), metrics: mergeReports(scorecard, measured) }, null, 2) + '\n');
console.log(`\nReport: ${path.relative(root, out)}`);

const required = [...new Set(parts.flatMap((name) => PARTS[name].metrics))];
if (required.length) {
  const [program, options] = node('bench/gate.mjs', '--report', out, '--require', required.join(','), ...(args.ratchet && !failed.length ? ['--ratchet'] : []));
  if (spawnSync(program, options, { cwd: root, stdio: 'inherit' }).status !== 0) failed.push('the gate');
}
if (failed.length) {
  console.error(`bench:ci FAILED: ${failed.join('; ')}`);
  process.exitCode = 1;
} else console.log(`bench:ci PASSED: ${parts.join(', ')}`);
