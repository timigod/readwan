import test from 'node:test';
import assert from 'node:assert/strict';
import {
  gateReport,
  mergeReports,
  readReport,
  requiredMetrics,
  type MeasuredScorecard,
  type MeasuredSpec,
} from '../lib/measured-gate.ts';

const measured = { environment: 'here', commit: 'abc', date: '2026-12-28', command: 'bench' };
const spec = (unit: string, hardLimit: number, baseline: number | null, more: Partial<MeasuredSpec> = {}): MeasuredSpec => ({
  direction: 'lower_is_better',
  hardLimit,
  baseline,
  unit,
  description: unit,
  ...(baseline === null ? {} : { measured }),
  ...more,
});
const scorecard = (metrics: Record<string, MeasuredSpec>): MeasuredScorecard => ({ schemaVersion: 1, updatedAt: '', note: '', metrics });
const card = scorecard({
  turn: spec('ms', 50, 10),
  memory: spec('MiB', 96, 40),
  frame: spec('x_refresh', 2, 1),
  leaks: spec('count', 3, 0),
  exact: spec('ratio', 0.5, 0.9, { direction: 'higher_is_better' }),
  resume: spec('ms', 150, null),
});

test('a report is a plain object of metrics, or an envelope that says where it ran', () => {
  assert.deepEqual(readReport({ turn: 4 }), { environment: null, metrics: { turn: 4 } });
  assert.deepEqual(readReport({ environment: 'there', metrics: { turn: 4 } }), { environment: 'there', metrics: { turn: 4 } });
  assert.deepEqual(readReport({ metrics: { turn: 4 } }), { environment: null, metrics: { turn: 4 } });
  assert.deepEqual(readReport({ environment: 7, metrics: {} }), { environment: null, metrics: {} });
  for (const nothing of [null, 'text', [1], undefined]) assert.deepEqual(readReport(nothing), { environment: null, metrics: {} });
  // `metrics` that is not an object of them is a metric of that name, which no scorecard knows.
  assert.deepEqual(readReport({ metrics: [1] }), { environment: null, metrics: { metrics: [1] } });
});

test('--require takes all, or names that are on the scorecard', () => {
  const known = Object.keys(card.metrics);
  assert.deepEqual(requiredMetrics('all', known), known);
  assert.deepEqual(requiredMetrics(' all ', known), known);
  assert.deepEqual(requiredMetrics('turn, leaks,,turn', known), ['turn', 'leaks']);
  for (const empty of ['', ' , ']) assert.throws(() => requiredMetrics(empty, known), { message: '--require needs a list of metrics, or all' });
  assert.throws(() => requiredMetrics('turn,trun,laeks', known), { message: 'Not on the scorecard: trun, laeks' });
});

test('a required metric that is absent, null or not a number fails, whatever else holds', () => {
  for (const metrics of [{ leaks: 0 }, { leaks: 0, turn: null }, { leaks: 0, turn: '9' }, { leaks: 0, turn: Number.NaN }]) {
    const result = gateReport(card, { environment: 'here', metrics }, ['turn', 'leaks']);
    assert.equal(result.passed, false, JSON.stringify(metrics));
    assert.deepEqual(result.missing, ['turn']);
  }
  const whole = gateReport(card, { environment: 'here', metrics: { leaks: 0, turn: 9 } }, ['turn', 'leaks']);
  assert.equal(whole.passed, true);
  assert.deepEqual(whole.missing, []);
  assert.equal(whole.checkedCount, 2);
  assert.deepEqual(whole.notMeasured, ['memory', 'frame', 'exact', 'resume']);
});

test('null fails even when nobody asked for it, and so does a report with nothing in it', () => {
  const result = gateReport(card, { environment: 'here', metrics: { turn: null, leaks: 0 } }, []);
  assert.equal(result.passed, false);
  assert.deepEqual(result.failures.map(({ metric, reason }) => [metric, reason]), [['turn', 'invalid_value']]);
  const empty = gateReport(card, { environment: 'here', metrics: {} }, []);
  assert.equal(empty.passed, false);
  assert.equal(empty.checkedCount, 0);
});

test('time and memory are held to a baseline only on the machine it was measured on', () => {
  const slower = { turn: 20, memory: 80, frame: 1.5 };
  const here = gateReport(card, { environment: 'here', metrics: slower }, []);
  assert.deepEqual(here.failures.map(({ metric, reason }) => [metric, reason]), [['turn', 'baseline_regressed'], ['memory', 'baseline_regressed'], ['frame', 'baseline_regressed']]);
  assert.deepEqual(here.limitOnly, []);
  const there = gateReport(card, { environment: 'there', metrics: slower }, []);
  assert.equal(there.passed, true);
  assert.deepEqual(there.limitOnly, ['turn', 'memory', 'frame']);
  // A report that does not say where it ran gets no such allowance.
  assert.equal(gateReport(card, { environment: null, metrics: slower }, []).failures.length, 3);
  // The hard limit holds everywhere.
  assert.deepEqual(gateReport(card, { environment: 'there', metrics: { turn: 51 } }, []).failures.map(({ reason }) => reason), ['hard_limit_breached']);
});

test('counts and shares are held to their baseline on every machine', () => {
  const worse = gateReport(card, { environment: 'there', metrics: { leaks: 1, exact: 0.6 } }, []);
  assert.deepEqual(worse.failures.map(({ metric, reason }) => [metric, reason]), [['leaks', 'baseline_regressed'], ['exact', 'baseline_regressed']]);
  assert.deepEqual(worse.limitOnly, []);
});

test('a baseline without a source is not compared with a named machine', () => {
  const { measured: _, ...unsourced } = spec('ms', 50, 10);
  const bare = scorecard({ turn: unsourced });
  assert.deepEqual(gateReport(bare, { environment: 'here', metrics: { turn: 20 } }, []).limitOnly, ['turn']);
});

test('only a better number from the same machine, or a first one, moves a baseline', () => {
  const better = { turn: 5, leaks: 0, exact: 0.95, resume: 60 };
  assert.deepEqual(gateReport(card, { environment: 'here', metrics: better }, []).ratcheted, { turn: 5, exact: 0.95, resume: 60 });
  assert.deepEqual(gateReport(card, { environment: 'there', metrics: better }, []).ratcheted, { exact: 0.95, resume: 60 });
  // The scorecard that was passed in stays as it was.
  assert.equal(card.metrics.turn!.baseline, 10);
});

test('partial reports are put together by their worst value', () => {
  assert.deepEqual(mergeReports(card, [{ leaks: 0, exact: 0.9 }, { leaks: 2, exact: 0.95, turn: 3 }, { leaks: 1 }]), { leaks: 2, exact: 0.9, turn: 3 });
  assert.deepEqual(mergeReports(card, [{ leaks: 0 }, { leaks: null }]), { leaks: null });
  assert.deepEqual(mergeReports(card, [{ leaks: null }, { leaks: 0 }]), { leaks: null });
  assert.deepEqual(mergeReports(card, [{ unheard: 4 }, { unheard: 6 }]), { unheard: 6 });
  assert.deepEqual(mergeReports(card, []), {});
});
