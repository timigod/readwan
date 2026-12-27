import { resolveFitPolicy } from '../../../../../packages/core/interaction-contract.ts';
import type { FixtureManifest, FixturePage } from '../fixtures/spec.ts';
import { openBackend } from '../gpu/backend.ts';
import type { Backend, BackendKind, Draw } from '../gpu/types.ts';
import { budgetFor } from '../rules/residency.ts';
import {
  anchorAt,
  layoutStrip,
  scrollForAnchor,
  stripPriority,
  visibleRange,
  type StripAnchor,
  type StripLayout,
} from '../rules/strip-layout.ts';
import { eventNow, type Probe } from './probe.ts';
import { ResidentSet } from './resident-set.ts';
import type { StripOptions } from './strip.ts';

const AHEAD = 6;
const FLING_DECAY_PER_SECOND = 3;

/**
 * Benchmark comparison only, not a reader to ship: the same webtoon drawn into one viewport canvas, with
 * scrolling and momentum done by hand. Same decoder, budget and slice boundaries as StripReader.
 */
export class StripCanvasReader {
  readonly #host: HTMLElement;
  readonly #manifest: FixtureManifest;
  readonly #options: StripOptions;
  readonly #probe: Probe;
  readonly #events = new AbortController();
  #resizes: ResizeObserver | undefined;
  #canvas!: HTMLCanvasElement;
  #backend!: Backend;
  #images!: ResidentSet<unknown>;
  #layout!: StripLayout;
  #size = '';
  #heightPx = 0;
  #topPx = 0;
  #velocity = 0;
  #travel: 'down' | 'up' = 'down';
  #anchor: StripAnchor;
  #inputTime: number | null = null;
  #frame = 0;
  #last = 0;
  #disposed = false;

  static async open(
    host: HTMLElement,
    manifest: FixtureManifest,
    options: StripOptions & { backend: BackendKind | 'auto' },
    probe: Probe,
  ): Promise<StripCanvasReader> {
    const reader = new StripCanvasReader(host, manifest, options, probe);
    const { canvas, backend } = await openBackend(options.backend, new Set(), () => {});
    reader.#attach(canvas, backend);
    return reader;
  }

  private constructor(host: HTMLElement, manifest: FixtureManifest, options: StripOptions, probe: Probe) {
    this.#host = host;
    this.#manifest = manifest;
    this.#options = options;
    this.#probe = probe;
    this.#anchor = { index: options.startPage, fraction: 0 };
  }

  get anchor(): StripAnchor {
    return this.#anchor;
  }

  get layout(): StripLayout {
    return this.#layout;
  }

  get settled(): boolean {
    return this.#frame === 0 && this.#images.settled;
  }

  /** Offset in CSS pixels, to match the native scroller's scrollTop. */
  get scrollTop(): number {
    return this.#topPx / this.#layout.dpr;
  }

  set scrollTop(css: number) {
    this.#velocity = 0;
    this.#move(css * this.#layout.dpr - this.#topPx);
  }

