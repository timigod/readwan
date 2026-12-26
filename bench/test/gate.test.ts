import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { evaluateScorecard, type Scorecard } from '../../packages/core/scorecard.ts';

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
