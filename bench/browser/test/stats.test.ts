import assert from 'node:assert/strict';
import test from 'node:test';
import { frameStats, isAdmissible, mergeTrials, percentile } from '../lib/stats.ts';

test('percentile takes the nearest rank and leaves its input alone', () => {
  const values = [5, 1, 4, 2, 3, 10, 6, 7, 9, 8];
  assert.equal(percentile(values, 0.95), 10);
  assert.equal(percentile(values, 0.5), 5);
  assert.equal(percentile(values, 0), 1);
  assert.equal(values[0], 5);
  assert.throws(() => percentile([], 0.5), /No samples/);
});

test('frame stats count every refresh that went by without a frame', () => {
  // 100 ms at 10 ms a refresh: 7 frames shown, one of them 4 refreshes long.
  const s = frameStats([10, 10, 10, 10, 10, 10, 40], 10);
  assert.equal(s.missedFrameRatio, 0.3);
  assert.equal(s.frameIntervalP95Ratio, 4);
  assert.equal(frameStats([2, 10], 10).missedFrameRatio, 0, 'an early frame is not a negative miss');
});

const trial = (value: number, controls: number[], metric = 'm') => ({ metric, cell: 'c', value, controls });

test('a trial counts only if every control met the limit', () => {
  assert.equal(isAdmissible(trial(999, [50, 50]), 50), true);
  assert.equal(isAdmissible(trial(1, [50, 51]), 50), false);
  assert.equal(isAdmissible(trial(1, []), 50), true);
});

test('merging keeps the worst counted value, and reports metrics nobody could measure', () => {
  const bad = trial(9, [60]);
  const lost = trial(1, [60], 'n');
  const merged = mergeTrials([trial(20, [1]), trial(30, [1]), trial(25, [1]), bad, lost, lost], { m: 50, n: 50 });
  assert.deepEqual(merged, { report: { m: 30 }, excluded: [bad, lost, lost], unmeasured: ['n'] });
});

test('an over-limit result with good controls is kept, not excused', () => {
  assert.deepEqual(mergeTrials([trial(80, [10, 10])], { m: 50 }).report, { m: 80 });
});

test('a metric the scorecard does not know is an error', () => {
  assert.throws(() => mergeTrials([trial(1, [], 'typo')], { m: 50 }), /No limit for typo/);
});
