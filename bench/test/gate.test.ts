import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { evaluateScorecard, type Scorecard } from '../../packages/core/scorecard.ts';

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
  const result = evaluateScorecard(scorecard, passingSample);
  assert.equal(result.passed, true);
  assert.equal(result.checkedCount, 25);
});

test('bench/gate.mjs rejects empty reports, negative durations, null inconclusive controls, and missing required metrics', () => {
  assert.equal(runGate({}).status, 1);
  assert.equal(runGate({ 'browser.offlineResumeP95Ms': -1 }).status, 1);
  assert.equal(runGate({ 'browser.epubDarkWhiteFrames': null }).status, 1);
  assert.equal(
    runGate({ 'browser.cachedPageTurnP95Ms': 34 }, ['--require', 'browser.cachedPageTurnP95Ms,browser.epubDarkWhiteFrames']).status,
    1,
  );
  assert.equal(
    runGate({ 'browser.cachedPageTurnP95Ms': 34, 'browser.epubDarkWhiteFrames': 0 }, [
      '--require',
      'browser.cachedPageTurnP95Ms,browser.epubDarkWhiteFrames',
    ]).status,
    0,
  );
});
