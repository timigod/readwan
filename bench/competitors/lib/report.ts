import { median } from './metrics.ts';

/** A number, or the reason there is none. A missing measurement is never written as a zero. */
export type Measured = { value: number } | { value: null; reason: string };

export const METRICS = [
  { key: 'ttfpMs', label: 'First page (ms)', digits: 0 },
  { key: 'cls', label: 'Layout shift', digits: 3 },
  { key: 'whiteFlashFrames', label: 'White flash frames', digits: 0 },
  { key: 'blankTileShare', label: 'Blank while scrolling (%)', digits: 1, scale: 100 },
  { key: 'peakRssMiB', label: 'Peak browser memory (MiB)', digits: 0 },
] as const;
export type MetricKey = (typeof METRICS)[number]['key'];
export type Metrics = Record<MetricKey, Measured>;

export interface Run {
  target: string;
  version: string;
  browser: string;
  viewport: string;
  metrics: Metrics;
}

export interface Report {
  schemaVersion: 1;
  generatedAt: string;
  profile: string;
  host: { platform: string; cpus: number; loadAverage: number };
  runs: Run[];
}

/** Median of the repeats that produced a number; if none did, the first reason. */
export function combine(repeats: readonly Metrics[]): Metrics {
  return Object.fromEntries(
    METRICS.map(({ key }) => {
      const values = repeats.flatMap((m) => (m[key].value === null ? [] : [m[key].value]));
      return [key, values.length ? { value: median(values) } : repeats[0]![key]];
    }),
  ) as Metrics;
}

export function toMarkdown(report: Report): string {
  const notes: string[] = [];
  const rows = report.runs.map((run) => {
    const cells = METRICS.map((metric) => {
      const measured = run.metrics[metric.key];
      if (measured.value !== null) return (measured.value * ('scale' in metric ? metric.scale : 1)).toFixed(metric.digits);
      if (!notes.includes(measured.reason)) notes.push(measured.reason);
      return `n/a (${notes.indexOf(measured.reason) + 1})`;
    });
    return `| ${[`${run.target} ${run.version}`, run.browser, run.viewport, ...cells].join(' | ')} |`;
  });
  const { host } = report;
  return [
    '# Web reader comparison',
    '',
    `Profile \`${report.profile}\`, ${report.generatedAt}, ${host.platform}, ${host.cpus} CPUs, load ${host.loadAverage.toFixed(1)}.`,
    ...(report.profile === 'full' && host.loadAverage < host.cpus / 2 ? [] : ['', '**Not for publication:** needs the `full` profile on a quiet machine.']),
    '',
    `| Reader | Browser | Viewport | ${METRICS.map((m) => m.label).join(' | ')} |`,
    `| --- | --- | --- |${' ---: |'.repeat(METRICS.length)}`,
    ...rows,
    '',
    'Lower is better in every column.',
    ...notes.map((note, i) => `${i ? '' : '\n'}${i + 1}. ${note}`),
    '',
  ].join('\n');
}
