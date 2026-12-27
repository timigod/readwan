import test from 'node:test';
import assert from 'node:assert/strict';
import { combine, toMarkdown } from './lib/report.ts';
import type { Metrics, Report } from './lib/report.ts';

const metrics = (ttfpMs: number): Metrics => ({
  ttfpMs: { value: ttfpMs },
  cls: { value: null, reason: 'this browser does not report layout shift' },
  whiteFlashFrames: { value: 0 },
  blankTileShare: { value: 0.125 },
  peakRssMiB: { value: 512.4 },
});
const report = (over: Partial<Report> = {}): Report => ({
  schemaVersion: 1,
  generatedAt: '2026-12-27T00:00:00.000Z',
  profile: 'full',
  host: { platform: 'linux x64', cpus: 16, loadAverage: 1 },
  runs: [{ target: 'mock', version: '1', browser: 'webkit', viewport: '390x844', metrics: metrics(120) }],
  ...over,
});

test('repeats combine to the median, and a gap stays a gap', () => {
  const combined = combine([metrics(300), metrics(100), metrics(200)]);
  assert.deepEqual(combined.ttfpMs, { value: 200 });
  assert.deepEqual(combined.cls, { value: null, reason: 'this browser does not report layout shift' });
  assert.deepEqual(combine([{ ...metrics(1), ttfpMs: { value: null, reason: 'x' } }, metrics(50)]).ttfpMs, { value: 50 });
});

test('the table shows units, and explains every missing number', () => {
  const text = toMarkdown(report());
  assert.match(text, /\| mock 1 \| webkit \| 390x844 \| 120 \| n\/a \(1\) \| 0 \| 12\.5 \| 512 \|/);
  assert.match(text, /\n1\. this browser does not report layout shift\n/);
});

test('the whole report reads as written, with each reason listed once', () => {
  const noEpub = { ...metrics(80), whiteFlashFrames: { value: null, reason: 'the reader does not open epub files' } };
  const run = report().runs[0]!;
  const text = toMarkdown(report({ profile: 'smoke', runs: [run, { ...run, target: 'other', metrics: noEpub }] }));
  assert.equal(text, `# Web reader comparison

Profile \`smoke\`, 2026-12-27T00:00:00.000Z, linux x64, 16 CPUs, load 1.0.

**Not for publication:** needs the \`full\` profile on a quiet machine.

| Reader | Browser | Viewport | First page (ms) | Layout shift | White flash frames | Blank while scrolling (%) | Peak browser memory (MiB) |
| --- | --- | --- | ---: | ---: | ---: | ---: | ---: |
| mock 1 | webkit | 390x844 | 120 | n/a (1) | 0 | 12.5 | 512 |
| other 1 | webkit | 390x844 | 80 | n/a (1) | n/a (2) | 12.5 | 512 |

Lower is better in every column.

1. this browser does not report layout shift
2. the reader does not open epub files
`);
});

test('only a full run on a quiet machine is publishable', () => {
  assert.match(toMarkdown(report()), /load 1\.0\.\n\n\| Reader/, 'nothing between the run details and the table');
  assert.match(toMarkdown(report({ profile: 'smoke' })), /Not for publication/);
  assert.match(toMarkdown(report({ host: { platform: 'linux x64', cpus: 16, loadAverage: 8 } })), /Not for publication/);
});
