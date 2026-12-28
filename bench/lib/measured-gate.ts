import { evaluateScorecard, type MetricFailure, type MetricSpec, type Scorecard } from '../../packages/core/scorecard.ts';

/** Where a baseline came from, so that nobody has to guess whether a number is real. */
export interface Provenance {
  environment: string;
  commit: string;
  date: string;
  command: string;
  note?: string;
}

export interface MeasuredSpec extends MetricSpec {
  measured?: Provenance;
}

export interface MeasuredScorecard extends Scorecard {
  metrics: Record<string, MeasuredSpec>;
}

/** What a run measured. `environment` is null when the report does not say where it ran. */
export interface Report {
  environment: string | null;
  metrics: Record<string, unknown>;
}

export interface MeasuredResult {
  passed: boolean;
  checkedCount: number;
  failures: MetricFailure[];
  /** Required, and absent or without a number. */
  missing: string[];
  /** Held to the hard limit only: the baseline was measured on another kind of machine. */
  limitOnly: string[];
  /** Metrics of the scorecard this report says nothing about. */
  notMeasured: string[];
  ratcheted: Record<string, number>;
}

/** Units that say as much about the machine as about Readwan. */
const MACHINE_UNITS: ReadonlySet<string> = new Set(['ms', 'MiB', 'x_refresh']);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** A report is either a plain object of metrics, or an envelope that also names its environment. */
export function readReport(raw: unknown): Report {
  if (!isRecord(raw)) {
    return { environment: null, metrics: {} };
  }
  if (!isRecord(raw.metrics)) {
    return { environment: null, metrics: raw };
  }
  return { environment: typeof raw.environment === 'string' ? raw.environment : null, metrics: raw.metrics };
}

/** `all` is every metric on the scorecard. A name that is not on it is a mistake, and so is an empty list. */
export function requiredMetrics(list: string, known: readonly string[]): string[] {
  if (list.trim() === 'all') {
    return [...known];
  }
  const names = [...new Set(list.split(',').map((name) => name.trim()).filter((name) => name !== ''))];
  if (names.length === 0) {
    throw new Error('--require needs a list of metrics, or all');
  }
  const unknown = names.filter((name) => !known.includes(name));
  if (unknown.length > 0) {
    throw new Error(`Not on the scorecard: ${unknown.join(', ')}`);
  }
  return names;
}

/** Puts partial reports together. Where two measured the same thing, the worse one counts, and no number is worst of all. */
export function mergeReports(scorecard: Scorecard, reports: readonly Record<string, unknown>[]): Record<string, unknown> {
  const merged: Record<string, unknown> = {};
  for (const report of reports) {
    for (const [name, value] of Object.entries(report)) {
      const other = merged[name];
      if (!(name in merged)) {
        merged[name] = value;
      } else if (typeof value !== 'number' || typeof other !== 'number') {
        merged[name] = null;
      } else {
        merged[name] = scorecard.metrics[name]?.direction === 'higher_is_better' ? Math.min(value, other) : Math.max(value, other);
      }
    }
  }
  return merged;
}

export function gateReport(scorecard: MeasuredScorecard, report: Report, required: readonly string[]): MeasuredResult {
  const { environment, metrics } = report;
  const missing = required.filter((name) => !Number.isFinite(metrics[name]));

  const limitOnly: string[] = [];
  const specs: Record<string, MeasuredSpec> = {};
  for (const [name, spec] of Object.entries(scorecard.metrics)) {
    const elsewhere =
      name in metrics &&
      spec.baseline !== null &&
      MACHINE_UNITS.has(spec.unit) &&
      environment !== null &&
      environment !== spec.measured?.environment;
    if (elsewhere) {
      limitOnly.push(name);
    }
    specs[name] = elsewhere ? { ...spec, baseline: null } : spec;
  }

  const result = evaluateScorecard({ ...scorecard, metrics: specs }, metrics as Record<string, number>);
  // A better number from another kind of machine is not an improvement.
  const ratcheted = Object.fromEntries(Object.entries(result.ratcheted).filter(([name]) => !limitOnly.includes(name)));
  return {
    passed: result.passed && missing.length === 0 && result.checkedCount > 0,
    checkedCount: result.checkedCount,
    failures: result.failures,
    missing,
    limitOnly,
    notMeasured: Object.keys(scorecard.metrics).filter((name) => !(name in metrics)),
    ratcheted,
  };
}
