/**
 * Holds a measured report against bench/baselines/scorecard.json. It fails when a required metric is missing or has
 * no number, when any metric breaks its hard limit, and when one is worse than its baseline allows.
 *
 *   node --import tsx bench/gate.mjs --report <file> [--require all|name,name] [--ratchet]
 *
 * Exit 0: every metric in the report holds, and every required one is in it. 1: something does not. 2: nothing to judge.
 */
import fs from 'node:fs';
import { parseArgs } from 'node:util';
import { gateReport, readReport, requiredMetrics } from './lib/measured-gate.ts';

const SCORECARD = new URL('./baselines/scorecard.json', import.meta.url);
const stop = (message) => {
  console.error(message);
  process.exit(2);
};

let args;
try {
  ({ values: args } = parseArgs({ options: { report: { type: 'string' }, require: { type: 'string' }, ratchet: { type: 'boolean', default: false } } }));
} catch (error) {
  stop(error.message);
}
const scorecard = JSON.parse(fs.readFileSync(SCORECARD, 'utf8'));
const known = Object.keys(scorecard.metrics);

// A gate with nothing to judge used to pass. It no longer does.
if (!args.report) stop('Usage: npm run bench:gate -- --report <file> [--require all|name,name] [--ratchet]\n`npm run bench:ci` measures a report and gates it.');
if (!fs.existsSync(args.report)) stop(`Report file not found: ${args.report}`);

let raw, required;
try {
  raw = JSON.parse(fs.readFileSync(args.report, 'utf8'));
  required = args.require === undefined ? [] : requiredMetrics(args.require, known);
} catch (error) {
  stop(error.message);
}
const report = readReport(raw);
const result = gateReport(scorecard, report, required);

if (!result.passed) {
  console.error('Readwan benchmark gate FAILED:');
  if (!result.checkedCount) console.error('  - the report has no metric with a number');
  for (const name of result.missing) console.error(`  - ${name}: required, and not measured`);
  for (const { metric, actual, reason, limit } of result.failures) console.error(`  - ${metric}: actual=${actual}, reason=${reason}, limit=${limit}`);
  process.exit(1);
}

if (args.ratchet) {
  if (!report.environment || !raw.commit || !raw.measuredAt || !raw.command) stop('Only a report that says where, when and how it was measured can move a baseline.');
  for (const [name, value] of Object.entries(result.ratcheted)) {
    const spec = scorecard.metrics[name];
    spec.baseline = value;
    spec.measured = { environment: report.environment, commit: raw.commit, date: raw.measuredAt.slice(0, 10), command: raw.command };
  }
  const moved = Object.keys(result.ratcheted).length;
  if (moved) {
    scorecard.updatedAt = raw.measuredAt;
    fs.writeFileSync(SCORECARD, JSON.stringify(scorecard, null, 2) + '\n');
  }
  console.log(`Moved ${moved} baseline(s).`);
}

if (result.limitOnly.length) console.log(`Hard limit only, because the baseline is from another machine: ${result.limitOnly.join(', ')}`);
if (result.notMeasured.length) console.log(`Not in this report: ${result.notMeasured.join(', ')}`);
console.log(`Readwan benchmark gate PASSED: ${result.checkedCount} of ${known.length} metrics measured and held, ${required.length} of them required.`);
