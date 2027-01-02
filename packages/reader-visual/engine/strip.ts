import { resolveFitPolicy, resolveGesture, type DeviceClass } from '../../core/interaction-contract.ts';
import type { VisualManifest, VisualPage } from '../manifest.ts';
import { TAP_MAX_MS, TAP_SLOP_PX, inEdgeGutter, tapZone } from '../rules/gestures.ts';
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
import { type PageSource, ResidentSet } from './resident-set.ts';

export interface StripOptions extends PageSource {
  device: DeviceClass;
  startPage: number;
  onProgress(anchor: StripAnchor, chapter: number, fraction?: number, forward?: boolean): void;
  onBackCorner?: (event: PointerEvent) => boolean;
  onToggleChrome(): void;
  /** Benchmark only: false draws every slice 1 px short, to prove the seam detector can see seams. */
  snap?: boolean;
  /** Benchmark only: loud background that shows through any gap. */
  background?: string;
}

const AHEAD = 6;
/**
 * Each slice is drawn this many rows too tall and tucked under the next one. At fractional pixel densities both
 * Chromium and Safari place a canvas edge up to a device pixel off, and blend it; whole-pixel boundaries alone leave
 * hairlines. One pixel of error at each end, one blended row and one solid row make four.
 */
const BLEED_ROWS = 4;
/** Without scrollend events (Safari before 26.2), scrolling counts as over after this long without movement. */
const SCROLL_QUIET_MS = 150;
/** The touch that stops a fling can arrive just after the scrollend it caused. */
const FLING_GRACE_MS = 100;
const SCROLL_STUCK_MS = 1000;
const HAS_SCROLL_END = 'onscrollend' in window;

/** Webtoons: the browser's own scrolling over a full-height column that only holds canvases near the viewport. */
export class StripReader {
  readonly #manifest: VisualManifest;
  readonly #options: StripOptions;
  readonly #probe: Probe;
  readonly #scroller = document.createElement('div');
  readonly #column = document.createElement('div');
  /** The space beside the strip: the layer showing now, then the spare. */
  #sides: [HTMLElement, HTMLElement] = [document.createElement('div'), document.createElement('div')];
  readonly #events = new AbortController();
  readonly #resizes: ResizeObserver;
  readonly #images: ResidentSet<HTMLCanvasElement>;
  readonly #mounted = new Map<number, HTMLElement>();
  #layout!: StripLayout;
  #size = '';
  #viewportPx = 0;
  #anchor: StripAnchor;
  #travel: 'down' | 'up' = 'down';
  #lastTop = 0;
  #scrolling = false;
  #lastMoveTime = -Infinity;
  #scrollEndTime = -Infinity;
  #sideColour = '';
  #wheelTime: number | null = null;
  #blank = true;
  #frame = 0;
  #resizePending = false;
  #disposed = false;

  constructor(host: HTMLElement, manifest: VisualManifest, options: StripOptions, probe: Probe) {
    this.#manifest = manifest;
    this.#options = options;
    this.#probe = probe;
    this.#anchor = { index: options.startPage, fraction: 0 };
    probe.backend = 'native-scroll';
    this.#scroller.className = 'strip';
    this.#scroller.tabIndex = 0;
    if (options.background) this.#scroller.style.background = options.background;
    this.#column.className = 'column';
    this.#scroller.append(this.#column);
    for (const side of this.#sides) side.className = 'side';
    host.append(...this.#sides, this.#scroller);
    this.#images = new ResidentSet(
      budgetFor(options.device),
      probe,
      {
        kind: 'canvas',
        sampleEdges: true,
        bleedRows: BLEED_ROWS,
        install: (want, bitmap) => {
          const canvas = document.createElement('canvas');
          canvas.width = bitmap.width;
          canvas.height = bitmap.height;
          canvas.getContext('bitmaprenderer')?.transferFromImageBitmap(bitmap);
          return canvas;
        },
        release: (canvas) => {
          canvas.remove();
          // Shrinking the canvas frees its pixels now, not whenever it is garbage collected.
          canvas.width = 0;
          canvas.height = 0;
        },
      },
      () => this.#schedule(),
      this.#options,
    );
    this.#listen();
    this.#relayout();
    this.#update();
    this.#resizes = new ResizeObserver(() => {
      if (this.#disposed || this.#sizeNow() === this.#size) return;
      this.#resizePending = true;
      this.#schedule();
    });
    this.#resizes.observe(this.#scroller);
  }