  #attach(canvas: HTMLCanvasElement, backend: Backend): void {
    this.#canvas = canvas;
    this.#backend = backend;
    this.#probe.backend = backend.kind;
    canvas.className = 'paged';
    this.#host.append(canvas);
    this.#images = new ResidentSet(
      budgetFor(this.#options.device),
      this.#probe,
      {
        kind: 'texture',
        sampleEdges: false,
        bleedRows: 0,
        install: (_, bitmap) => backend.upload(bitmap),
        release: (image) => backend.destroy(image),
      },
      () => this.#wake(),
    );
    const { signal } = this.#events;
    canvas.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
        this.#inputTime ??= eventNow(e);
        this.#move(e.deltaY * this.#layout.dpr);
      },
      { signal, passive: false },
    );
    let held: PointerEvent | null = null;
    canvas.addEventListener(
      'pointerdown',
      (e) => {
        held = e;
        this.#velocity = 0;
        canvas.setPointerCapture(e.pointerId);
      },
      { signal },
    );
    canvas.addEventListener(
      'pointermove',
      (e) => {
        if (!held) return;
        const delta = (held.clientY - e.clientY) * this.#layout.dpr;
        const dt = e.timeStamp - held.timeStamp;
        if (dt > 0) this.#velocity = this.#velocity * 0.4 + ((delta / dt) * 1000 * 0.6);
        held = e;
        this.#inputTime ??= eventNow(e);
        this.#move(delta);
      },
      { signal },
    );
    for (const end of ['pointerup', 'pointercancel'] as const) {
      canvas.addEventListener(
        end,
        () => {
          held = null;
          this.#wake();
        },
        { signal },
      );
    }
    this.#resizes = new ResizeObserver(() => this.#relayout());
    this.#resizes.observe(this.#host);
    this.#relayout();
  }

  #relayout(): void {
    const { clientWidth: w, clientHeight: h } = this.#host;
    const dpr = devicePixelRatio;
    const size = `${w}x${h}@${dpr}`;
    if (this.#disposed || size === this.#size) return;
    this.#size = size;
    const width = resolveFitPolicy('webtoon', this.#options.device, w, h).stripWidthPx ?? w;
    this.#layout = layoutStrip(this.#manifest.pages, width, w, dpr);
    this.#heightPx = Math.round(h * dpr);
    this.#backend.resize(Math.round(w * dpr), this.#heightPx);
    this.#topPx = scrollForAnchor(this.#layout.boundaries, this.#anchor, this.#heightPx);
    this.#wake();
  }

  #move(deltaPx: number): void {
    const max = (this.#layout.boundaries.at(-1) as number) - this.#heightPx;
    this.#topPx = Math.min(max, Math.max(0, this.#topPx + deltaPx));
    if (deltaPx !== 0) this.#travel = deltaPx > 0 ? 'down' : 'up';
    this.#wake();
  }

  #wake(): void {
    if (this.#frame || this.#disposed) return;
    this.#last = 0;
    this.#frame = requestAnimationFrame(this.#tick);
  }

  #tick = (now: number): void => {
    const dt = this.#last ? (now - this.#last) / 1000 : 1 / 60;
    this.#last = now;
    this.#frame = 0;
    if (Math.abs(this.#velocity) > 20) {
      this.#velocity *= Math.exp(-FLING_DECAY_PER_SECOND * dt);
      this.#move(this.#velocity * dt);
      this.#last = now;
    }
    this.#draw();
  };

  #draw(): void {
    const started = performance.now();
    const { boundaries, widthPx, leftPx } = this.#layout;
    const { pages } = this.#manifest;
    const top = Math.round(this.#topPx);
    const visible = visibleRange(boundaries, top, this.#heightPx);
    const sliceH = (i: number) => (boundaries[i + 1] as number) - (boundaries[i] as number);
    const key = (i: number) => `${i}@${widthPx}x${sliceH(i)}`;
    this.#images.want(
      stripPriority(visible, pages.length, this.#travel, AHEAD).map((i) => {
        const page = pages[i] as FixturePage;
        return {
          key: key(i),
          url: `/fixtures/${page.file}`,
          sourceW: page.w,
          sourceH: page.h,
          outW: widthPx,
          outH: sliceH(i),
          visible: i >= visible[0] && i <= visible[1],
        };
      }),
    );
    const draws: Draw<unknown>[] = [];
    let blank = false;
    for (let i = visible[0]; i <= visible[1]; i++) {
      const image = this.#images.get(key(i))?.handle;
      if (!image) {
        blank = true;
        continue;
      }
      const dest = { x: leftPx, y: (boundaries[i] as number) - top, w: widthPx, h: sliceH(i) };
      draws.push({ image, dest, source: { x: 0, y: 0, w: 1, h: 1 }, ink: 'normal' });
    }
    this.#backend.draw(draws, [0, 0, 0], false);
    this.#anchor = anchorAt(boundaries, top, this.#heightPx);
    this.#options.onProgress(this.#anchor, (pages[this.#anchor.index] as FixturePage).chapter);
    this.#probe.framesDrawn++;
    this.#probe.drawMs += performance.now() - started;
    if (blank) this.#probe.framesWithBlanks++;
    if (this.#inputTime !== null) this.#probe.presented(this.#probe.inputLatencies, this.#inputTime);
    this.#inputTime = null;
  }

  async dispose(): Promise<void> {
    this.#disposed = true;
    this.#events.abort();
    this.#resizes?.disconnect();
    cancelAnimationFrame(this.#frame);
    this.#frame = 0;
    await this.#images.dispose();
    this.#backend.dispose();
    this.#canvas.remove();
  }
}
