#!/usr/bin/env node
// Spike 1 benchmark: node bench/browser/spike1-visual.mjs [--only timing|backends|integrity]
//   [--browser chromium|webkit] [--viewport phone|ipad|desktop]
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { BROWSERS, VIEWPORTS, launch, startHost } from './lib/host.mjs';
import { integrityJobs, runIntegrityJob } from './lib/integrity.mjs';
import { machineCoped, mergeTrials } from './lib/stats.ts';
import { timeBackend, timeCell } from './lib/timing.mjs';

const ROOT = path.resolve(import.meta.dirname, '../..');
const PARALLEL_JOBS = 3;

const { values: args } = parseArgs({ options: { only: { type: 'string' }, browser: { type: 'string' }, viewport: { type: 'string' } } });
// A partial run gets its own file, so it can never pass for the full report.
const part = [args.only, args.browser, args.viewport].filter(Boolean).map((p) => `-${p}`).join('');
const REPORT = path.join(ROOT, `bench/reports/spike1-visual${part}.json`);
const DETAILS = path.join(ROOT, `bench/reports/spike1-visual${part}-details.json`);
const viewports = Object.keys(VIEWPORTS).filter((v) => !args.viewport || v === args.viewport);
const browsers = BROWSERS.filter((b) => !args.browser || b === args.browser);
const scorecard = JSON.parse(fs.readFileSync(path.join(ROOT, 'bench/baselines/scorecard.json'), 'utf8'));
const limits = Object.fromEntries(Object.entries(scorecard.metrics).map(([k, m]) => [k, m.hardLimit]));
const started = performance.now();
const host = await startHost();
const loadBefore = os.loadavg()[0];
const cells = [];
const backends = [];
const integrity = [];

// Timing runs first and one page at a time: anything else running would be measured too.
if (!args.only || args.only === 'timing') {
  for (const name of browsers) {
    const browser = await launch(name);
    for (const viewport of viewports) {
      const cell = await timeCell(browser, name, host.url, viewport, limits);
      cells.push(cell);
      console.log(`timed ${cell.cell} in ${cell.seconds.toFixed(0)} s`);
    }
    await browser.close();
  }
}
if (!args.only || args.only === 'backends') {
  for (const name of browsers) {
    for (const backend of name === 'chromium' ? ['2d', 'webgl2', 'webgpu'] : ['2d', 'webgl2']) {
      const browser = await launch(name, { emulateGpu: backend !== '2d' });
      // One screen is enough: a larger one only times the emulator for longer.
      backends.push(await timeBackend(browser, name, host.url, viewports[0], backend));
      await browser.close();
      console.log(`compared ${name} ${backend}`);
    }
  }
}
const timed = performance.now();
if (!args.only || args.only === 'integrity') {
  await Promise.all(
    browsers.map(async (name) => {
      const plain = await launch(name);
      const emulated = await launch(name, { emulateGpu: true });
      const queue = integrityJobs(name).filter((job) => viewports.includes(job.viewport));
      const worker = async () => {
        for (let job = queue.shift(); job; job = queue.shift()) {
          const result = await runIntegrityJob(job.emulateGpu ? emulated : plain, name, host.url, job);
          integrity.push(result);
          const bad = result.checks.filter((c) => !c.passed).length;
          console.log(`checked ${result.cell} in ${result.seconds.toFixed(0)} s${bad ? `, ${bad} FAILED` : ''}`);
        }
      };
      await Promise.all(Array.from({ length: PARALLEL_JOBS }, worker));
      await Promise.all([plain.close(), emulated.close()]);
    }),
  );
}
await host.close();

const trials = [...cells.flatMap((c) => c.trials), ...integrity.flatMap((r) => r.trials)];
const checks = integrity.flatMap((r) => r.checks);
const { report, excluded, unmeasured } = mergeTrials(trials, limits);
const failed = checks.filter((c) => !c.passed);

