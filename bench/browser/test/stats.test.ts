import assert from 'node:assert/strict';
import test from 'node:test';
import { frameStats, machineCoped, mergeTrials, percentile, type Control } from '../lib/stats.ts';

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

const limits = {
  'browser.missedFrameRatio': 0.02,
  'browser.frameIntervalP95Ratio': 1.1,
  'browser.inputToVisibleP95Ms': 50,
  m: 50,
  n: 50,
};
const good: Control = { missedFrameRatio: 0.02, frameIntervalP95Ratio: 1.1, latencyP95: 50 };
const slow: Control = { ...good, latencyP95: 51 };
const trial = (value: number, controls: Control[], metric = 'm') => ({ metric, cell: 'c', value, controls });

test('the machine coped only if a plain page met every limit', () => {
  assert.equal(machineCoped(good, limits), true);
  assert.equal(machineCoped({ ...good, missedFrameRatio: 0.021 }, limits), false);
  assert.equal(machineCoped({ ...good, frameIntervalP95Ratio: 1.11 }, limits), false);
  assert.equal(machineCoped(slow, limits), false);
});

test('merging keeps the worst counted value, and reports metrics nobody could measure', () => {
  const bad = trial(90, [good, slow]);
  const lost = trial(1, [slow, good], 'n');
  const merged = mergeTrials([trial(20, [good]), trial(30, [good, good]), trial(25, []), bad, lost, lost], limits);
  assert.deepEqual(merged, { report: { m: 30 }, excluded: [bad, lost, lost], unmeasured: ['n'] });
});

test('an over-limit result with good controls is kept, not excused', () => {
  assert.deepEqual(mergeTrials([trial(80, [good, good])], limits).report, { m: 80 });
});

test('a metric the scorecard does not know is an error', () => {
  assert.throws(() => mergeTrials([trial(1, [], 'typo')], limits), /No limit for typo/);
});