  goTo(position: number | StripAnchor, inset = 0): void {
    const { boundaries, dpr } = this.#layout;
    const travel = Math.max(0, Math.round(boundaries.at(-1)! / dpr) - this.#scroller.clientHeight);
    const top =
      typeof position === 'number'
        ? position * travel
        : (boundaries[position.index]! +
            position.fraction * (boundaries[position.index + 1]! - boundaries[position.index]!)) /
          dpr;
    this.#scroller.scrollTop = Math.min(travel, Math.max(0, top - inset));
    this.#update();
  }

  get anchor(): StripAnchor {
    return this.#anchor;
  }

  get scroller(): HTMLElement {
    return this.#scroller;
  }

  get layout(): StripLayout {
    return this.#layout;
  }

  get settled(): boolean {
    return this.#frame === 0 && this.#images.settled;
  }

  /** True when everything on screen is drawn, whether or not preloading has finished. */
  get complete(): boolean {
    return this.#frame === 0 && !this.#blank;
  }

  #sizeNow = () => `${this.#scroller.clientWidth}x${this.#scroller.clientHeight}@${devicePixelRatio}`;

  #relayout(): void {
    this.#size = this.#sizeNow();
    const { clientWidth: w, clientHeight: h } = this.#scroller;
    const dpr = devicePixelRatio;
    const width = resolveFitPolicy('webtoon', this.#options.device, w, h).stripWidthPx ?? w;
    this.#layout = layoutStrip(this.#manifest.pages, width, w, dpr);
    this.#viewportPx = Math.round(h * dpr);
    const { boundaries, widthPx, leftPx } = this.#layout;
    this.#column.style.width = `${widthPx / dpr}px`;
    this.#column.style.left = `${leftPx / dpr}px`;
    this.#column.style.height = `${(boundaries.at(-1) as number) / dpr}px`;
    for (const el of this.#mounted.values()) el.remove();
    this.#mounted.clear();
    this.#scroller.scrollTop = scrollForAnchor(boundaries, this.#anchor, this.#viewportPx) / dpr;
    this.#lastTop = this.#scroller.scrollTop;
  }

  #listen(): void {
    const { signal } = this.#events;
    const el = this.#scroller;
    el.addEventListener(
      'scroll',
      () => {
        this.#scrolling = true;
        this.#lastMoveTime = performance.now();
        this.#schedule();
      },
      { signal, passive: true },
    );
    el.addEventListener(
      'scrollend',
      () => {
        this.#scrolling = false;
        this.#scrollEndTime = performance.now();
      },
      { signal },
    );
    el.addEventListener(
      'wheel',
      (e) => {
        this.#wheelTime ??= eventNow(e);
      },
      { signal, passive: true },
    );
    let press: { x: number; y: number; t: number; flinging: boolean } | null = null;
    el.addEventListener(
      'pointerdown',
      (e) => {
        press =
          e.isPrimary
            ? { x: e.clientX, y: e.clientY, t: e.timeStamp, flinging: this.#isFlinging() }
            : null;
      },
      { signal },
    );
    // The browser cancels the pointer once it takes over a scroll or pinch, so those never count as taps.
    el.addEventListener('pointercancel', () => (press = null), { signal });
    el.addEventListener(
      'pointerup',
      (e) => {
        const from = press;
        press = null;
        if (!from || e.timeStamp - from.t > TAP_MAX_MS) return;
        if (Math.hypot(e.clientX - from.x, e.clientY - from.y) > TAP_SLOP_PX) return;
        if (this.#options.onBackCorner?.(e) || inEdgeGutter(from.x, el.clientWidth)) return;
        const action = resolveGesture(
          {
            format: 'webtoon',
            mode: 'scroll',
            direction: this.#manifest.direction,
            deviceClass: this.#options.device,
            isZoomed: false,
            isFlinging: from.flinging,
            hasTextSelection: false,
            footnoteOpen: false,
            hasConfidentPanels: false,
          },
          { kind: 'tap', zone: tapZone(e.clientX, el.clientWidth) },
        );
        if (action === 'toggle_chrome') this.#options.onToggleChrome();
      },
      { signal },
    );
  }

  #isFlinging(): boolean {
    const now = performance.now();
    if (!HAS_SCROLL_END) return now - this.#lastMoveTime < SCROLL_QUIET_MS;
    // The time limit keeps one missed scrollend from blocking the menu for good.
    const scrolling = this.#scrolling && now - this.#lastMoveTime < SCROLL_STUCK_MS;
    return scrolling || now - this.#scrollEndTime < FLING_GRACE_MS;
  }

  #schedule(): void {
    if (this.#frame || this.#disposed) return;
    this.#frame = requestAnimationFrame(() => {
      this.#frame = 0;
      if (this.#disposed) return;
      if (this.#resizePending) {
        this.#resizePending = false;
        if (this.#sizeNow() !== this.#size) this.#relayout();
      }
      this.#update();
    });
  }

  #update(): void {
    const started = performance.now();
    const { boundaries, dpr } = this.#layout;
    const { pages } = this.#manifest;
    const top = this.#scroller.scrollTop;
    const forward = top > this.#lastTop;
    if (top !== this.#lastTop) this.#travel = top > this.#lastTop ? 'down' : 'up';
    this.#lastTop = top;
    const topPx = Math.round(top * dpr);
    const visible = visibleRange(boundaries, topPx, this.#viewportPx);
    const near = stripPriority(visible, pages.length, this.#travel, AHEAD);
    this.#images.want(
      near.map((i) => {
        const page = pages[i] as VisualPage;
        return {
          key: this.#key(i),
          url: this.#options.pageUrl?.(page) ?? page.file,
          sourceW: page.w,
          sourceH: page.h,
          outW: this.#layout.widthPx,
          outH: this.#sliceHeight(i),
          visible: i >= visible[0] && i <= visible[1],
        };
      }),
    );
    this.#mount(near);

    this.#anchor = anchorAt(boundaries, topPx, this.#viewportPx);
    this.#paintSides();
    const travel = Math.round(boundaries.at(-1)! / dpr) - Math.round(this.#viewportPx / dpr);
    const fraction = top >= travel - 0.5 ? 1 : Math.max(0, top / travel);
    this.#options.onProgress(
      this.#anchor,
      (pages[this.#anchor.index] as VisualPage).chapter,
      fraction,
      forward,
    );

    this.#probe.framesDrawn++;
    this.#probe.drawMs += performance.now() - started;
    this.#blank = false;
    for (let i = visible[0]; i <= visible[1]; i++) this.#blank ||= !this.#images.get(this.#key(i));
    if (this.#blank) this.#probe.framesWithBlanks++;
    if (this.#wheelTime !== null) this.#probe.presented(this.#probe.inputLatencies, this.#wheelTime);
    this.#wheelTime = null;
  }

  /** Carries the art's edge colour out to the sides. Skipped on phones, where the strip leaves no sides to see. */
  #paintSides(): void {
    const edge = this.#images.get(this.#key(this.#anchor.index))?.edge;
    if (!edge || this.#layout.leftPx <= 0 || this.#options.background) return;
    const colour = `rgb(${edge.join(' ')})`;
    if (colour === this.#sideColour) return;
    this.#sideColour = colour;
    // Two flat layers trade places, so the fade is only a change of opacity and never repaints the page.
    const [shown, spare] = this.#sides;
    spare.style.backgroundColor = colour;
    spare.classList.add('shown');
    shown.classList.remove('shown');
    this.#sides = [spare, shown];
  }

  /** Includes the size, so a rotated or resized strip decodes afresh instead of stretching old pixels. */
  #key(i: number): string {
    return `${i}@${this.#layout.widthPx}x${this.#sliceHeight(i)}`;
  }

  #sliceHeight(i: number): number {
    const { boundaries } = this.#layout;
    return (boundaries[i + 1] as number) - (boundaries[i] as number);
  }

  #mount(near: number[]): void {
    for (const [i, canvas] of this.#mounted) {
      if (near.includes(i) && this.#images.get(this.#key(i))?.handle === canvas) continue;
      canvas.remove();
      this.#mounted.delete(i);
    }
    const { boundaries, dpr, widthPx } = this.#layout;
    for (const i of near) {
      const canvas = this.#images.get(this.#key(i))?.handle;
      if (!canvas || this.#mounted.has(i)) continue;
      const top = (boundaries[i] as number) / dpr;
      const height = (this.#sliceHeight(i) + BLEED_ROWS) / dpr;
      const shown = this.#options.snap === false ? this.#sliceHeight(i) / dpr - 1 : height;
      canvas.style.cssText = `z-index:${i};top:${top}px;width:${widthPx / dpr}px;height:${shown}px`;
      this.#column.append(canvas);
      this.#mounted.set(i, canvas);
    }
  }

  async dispose(): Promise<void> {
    this.#disposed = true;
    this.#events.abort();
    this.#resizes.disconnect();
    cancelAnimationFrame(this.#frame);
    this.#frame = 0;
    await this.#images.dispose();
    this.#mounted.clear();
    this.#scroller.remove();
    for (const side of this.#sides) side.remove();
  }
}
