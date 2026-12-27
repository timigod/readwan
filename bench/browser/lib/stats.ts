export function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) throw new Error('No samples to take a percentile of');
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)] as number;
}

export interface FrameStats {
  missedFrameRatio: number;
  frameIntervalP95Ratio: number;
}

/** Refreshes that passed without a frame, as a share of all refreshes, and p95 frame time in refreshes. */
export function frameStats(intervals: readonly number[], refreshMs: number): FrameStats {
  const refreshes = intervals.map((ms) => Math.max(1, Math.round(ms / refreshMs)));
  const total = refreshes.reduce((a, b) => a + b, 0);
  return {
    missedFrameRatio: (total - intervals.length) / total,
    frameIntervalP95Ratio: percentile(intervals, 0.95) / refreshMs,
  };
}

/** One measured value with the same measurement made, before and after, on a page without the engine. */
export interface Trial {
  metric: string;
  cell: string;
  value: number;
  controls: number[];
}

/**
 * A trial counts only if the machine itself can meet the limit: every control must pass.
 * The engine's own value plays no part in the decision, so a bad result can never be excused by it.
 */
export function isAdmissible(trial: Trial, hardLimit: number): boolean {
  return trial.controls.every((c) => c <= hardLimit);
}

export interface Merged {
  /** Worst admissible value of each metric: what the gate checks. */
  report: Record<string, number>;
  excluded: Trial[];
  /** Metrics that were tried but have no admissible value at all. */
  unmeasured: string[];
}

export function mergeTrials(trials: readonly Trial[], limits: Readonly<Record<string, number>>): Merged {
  const report: Record<string, number> = {};
  const excluded: Trial[] = [];
  for (const trial of trials) {
    const limit = limits[trial.metric];
    if (limit === undefined) throw new Error(`No limit for ${trial.metric}`);
    if (!isAdmissible(trial, limit)) excluded.push(trial);
    else report[trial.metric] = Math.max(report[trial.metric] ?? -Infinity, trial.value);
  }
  const unmeasured = [...new Set(excluded.map((t) => t.metric))].filter((m) => !(m in report));
  return { report, excluded, unmeasured };
}
