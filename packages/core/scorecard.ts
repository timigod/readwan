export type MetricDirection = 'lower_is_better' | 'higher_is_better';

export interface MetricSpec {
  direction: MetricDirection;
  hardLimit: number;
  baseline: number | null;
  unit: string;
  description: string;
  toleranceRatio?: number;
}

export interface Scorecard {
  schemaVersion: 1;
  updatedAt: string;
  note: string;
  metrics: Record<string, MetricSpec>;
}

export interface MetricFailure {
  metric: string;
  actual: number;
  reason: 'hard_limit_breached' | 'baseline_regressed' | 'unknown_metric' | 'invalid_value';
  limit: number | null;
}

export interface GateResult {
  passed: boolean;
  checkedCount: number;
  failures: MetricFailure[];
  ratcheted: Record<string, number>;
}

function breachesHardLimit(spec: MetricSpec, actual: number): boolean {
  if (spec.direction === 'lower_is_better') {
    return actual > spec.hardLimit;
  }
  return actual < spec.hardLimit;
}

function regressesFromBaseline(spec: MetricSpec, actual: number): { regressed: boolean; limit: number } {
  const base = spec.baseline as number;
  const tolerance = spec.toleranceRatio ?? (spec.unit === 'count' ? 0 : 0.05);
  if (spec.direction === 'lower_is_better') {
    const allowed = base * (1 + tolerance);
    return { regressed: actual > allowed, limit: allowed };
  }
  const allowed = base * (1 - tolerance);
  return { regressed: actual < allowed, limit: allowed };
}

function improvesBaseline(spec: MetricSpec, actual: number): boolean {
  if (spec.baseline === null) {
    return true;
  }
  if (spec.direction === 'lower_is_better') {
    return actual < spec.baseline;
  }
  return actual > spec.baseline;
}

export function evaluateScorecard(
  scorecard: Scorecard,
  measurements: Record<string, number>,
): GateResult {
  const failures: MetricFailure[] = [];
  const ratcheted: Record<string, number> = {};
  let checkedCount = 0;

  for (const [metric, actual] of Object.entries(measurements)) {
    const spec = scorecard.metrics[metric];
    if (!spec) {
      failures.push({ metric, actual, reason: 'unknown_metric', limit: null });
      continue;
    }
    if (!Number.isFinite(actual) || actual < 0) {
      failures.push({ metric, actual, reason: 'invalid_value', limit: spec.hardLimit });
      continue;
    }

    checkedCount += 1;

    if (breachesHardLimit(spec, actual)) {
      failures.push({ metric, actual, reason: 'hard_limit_breached', limit: spec.hardLimit });
      continue;
    }

    if (spec.baseline !== null) {
      const check = regressesFromBaseline(spec, actual);
      if (check.regressed) {
        failures.push({ metric, actual, reason: 'baseline_regressed', limit: check.limit });
        continue;
      }
    }

    if (improvesBaseline(spec, actual)) {
      ratcheted[metric] = actual;
    }
  }

  return {
    passed: failures.length === 0,
    checkedCount,
    failures,
    ratcheted,
  };
}
