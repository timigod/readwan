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

/** What the same input gave on a page without the reader. */
export interface Control extends FrameStats {
  latencyP95: number;
}

export type Limits = Readonly<Record<string, number>>;

/** Whether the machine kept up: a plain page held its frame rate and answered input within the scorecard's limits. */
export function machineCoped(control: Control, limits: Limits): boolean {
  const within = (value: number, metric: string) => value <= (limits[metric] as number);
  return (
    within(control.missedFrameRatio, 'browser.missedFrameRatio') &&
    within(control.frameIntervalP95Ratio, 'browser.frameIntervalP95Ratio') &&
    within(control.latencyP95, 'browser.inputToVisibleP95Ms')
  );
}

/** One measured value, with controls from just before and after it if it is a timing. */
export interface Trial {
  metric: string;
  cell: string;
  value: number;
  controls: Control[];
}

export interface Merged {
  /** Worst counted value of each metric: what the gate checks. */
  report: Record<string, number>;
  excluded: Trial[];
  /** Metrics that were tried but have no counted value at all. */
  unmeasured: string[];
}

/**
 * A timing counts only if the machine coped in every control around it. The reader's own value plays no part in the
 * decision, so a bad result can never be excused by it.
 */
export function mergeTrials(trials: readonly Trial[], limits: Limits): Merged {
  const report: Record<string, number> = {};
  const excluded: Trial[] = [];
  for (const trial of trials) {
    if (limits[trial.metric] === undefined) throw new Error(`No limit for ${trial.metric}`);
    if (!trial.controls.every((c) => machineCoped(c, limits))) excluded.push(trial);
    else report[trial.metric] = Math.max(report[trial.metric] ?? -Infinity, trial.value);
  }
  const unmeasured = [...new Set(excluded.map((t) => t.metric))].filter((m) => !(m in report));
  return { report, excluded, unmeasured };
}