fs.mkdirSync(path.dirname(REPORT), { recursive: true });
fs.writeFileSync(REPORT, `${JSON.stringify(report, null, 2)}\n`);
const machine = { cpus: os.cpus().length, loadBefore, loadAfter: os.loadavg()[0] };
const jobs = integrity.map(({ cell, seconds }) => ({ cell, seconds }));
const details = { machine, report, unmeasured, excluded, checks, jobs, cells, backends, trials };
fs.writeFileSync(DETAILS, `${JSON.stringify(details, null, 2)}\n`);

const f = (n, digits = 1) => n.toFixed(digits);
const pct = (n) => `${f(n * 100)}%`;
if (cells.length) {
  console.log('\nWebtoon head to head (native scrolling | single canvas). * = the machine failed its own control');
  console.table(
    Object.fromEntries(
      cells.flatMap((c) =>
        [
          ['native', c.strip],
          ['canvas', c.canvas],
        ].map(([engine, { value: v, controls }]) => {
          const shaky = controls.every((k) => machineCoped(k, limits)) ? '' : '*';
          return [
            `${c.cell} ${engine}`,
            {
              'missed frames': pct(v.missedFrameRatio) + shaky,
              'p95 frame': `${f(v.frameIntervalP95Ratio, 2)}x${shaky}`,
              'input p95 ms': f(v.inputP95),
              'boundary p95 ms': f(v.boundaryP95),
              'JS ms/frame': f(v.drawMs, 2),
              'blank, fast fling': pct(v.flingBlankFrameRatio),
              'peak MiB': f(v.peakMiB),
              draws: v.backend,
            },
          ];
        }),
      ),
    ),
  );
}
if (backends.length) {
  console.log('\nDrawing backends, manga (plain page | reader). Never counted: without a GPU, WebGL2 and WebGPU are emulated');
  const pair = (show, a, b) => `${show(a)} | ${show(b)}`;
  console.table(
    Object.fromEntries(
      backends.map(({ cell, backend, plain, reader }) => [
        `${cell} ${backend}`,
        {
          'missed frames': pair(pct, plain.missedFrameRatio, reader.missedFrameRatio),
          'input p95 ms': pair(f, plain.latencyP95, reader.inputP95),
          'page turn p95 ms': f(reader.turnP95),
          'JS ms/frame': f(reader.drawMs, 2),
        },
      ]),
    ),
  );
}
console.log(`Checks: ${checks.length - failed.length} of ${checks.length} passed.`);
for (const { cell, what } of failed) console.log(`  FAILED  ${cell}: ${what}`);
for (const note of integrity.flatMap((r) => r.notes)) console.log(`  ${note}`);
if (excluded.length) {
  console.log('Not counted, because a plain page without the reader also broke the limits on this machine:');
  for (const cell of new Set(excluded.map((t) => t.cell))) {
    const mine = excluded.filter((t) => t.cell === cell);
    const plain = mine[0].controls.map((c) => `${pct(c.missedFrameRatio)} missed, ${f(c.latencyP95, 0)} ms`).join(' then ');
    console.log(`  ${cell}, plain page: ${plain}. Reader: ${mine.map((t) => `${t.metric.slice(8)} ${f(t.value, 2)}`).join(', ')}`);
  }
}
if (unmeasured.length) console.log(`NOT MEASURED ON THIS MACHINE: ${unmeasured.join(', ')}`);
console.log(`Timing ${f((timed - started) / 1000)} s, total ${f((performance.now() - started) / 1000)} s, load ${f(loadBefore)}.`);

const gated = Object.keys(report).length > 0;
if (!gated) console.log('Nothing here for the gate to check.');
const gate = gated && spawnSync(process.execPath, ['--import', 'tsx', 'bench/gate.mjs', '--report', REPORT], { cwd: ROOT, stdio: 'inherit' });
// 1: something is wrong. 3: nothing failed, but a metric has no trustworthy value.
process.exitCode = failed.length || (gated && gate.status !== 0) ? 1 : unmeasured.length ? 3 : 0;
