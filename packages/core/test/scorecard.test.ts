import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateScorecard, type Scorecard } from '../scorecard.ts';

const SAMPLE_SCORECARD: Scorecard = {
  schemaVersion: 1,
  updatedAt: '2026-12-26T00:00:00Z',
  note: 'test',
  metrics: {
    'browser.pageTurnP95Ms': {
      direction: 'lower_is_better',
      hardLimit: 50,
      baseline: 30,
      unit: 'ms',
      description: 'Page turn p95',
    },
    'browser.whiteFrames': {
      direction: 'lower_is_better',
      hardLimit: 0,
      baseline: 0,
      unit: 'count',
      description: 'White frames',
    },
    'panels.orderExactness': {
      direction: 'higher_is_better',
      hardLimit: 0.95,
      baseline: 0.96,
      unit: 'ratio',
      description: 'Panel order exactness',
      toleranceRatio: 0.01,
    },
    'rust.rssMiB': {
      direction: 'lower_is_better',
      hardLimit: 512,
      baseline: null,
      unit: 'MiB',
      description: 'Peak RSS',
    },
  },
};

test('evaluateScorecard passes within limits, ratchets improvements, and ignores non-improvements within tolerance', () => {
  const res = evaluateScorecard(SAMPLE_SCORECARD, {
    'browser.pageTurnP95Ms': 28,
    'browser.whiteFrames': 0,
    'panels.orderExactness': 0.98,
    'rust.rssMiB': 120,
  });
  assert.equal(res.passed, true);
  assert.equal(res.checkedCount, 4);
  assert.deepEqual(res.failures, []);
  assert.deepEqual(res.ratcheted, {
    'browser.pageTurnP95Ms': 28,
    'panels.orderExactness': 0.98,
    'rust.rssMiB': 120,
  });

  // Slightly slower than baseline but within 5% tolerance passes without ratcheting.
  const withinTol = evaluateScorecard(SAMPLE_SCORECARD, {
    'browser.pageTurnP95Ms': 31.5,
    'panels.orderExactness': 0.96,
  });
  assert.equal(withinTol.passed, true);
  assert.deepEqual(withinTol.ratcheted, {});

  // Exact lower bound for higher_is_better passes without ratcheting.
  const exactBound = evaluateScorecard(SAMPLE_SCORECARD, {
    'panels.orderExactness': 0.96 * (1 - 0.01),
  });
  assert.equal(exactBound.passed, true);
  assert.deepEqual(exactBound.ratcheted, {});
});

test('evaluateScorecard fails on hard limit breach, baseline regression, unknown metric, and non-finite values', () => {
  const res = evaluateScorecard(SAMPLE_SCORECARD, {
    'browser.pageTurnP95Ms': 51,
    'browser.whiteFrames': 1,
    'panels.orderExactness': 0.94,
    'unknown.metric': 1,
    'rust.rssMiB': Number.NaN,
  });
  assert.equal(res.passed, false);
  assert.equal(res.checkedCount, 3);
  assert.deepEqual(
    res.failures.map((f) => [f.metric, f.reason]),
    [
      ['browser.pageTurnP95Ms', 'hard_limit_breached'],
      ['browser.whiteFrames', 'hard_limit_breached'],
      ['panels.orderExactness', 'hard_limit_breached'],
      ['unknown.metric', 'unknown_metric'],
      ['rust.rssMiB', 'invalid_value'],
    ],
  );

  // Baseline regression even while still under hardLimit must fail!
  const regressed = evaluateScorecard(SAMPLE_SCORECARD, {
    'browser.pageTurnP95Ms': 35,
    'panels.orderExactness': 0.95,
  });
  assert.equal(regressed.passed, false);
  assert.deepEqual(
    regressed.failures.map((f) => [f.metric, f.reason]),
    [
      ['browser.pageTurnP95Ms', 'baseline_regressed'],
      ['panels.orderExactness', 'baseline_regressed'],
    ],
  );

  // Non-zero count baseline has strictly 0% tolerance (not 5%).
  const countCard: Scorecard = {
    schemaVersion: 1,
    updatedAt: '2026-12-26T00:00:00Z',
    note: 'count-base',
    metrics: {
      'browser.seams': {
        direction: 'lower_is_better',
        hardLimit: 100,
        baseline: 50,
        unit: 'count',
        description: 'Seams',
      },
    },
  };
  const regressedCount = evaluateScorecard(countCard, { 'browser.seams': 51 });
  assert.equal(regressedCount.passed, false);
  assert.equal(regressedCount.failures[0]?.reason, 'baseline_regressed');
  assert.equal(regressedCount.failures[0]?.limit, 50);

  // Negative durations/counts and null values are invalid, never passing a lower_is_better gate.
  const invalid = evaluateScorecard(SAMPLE_SCORECARD, {
    'browser.pageTurnP95Ms': -0.01,
    'browser.whiteFrames': -1,
    'rust.rssMiB': null as unknown as number,
  });
  assert.equal(invalid.passed, false);
  assert.equal(invalid.checkedCount, 0);
  assert.deepEqual(
    invalid.failures.map((f) => [f.metric, f.reason]),
    [
      ['browser.pageTurnP95Ms', 'invalid_value'],
      ['browser.whiteFrames', 'invalid_value'],
      ['rust.rssMiB', 'invalid_value'],
    ],
  );
});
