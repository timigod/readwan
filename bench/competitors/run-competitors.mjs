#!/usr/bin/env node
/**
 * Runs the same probe over each reader and writes reports/comparison.json and reports/comparison.md.
 *
 *   node bench/competitors/run-competitors.mjs [--targets mock,readwan,mangareader,komga,kavita,stump,readest] [--browsers chromium,webkit]
 *        [--viewports 390x844,1024x768,1440x900] [--profile smoke|full] [--mangareader-dist <dir>] [--out <dir>]
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import * as playwright from 'playwright';
import { combine, toMarkdown } from './lib/report.ts';
import { PROFILES, probeOnce } from './probe.mjs';
import { TARGETS } from './targets.mjs';

const { values: args } = parseArgs({
  options: {
    targets: { type: 'string', default: 'mock' },
    browsers: { type: 'string', default: 'chromium,webkit' },
    viewports: { type: 'string', default: '390x844' },
    profile: { type: 'string', default: 'smoke' },
    'mangareader-dist': { type: 'string' },
    out: { type: 'string', default: path.join(path.dirname(fileURLToPath(import.meta.url)), 'reports') },
  },
});
const pick = (list, allowed, what) => list.split(',').map((name) => {
  if (!allowed.includes(name)) throw new Error(`Unknown ${what} "${name}". Choose from ${allowed.join(', ')}.`);
  return name;
});
const targets = pick(args.targets, Object.keys(TARGETS), 'target');
const browsers = pick(args.browsers, ['chromium', 'webkit'], 'browser');
const viewports = pick(args.viewports, ['390x844', '1024x768', '1440x900'], 'viewport');
const [profile] = pick(args.profile, Object.keys(PROFILES), 'profile');

const report = {
  schemaVersion: 1,
  generatedAt: new Date().toISOString(),
  profile,
  host: { platform: `${os.platform()} ${os.arch()}`, cpus: os.cpus().length, loadAverage: os.loadavg()[0] },
  runs: [],
};
fs.mkdirSync(args.out, { recursive: true });
let failed = false;
for (const id of targets) {
  const target = TARGETS[id]({ dist: args['mangareader-dist'] });
  if (target.verified === false) console.warn(`${id}: this adapter has not yet been proven against a live container; check its first run by eye.`);
  try {
    await target.start();
    for (const browser of browsers) {
      for (const name of viewports) {
        const [width, height] = name.split('x').map(Number);
        const { repeats, ...turns } = PROFILES[profile];
        const passes = [];
        for (let i = 0; i < repeats; i++) passes.push(await probeOnce({ browserType: playwright[browser], target, viewport: { width, height }, ...turns, shots: path.join(args.out, `${id}-${browser}-${name}`) }));
        report.runs.push({ target: id, version: target.version, browser, viewport: name, metrics: combine(passes.map((p) => p.metrics)), evidence: passes.map((p) => p.evidence) });
        console.log(`${id} ${browser} ${name}: done`);
      }
    }
  } catch (error) {
    failed = true;
    console.error(`${id}: ${error.stack}`);
  } finally {
    await target.stop();
  }
}
fs.writeFileSync(path.join(args.out, 'comparison.json'), `${JSON.stringify(report, null, 2)}\n`);
const markdown = toMarkdown(report);
fs.writeFileSync(path.join(args.out, 'comparison.md'), markdown);
console.log(`\n${markdown}`);
process.exitCode = failed ? 1 : 0;
