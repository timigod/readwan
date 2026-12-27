import fs from 'node:fs';
import path from 'node:path';
import { evaluateScorecard } from '../packages/core/scorecard.ts';

const args = process.argv.slice(2);
const scorecardPath = path.resolve('bench/baselines/scorecard.json');
const scorecard = JSON.parse(fs.readFileSync(scorecardPath, 'utf8'));

const reportArgIdx = args.indexOf('--report');
const requireArgIdx = args.indexOf('--require');
const ratchet = args.includes('--ratchet');

if (reportArgIdx === -1) {
  console.log(
    `Readwan scorecard loaded cleanly: ${Object.keys(scorecard.metrics).length} hard gates configured in bench/baselines/scorecard.json.`,
  );
  process.exit(0);
}

const reportPath = args[reportArgIdx + 1];
if (!reportPath || !fs.existsSync(reportPath)) {
  console.error(`Report file not found: ${reportPath ?? '(missing)'}`);
  process.exit(2);
}

const measurements = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
if (!measurements || typeof measurements !== 'object' || Array.isArray(measurements) || Object.keys(measurements).length === 0) {
  console.error('Readwan benchmark gate FAILED: report contains zero metrics.');
  process.exit(1);
}

if (requireArgIdx !== -1) {
  const required = (args[requireArgIdx + 1] ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const missing = required.filter((m) => !(m in measurements));
  if (missing.length > 0) {
    console.error(`Readwan benchmark gate FAILED: missing required metrics: ${missing.join(', ')}`);
    process.exit(1);
  }
}

const result = evaluateScorecard(scorecard, measurements);

if (!result.passed) {
  console.error('Readwan benchmark gate FAILED:');
  for (const failure of result.failures) {
    console.error(`  - ${failure.metric}: actual=${failure.actual}, reason=${failure.reason}, limit=${failure.limit}`);
  }
  process.exit(1);
}

if (ratchet && Object.keys(result.ratcheted).length > 0) {
  for (const [metric, value] of Object.entries(result.ratcheted)) {
    scorecard.metrics[metric].baseline = value;
  }
  scorecard.updatedAt = new Date().toISOString();
  fs.writeFileSync(scorecardPath, JSON.stringify(scorecard, null, 2) + '\n');
  console.log(`Ratcheted ${Object.keys(result.ratcheted).length} baseline metric(s).`);
}

console.log(`Readwan benchmark gate PASSED (${result.checkedCount} metrics verified).`);
