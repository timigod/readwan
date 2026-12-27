# Spike 1: visual reader

Two reading engines and the benchmark that compares them. All pages are drawn by code in `src/fixtures/`, so the
repository holds no artwork.

## Run it

Needs Node 22.18 or newer. From the repository root:

```bash
npm ci
npm ci --prefix web/spikes/visual
npm run dev --prefix web/spikes/visual     # the reader, with a small menu on a centre tap
node bench/browser/spike1-visual.mjs       # the benchmark, then bench/gate.mjs on its report
```

The first run draws 1,013 pages into `.fixture-cache/` (about 10 seconds, 72 MB). The benchmark can be split with
`--only timing|integrity`, `--browser chromium|webkit` and `--viewport phone|ipad|desktop`. Reports go to
`bench/reports/`.

Any option can be set in the address, for example `/?fixture=manga&backend=webgl2&page=10&theme=paper`.

## What is here

| Path | What it does |
| --- | --- |
| `src/rules/` | Pure decisions: spring, camera, gestures, page pairing, strip boundaries, memory planning |
| `src/engine/paged.ts` | Manga, spreads, zoom and Guided View in one canvas the size of the screen |
| `src/engine/strip.ts` | Webtoons: browser scrolling over canvases that exist only near the screen |
| `src/engine/strip-canvas.ts` | The single-canvas webtoon, kept only to compare against |
| `src/engine/resident-set.ts` | Owns every decoded image: what to load, keep and free |
| `src/gpu/` | WebGPU, WebGL2 and 2D drawing behind one interface |
| `semantic-modules.json` | Entries to add to `semantic/mutation.json` when this lands |

## What the spike settled

- **Decode at screen size.** Pages are resized once, in the worker, to the exact pixels they will cover, and drawn 1:1.
  A phone page costs 8 to 10 MiB instead of 15, and there is nothing left for a per-frame Lanczos pass to improve. The
  full-size page is loaded only while zoomed in.
- **Whole-pixel slice boundaries are not enough.** At fractional pixel densities, Chromium and WebKit both place
  canvas edges up to a device pixel off and blend them, which showed as hairlines. Each slice now runs 4 rows under
  the next one.
- **Software GPUs must be refused.** Chromium offers SwiftShader for both WebGPU and WebGL2, even when asked to fail on
  slow GPUs. Plain 2D is several times faster, so `auto` checks for it and falls back.
- **Losing the GPU is normal on phones.** The reader reopens on the next backend down, at the same page.
- **`scrollend` decides when a fling is over.** A timer alone misreads a slow frame as the end of a fling.

## Webtoon: browser scrolling or one canvas

Measured 27 December 2026 on a busy 16-core Linux box without a GPU, in Chromium. Each cell is browser scrolling, then
single canvas.

| | Phone | iPad | Desktop |
| --- | --- | --- | --- |
| Missed frames | 0.0% / 0.0% | 0.0% / 0.0% | 0.2% / 0.0% |
| Input to screen, p95 | 35.8 / 41.0 ms | 37.6 / 48.5 ms | 40.6 / 48.8 ms |
| Chapter boundary, p95 | 16.8 / 16.7 ms | 16.8 / 16.8 ms | 16.8 / 16.8 ms |
| Script per frame | 0.11 / 0.13 ms | 0.20 / 0.17 ms | 0.18 / 0.14 ms |
| Peak image memory | 56.1 / 76.0 MiB | 78.6 / 78.6 MiB | 140.5 / 140.5 MiB |

Both are smooth. Browser scrolling answered input sooner on every screen in this run, and the browser supplies momentum,
pinch and accessibility scrolling, so it is the one to keep. Peak memory depends on what was decoded at the time: in an
earlier run both phone engines peaked at 75.2 MiB.

**WebKit timing is not proven.** On that box a plain WebKit page also missed the limits, on every screen, so no WebKit
timing counts towards the gate. In those uncounted runs browser scrolling was slower than the canvas, so this choice
still needs an iPhone to confirm it.

## How the benchmark stays honest

- Leaks are counted from the browser's own objects (a closed `ImageBitmap` has width 0), not only the app's ledger.
- Seams are found by taking the same picture over two background colours. Any pixel that differs is a gap. A strip
  drawn 1 px short on purpose proves the check can see one.
- Every timing sits between two runs of a control: the same input on a page with no reader. If either control breaks
  the limit, the machine could not have shown a pass, so that value is listed but not counted. The reader's own
  result never affects that choice. If a metric has no countable value at all, the run exits 3.
- Scroll latency comes from Chromium's own trace, input to screen. Everything else uses the page's clock, which counts
  to the frame after the one that drew the result, so it reads up to one frame too high.
- Reader gestures last 5 seconds, about 250 inputs, so p95 does not rest on two or three unlucky ones. With 2 second
  gestures, one earlier full run put iPad native scrolling at 53.9 ms and failed the 50 ms limit. In the trace, most of
  the delay on slow inputs came before the browser's main thread had received them.

## What it cannot tell you

- **Real GPU speed.** On a machine without a GPU, timing runs at 1x pixel density on the 2D backend. WebGPU and WebGL2
  are checked there for correct pictures, memory and leaks, never for speed.
- **WebGPU in Safari.** Playwright's Linux WebKit has none.
- **How an iPhone feels.** Linux WebKit is not iOS Safari. It says nothing about 120 Hz, native momentum, two-finger
  zoom, edge swipes, or when iOS kills a page for using too much memory. Memory here is what the reader asks for;
  the decoder's own scratch memory is an estimate.
- **WebKit heap growth.** WebKit does not report its heap, so that metric is Chromium only.
