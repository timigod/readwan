import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { evaluateScorecard, type Scorecard } from '../../packages/core/scorecard.ts';
import type { MeasuredScorecard } from '../lib/measured-gate.ts';

function runGate(reportData: unknown, extraArgs: string[] = []) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'readwan-gate-test-'));
  try {
    const file = path.join(dir, 'report.json');
    fs.writeFileSync(file, JSON.stringify(reportData));
    return spawnSync(process.execPath, ['--import', 'tsx', 'bench/gate.mjs', '--report', file, ...extraArgs], {
      encoding: 'utf8',
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('committed bench/baselines/scorecard.json is valid and passes all 25 locked hard ceilings', () => {
  const scorecard = JSON.parse(
    fs.readFileSync(new URL('../baselines/scorecard.json', import.meta.url), 'utf8'),
  ) as Scorecard;

  assert.equal(scorecard.schemaVersion, 1);
  const keys = Object.keys(scorecard.metrics);
  assert.equal(keys.length, 25);

  const passingSample: Record<string, number> = {};
  for (const [key, spec] of Object.entries(scorecard.metrics)) {
    passingSample[key] = spec.hardLimit;
  }
  // The ceilings by themselves. A baseline is stricter, and has its own tests.
  const ceilings = Object.fromEntries(Object.entries(scorecard.metrics).map(([key, spec]) => [key, { ...spec, baseline: null }]));
  const result = evaluateScorecard({ ...scorecard, metrics: ceilings }, passingSample);
  assert.equal(result.passed, true);
  assert.equal(result.checkedCount, 25);
});

test('every baseline says where, when and how it was measured, and what was not measured has none', () => {
  const { metrics } = JSON.parse(fs.readFileSync(new URL('../baselines/scorecard.json', import.meta.url), 'utf8')) as MeasuredScorecard;
  const measured = Object.entries(metrics).filter(([, spec]) => spec.baseline !== null);
  assert(measured.length >= 20, `only ${measured.length} metrics have a baseline`);
  for (const [name, { baseline, hardLimit, direction, measured: source }] of measured) {
    assert(source, `${name} does not say where its baseline comes from`);
    assert.match(source.environment, /^\S+$/, name);
    assert.match(source.commit, /^[0-9a-f]{7,40}/, name);
    assert.match(source.date, /^\d{4}-\d\d-\d\d$/, name);
    assert.match(source.command, /^(node|npm run|bench\/)/, name);
    assert(direction === 'lower_is_better' ? baseline! <= hardLimit : baseline! >= hardLimit, `${name} starts over its limit`);
  }
  for (const [name, spec] of Object.entries(metrics)) if (spec.baseline === null) assert.equal(spec.measured, undefined, name);
});

test('the gate refuses to run without a report, with one that is not there, and with names it does not know', () => {
  const gate = (...args: string[]) => spawnSync(process.execPath, ['--import', 'tsx', 'bench/gate.mjs', ...args], { encoding: 'utf8' });
  assert.equal(gate().status, 2);
  assert.equal(gate('--report', '/nowhere/report.json').status, 2);
  assert.equal(gate('--report').status, 2);
  assert.equal(runGate({ 'offline.divergentReplicas': 0 }, ['--require', 'offline.divergentReplica']).status, 2);
  assert.equal(runGate({ 'offline.divergentReplicas': 0 }, ['--require', '']).status, 2);
});

test('--require all takes nothing less than the whole scorecard', () => {
  const { metrics } = JSON.parse(fs.readFileSync(new URL('../baselines/scorecard.json', import.meta.url), 'utf8')) as MeasuredScorecard;
  const whole: Record<string, number | null> = Object.fromEntries(Object.entries(metrics).map(([name, spec]) => [name, spec.baseline ?? spec.hardLimit]));
  assert.equal(runGate(whole, ['--require', 'all']).status, 0);
  const { 'offline.divergentReplicas': _, ...without } = whole;
  const missing = runGate(without, ['--require', 'all']);
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /offline\.divergentReplicas: required, and not measured/);
  assert.equal(runGate({ ...whole, 'offline.divergentReplicas': null }, ['--require', 'all']).status, 1);
});

test('bench/gate.mjs rejects empty reports, negative durations, null inconclusive controls, and missing required metrics', () => {
  assert.equal(runGate({}).status, 1);
  assert.equal(runGate({ 'browser.offlineResumeP95Ms': -1 }).status, 1);
  assert.equal(runGate({ 'browser.epubDarkWhiteFrames': null }).status, 1);
  // Measured somewhere else, so only the hard limit counts.
  const elsewhere = (metrics: Record<string, number>) => ({ environment: 'another-machine', metrics });
  assert.equal(
    runGate(elsewhere({ 'browser.cachedPageTurnP95Ms': 34 }), ['--require', 'browser.cachedPageTurnP95Ms,browser.epubDarkWhiteFrames']).status,
    1,
  );
  assert.equal(
    runGate(elsewhere({ 'browser.cachedPageTurnP95Ms': 34, 'browser.epubDarkWhiteFrames': 0 }), [
      '--require',
      'browser.cachedPageTurnP95Ms,browser.epubDarkWhiteFrames',
    ]).status,
    0,
  );
});
