import { readerKey } from '../../core/reader-input.ts';
import { TurnMotion } from '../../foliate-fork/turn-motion.ts';
import {
  resolveFitPolicy,
  resolveGesture,
  resolveNightInkMode,
  type DeviceClass,
  type GestureInput,
  type InteractionAction,
  type InteractionContext,
  type ReaderTheme,
} from '../../core/interaction-contract.ts';
import type { VisualManifest, VisualPage, Rect, Rgb } from '../manifest.ts';
import { openBackend } from '../gpu/backend.ts';
import type { Backend, BackendKind, Draw } from '../gpu/types.ts';
import {
  DOUBLE_TAP_ZOOM,
  FITTED,
  clampPose,
  detailScale,
  detailTier,
  framePanel,
  zoomAbout,
  type CameraPose,
  type DetailTier,
} from '../rules/camera.ts';
import { GestureRecogniser, commitsSwipe, type PointerSample } from '../rules/gestures.ts';
import { budgetFor } from '../rules/residency.ts';
import { isAtRest, restingSpring, stepSpring, type Spring } from '../rules/spring.ts';
import { buildViews, confidentPanels, placeView, type Placed } from '../rules/views.ts';
import { eventNow, type Probe } from './probe.ts';
import { type PageSource, ResidentSet, type Want } from './resident-set.ts';

export interface PagedOptions extends PageSource {
  startPanel?: number | null;
  ownsKey?(event: KeyboardEvent): boolean;
  onPastEnd?(): void;
  onRest?(): void;
  guided: boolean;
  crop: boolean;
  theme: ReaderTheme;
  device: DeviceClass;
  backend: BackendKind | 'auto';
  enhance: boolean;
  startPage: number;
  shifted?: boolean;
  pageUrl?(page: VisualPage, width?: number): string;
  onBackCorner?: (event: PointerEvent) => boolean;
  onDrag?: () => void;
  onGuidedChange?: (guided: boolean) => void;
  onPanelTurn?: (forward: boolean) => void;
  onProgress(page: number, count: number, forward?: boolean): void;
  onToggleChrome(): void;
}

const VIEW_GAP = 24;
const PAPER: Record<ReaderTheme, Rgb> = {
  paper: [255, 255, 255],
  warm: [250, 244, 232],
  sepia: [240, 226, 200],
  'oled-dark': [0, 0, 0],
};

interface Detail {
  w: number;
  h: number;
}

/** Pages, spreads, pinch-zoom and Guided View, all drawn into one viewport-sized canvas. */
export class PagedReader {
  readonly #host: HTMLElement;
  readonly #manifest: VisualManifest;
  readonly #options: PagedOptions;
  readonly #probe: Probe;
  readonly #reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
  readonly #events = new AbortController();
  readonly #resizes: ResizeObserver;

  #backend!: Backend;
  #canvas!: HTMLCanvasElement;
  #images!: ResidentSet<unknown>;
  #recogniser = new GestureRecogniser(1);
  #size = '';
  #vw = 1;
  #vh = 1;
  #dpr = 1;
  #views: number[][] = [];
  #placed = new Map<number, Placed[]>();
  #view = 0;
  /** Index of the panel in frame, or null when the whole page is shown. */
  #panel: number | null = null;
  #savedPanel: { page: number; panel: number } | null = null;
  #camera = { x: restingSpring(0), y: restingSpring(0), z: restingSpring(1) };
  /** Sideways offset of the current view in CSS pixels, while dragging or settling. */
  #slide = 0;
  #turnMotion = new TurnMotion();
  #frame = 0;
  #resizePending = false;
  #lastFrameTime = 0;
  #pendingInput: { time: number; turn: boolean } | null = null;
  #retried = false;
  #recovering = false;
  #disposed = false;

  static async open(
    host: HTMLElement,
    manifest: VisualManifest,
    options: PagedOptions,
    probe: Probe,
  ): Promise<PagedReader> {
    const reader = new PagedReader(host, manifest, options, probe);
    reader.#listenToKeys();
    await reader.#attachBackend();
    reader.#resizes.observe(host);
    return reader;
  }

  private constructor(host: HTMLElement, manifest: VisualManifest, options: PagedOptions, probe: Probe) {
    this.#host = host;
    this.#manifest = manifest;
    this.#options = options;
    this.#probe = probe;
    // The controls now appear on the first tap. Using one between two
    // center taps must not combine those page gestures into a zoom.
    host.ownerDocument.addEventListener(
      'pointerdown',
      (e) => {
        if (e.target !== this.#canvas && !this.#recogniser.active)
          this.#recogniser = new GestureRecogniser(this.#vw);
      },
      { capture: true, signal: this.#events.signal },
    );
    this.#resizes = new ResizeObserver(() => {
      // The observer always reports once at the start, by which time the reader may have moved on.
      if (this.#disposed || this.#sizeNow() === this.#size) return;
      this.#resizePending = true;
      this.#wake();
    });
    this.#view = options.startPage;
    this.#panel = options.startPanel ?? null;
    this.#views = manifest.pages.map((_, i) => [i]);
  }

  /** First page (in reading order) of the view on screen. */
  get page(): number {
    return this.#views[this.#view]?.[0] ?? 0;
  }

  get view(): readonly number[] {
    return this.#views[this.#view] ?? [];
  }

  setTheme(theme: ReaderTheme): void {
    this.#options.theme = theme;
    this.#wake();
  }

  get zoom(): number {
    return this.#camera.z.target;
  }

  get panel(): number | null {
    return this.#panel;
  }

  /** True when nothing is moving and every image worth holding is in memory. */
  get settled(): boolean {
    return this.#frame === 0 && !this.#recovering && this.#images.settled;
  }

  /** True when nothing is moving and this view and its neighbours can be drawn without waiting. */
  get complete(): boolean {
    const near = [this.#view - 1, this.#view, this.#view + 1].filter((v) => v >= 0 && v < this.#views.length);
    return (
      !this.#recovering &&
      this.#frame === 0 &&
      near.every((v) => this.#place(v).every((p) => this.#image(p, 1) !== undefined))
    );
  }

  async #attachBackend(choice = this.#options.backend): Promise<void> {
    const open = (kind: BackendKind | 'auto') => openBackend(kind, new Set(), () => this.#recover());
    const { canvas, backend } = await open(choice).catch((error) => {
      if (!this.#recovering || choice === '2d') throw error;
      return open('2d');
    });
    // Back can win while a replacement GPU context is opening.
    if (this.#disposed) {
      backend.dispose();
      return;
    }
    this.#canvas = canvas;
    this.#backend = backend;
    this.#recovering = false;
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
        failed: () => void this.#recover(),
      },
      () => this.#wake(),
      this.#options,
    );
    this.#listen(canvas);
    this.#layout(this.page);
  }

  /** iOS drops GPU contexts in the background. Try a fresh context before excluding that backend. */
  async #recover(): Promise<void> {
    if (this.#disposed || this.#recovering) return;
    const kind = this.#backend.kind;
    const retry = !this.#retried;
    this.#retried = true;
    this.#probe.backend = 'recovering';
    this.#recovering = true;
    cancelAnimationFrame(this.#frame);
    this.#frame = 0;
    const old = this.#canvas;
    this.#images.dispose();
    this.#backend.dispose();
    old.remove();
    // Back off briefly while the browser reclaims the lost GPU context.
    if (retry) await new Promise((resolve) => setTimeout(resolve, 100));
    if (!this.#disposed) await this.#attachBackend(retry ? kind : '2d');
  }

  #sizeNow = () => `${this.#host.clientWidth}x${this.#host.clientHeight}@${devicePixelRatio}`;

  #layout(anchorPage: number): void {
    if (this.#disposed || this.#recovering) return;
    this.#size = this.#sizeNow();
    this.#vw = this.#host.clientWidth;
    this.#vh = this.#host.clientHeight;
    this.#dpr = devicePixelRatio;
    this.#recogniser.viewportW = this.#vw;
    this.#backend.resize(Math.round(this.#vw * this.#dpr), Math.round(this.#vh * this.#dpr));
    const { format } = this.#manifest;
    const policy = resolveFitPolicy(format, this.#options.device, this.#vw, this.#vh);
    const layout = this.#options.guided || policy.layout !== 'spread' ? 'single' : 'spread';
    this.#views = buildViews(this.#manifest.pages, layout, this.#options.shifted);
    this.#placed.clear();
    this.#enter(
      this.#views.findIndex((v) => v.includes(anchorPage)),
      this.#panel ?? 'first',
    );
  }

  #place(view: number): Placed[] {
    let placed = this.#placed.get(view);
    if (!placed) {
      const { pages, direction } = this.#manifest;
      placed = placeView(this.#views[view] ?? [], pages, this.#options.crop, direction, this.#vw, this.#vh);
      this.#placed.set(view, placed);
    }
    return placed;
  }

  #panels(view: number): Rect[] | null {
    if (!this.#options.guided) return null;
    return confidentPanels(this.#manifest.pages[this.#views[view]?.[0] ?? -1]?.panels ?? null);
  }

  /** Cuts straight to a view, fitted or on its first or last panel. */
  #enter(view: number, at: 'first' | 'last' | number, forward = false): void {
    if (this.#savedPanel && !this.#views[view]?.includes(this.#savedPanel.page)) this.#savedPanel = null;
    this.#view = view;
    const panels = this.#panels(view);
    this.#panel =
      panels &&
      (typeof at === 'number'
        ? Math.min(panels.length - 1, Math.max(0, at))
        : at === 'first'
          ? 0
          : panels.length - 1);
    this.#turnMotion.cancel();
    this.#slide = 0;
    this.#aim(this.#restPose(), true);
    this.#request();
    this.#options.onProgress(this.page, this.#manifest.pages.length, forward);
  }

  /** Where the camera belongs when the reader is not zooming by hand. */
  #restPose(): CameraPose {
    const panel = this.#panel === null ? undefined : this.#panels(this.#view)?.[this.#panel];
    const placed = this.#place(this.#view)[0];
    return panel && placed ? framePanel(panel, placed, this.#vw, this.#vh) : FITTED;
  }

  #aim(pose: CameraPose, cut: boolean): void {
    const instant = cut || this.#reducedMotion.matches;
    for (const axis of ['x', 'y', 'z'] as const) {
      const target = pose[axis];
      this.#camera[axis] = instant ? restingSpring(target) : { ...this.#camera[axis], target };
    }
    this.#wake();
  }

  #pose(): CameraPose {
    return { x: this.#camera.x.value, y: this.#camera.y.value, z: this.#camera.z.value };
  }

  #content(): Rect {
    const placed = this.#place(this.#view);
    const first = (placed[0] as Placed).rect;
    return { ...first, w: placed.reduce((sum, p) => sum + p.rect.w, 0) };
  }

  /** Whether free zoom is in effect. Being framed on a panel does not count. */
  get #isZoomed(): boolean {
    return this.#panel === null && this.#camera.z.target > 1.01;
  }

  #detail(placed: Placed, tier: DetailTier): Detail {
    const page = this.#manifest.pages[placed.page] as VisualPage;
    const fit = (placed.rect.w * this.#dpr) / (placed.source.w * page.w);
    const cap = this.#backend.maxTextureSize / Math.max(page.w, page.h);
    const scale = detailScale(tier, fit, cap);
    return { w: Math.max(1, Math.round(page.w * scale)), h: Math.max(1, Math.round(page.h * scale)) };
  }

  #key = (page: number, d: Detail) => `${page}@${d.w}x${d.h}`;

  /** Asks for images: this view, a sharper copy if zoomed in, then the next view, the previous, and one more ahead. */
  #request(): void {
    const wants: Want[] = [];
    const add = (view: number, tier: DetailTier, visible: boolean) => {
      if (view < 0 || view >= this.#views.length) return;
      for (const placed of this.#place(view)) {
        const page = this.#manifest.pages[placed.page] as VisualPage;
        const detail = this.#detail(placed, tier);
        const key = this.#key(placed.page, detail);
        if (wants.some((w) => w.key === key)) continue;
        const width = tier === 'fit' ? Math.ceil((placed.rect.w * this.#dpr) / placed.source.w) : undefined;
        const url = this.#options.pageUrl?.(page, width) ?? page.file;
        wants.push({ key, url, sourceW: page.w, sourceH: page.h, outW: detail.w, outH: detail.h, visible });
      }
    };
    add(this.#view, 'fit', true);
    add(this.#view, detailTier(this.#camera.z.target), false);
    add(this.#view + 1, 'fit', false);
    add(this.#view - 1, 'fit', false);
    add(this.#view + 2, 'fit', false);
    this.#images.want(wants);
  }

  #wake(): void {
    if (this.#frame || this.#disposed || this.#recovering) return;
    this.#lastFrameTime = 0;
    this.#frame = requestAnimationFrame(this.#tick);
  }

  #tick = (now: number): void => {
    if (this.#disposed || this.#recovering) return;
    if (this.#resizePending) {
      this.#resizePending = false;
      if (this.#sizeNow() !== this.#size) this.#layout(this.page);
    }
    const dt = this.#lastFrameTime ? Math.min(0.1, (now - this.#lastFrameTime) / 1000) : 1 / 60;
    this.#lastFrameTime = now;
    let moving = this.#recogniser.active;
    const step = (s: Spring, epsilon: number): Spring => {
      if (isAtRest(s, epsilon)) return restingSpring(s.target);
      moving = true;
      return stepSpring(s, dt);
    };
    moving ||= this.#slide !== 0;
    this.#camera.x = step(this.#camera.x, 0.05);
    this.#camera.y = step(this.#camera.y, 0.05);
    this.#camera.z = step(this.#camera.z, 0.0005);
    this.#draw(moving);
    this.#frame = moving ? requestAnimationFrame(this.#tick) : 0;
    if (!moving) this.#options.onRest?.();
  };

  #draw(moving: boolean): void {
    const started = performance.now();
    const pose = this.#pose();
    const direction = this.#manifest.direction === 'rtl' ? -1 : 1;
    const draws: Draw<unknown>[] = [];
    let blank = false;
    const addView = (view: number, offset: number, camera: CameraPose) => {
      for (const placed of this.#place(view)) {
        const image = this.#image(placed, camera.z);
        if (!image) blank ||= view === this.#view;
        else draws.push(this.#project(placed, camera, offset, image, moving));
      }
    };
    const slide = this.#slide;
    const span = this.#vw + VIEW_GAP;
    if (slide !== 0) {
      const neighbour = this.#view + (Math.sign(slide) === direction ? -1 : 1);
      if (neighbour >= 0 && neighbour < this.#views.length)
        addView(neighbour, slide - Math.sign(slide) * span, FITTED);
    }
    addView(this.#view, slide, pose);
    this.#backend.draw(draws, PAPER[this.#options.theme], this.#options.enhance && !moving);
    this.#probe.framesDrawn++;
    this.#probe.drawMs += performance.now() - started;
    if (blank) this.#probe.framesWithBlanks++;
    else if (this.#pendingInput) {
      const { time, turn } = this.#pendingInput;
      this.#probe.presented(turn ? this.#probe.turnLatencies : this.#probe.inputLatencies, time);
      this.#pendingInput = null;
    }
  }

  #image(placed: Placed, zoom: number): unknown {
    const held = (tier: DetailTier) => this.#images.get(this.#key(placed.page, this.#detail(placed, tier)));
    const sharpest = held(detailTier(zoom));
    // While a pinch changes the size wanted, the other sharp copy beats the fitted one.
    const other = detailTier(zoom) === 'fit' ? undefined : (held('source') ?? held('zoom'));
    return (sharpest ?? other ?? held('fit'))?.handle;
  }

  #project(
    placed: Placed,
    camera: CameraPose,
    offset: number,
    image: unknown,
    moving: boolean,
  ): Draw<unknown> {
    const toX = (x: number) => ((x - camera.x) * camera.z + this.#vw / 2 + offset) * this.#dpr;
    const toY = (y: number) => ((y - camera.y) * camera.z + this.#vh / 2) * this.#dpr;
    // At rest, edges sit on whole device pixels so art is drawn 1:1. In motion they stay fractional for smoothness.
    const snap = moving ? (v: number) => v : Math.round;
    const { rect } = placed;
    const x = snap(toX(rect.x));
    const y = snap(toY(rect.y));
    const page = this.#manifest.pages[placed.page] as VisualPage;
    return {
      image,
      source: placed.source,
      dest: { x, y, w: snap(toX(rect.x + rect.w)) - x, h: snap(toY(rect.y + rect.h)) - y },
      ink: resolveNightInkMode(this.#manifest.format, page.isGreyscale, this.#options.theme),
    };
  }

  #listen(canvas: HTMLCanvasElement): void {
    const { signal } = this.#events;
    const local = (e: PointerEvent): PointerSample => {
      const box = canvas.getBoundingClientRect();
      return { id: e.pointerId, x: e.clientX - box.left, y: e.clientY - box.top, t: e.timeStamp };
    };
    canvas.addEventListener(
      'pointerdown',
      (e) => {
        if (e.button !== 0) return;
        canvas.setPointerCapture(e.pointerId);
        this.#recogniser.down(local(e));
      },
      { signal },
    );
    canvas.addEventListener('pointermove', (e) => this.#recognised(this.#recogniser.move(local(e)), e), {
      signal,
    });
    canvas.addEventListener('pointerup', (e) => this.#recognised(this.#recogniser.up(local(e)), e), {
      signal,
    });
    canvas.addEventListener(
      'pointercancel',
      (e) => this.#recognised(this.#recogniser.cancel(e.pointerId), e),
      {
        signal,
      },
    );
  }

  #listenToKeys(): void {
    addEventListener(
      'keydown',
      (e) => {
        if (e.repeat || e.defaultPrevented || this.#options.ownsKey?.(e)) return;
        const key = readerKey(e);
        if (!key) return;
        e.preventDefault();
        this.#act({ kind: 'key', key }, eventNow(e));
      },
      { signal: this.#events.signal },
    );
  }

  #context(): InteractionContext {
    const confident = this.#panels(this.#view) !== null;
    const activeGuided = this.#options.guided && this.#panel !== null;
    return {
      format: this.#manifest.format,
      mode: activeGuided ? 'guided' : (this.#views[this.#view]?.length ?? 1) > 1 ? 'spread' : 'paged',
      direction: this.#manifest.direction,
      deviceClass: this.#options.device,
      isZoomed: this.#isZoomed,
      isFlinging: false,
      hasTextSelection: false,
      footnoteOpen: false,
      hasConfidentPanels: confident,
    };
  }

  #recognised(g: ReturnType<GestureRecogniser['move']>, e: PointerEvent): void {
    if (!g) return;
    switch (g.kind) {
      case 'tap':
        if (this.#options.onBackCorner?.(e)) {
          this.#recogniser = new GestureRecogniser(this.#vw);
          return;
        }
        this.#act(g, eventNow(e));
        return;
      case 'centre_tap_pending':
        this.#act({ kind: 'tap', zone: 'center' }, eventNow(e));
        return;
      case 'double_tap':
        this.#options.onToggleChrome();
        this.#act(g, eventNow(e), e);
        return;
      case 'pinch': {
        if (this.#options.guided) {
          this.#options.guided = false;
          this.#panel = null;
          this.#options.onGuidedChange?.(false);
        }
        const sx = g.x - this.#vw / 2;
        const sy = g.y - this.#vh / 2;
        const from = this.#pose();
        const moved = { ...from, x: from.x - g.dx / from.z, y: from.y - g.dy / from.z };
        this.#hold(
          clampPose(zoomAbout(moved, from.z * g.factor, sx, sy), this.#content(), this.#vw, this.#vh),
          e,
        );
        return;
      }
      case 'drag':
        this.#drag(g.axis, g.dx, g.dy, e);
        return;
      case 'drag_end':
        this.#release(g, e);
        return;
      case 'pinch_end':
        this.#settle(this.#slide);
        this.#request();
        this.#wake();
        return;
      case 'cancelled':
        this.#settle(this.#slide);
        this.#request();
        this.#wake();
    }
  }

  /** Puts the camera exactly where the fingers are, with no spring in between. */
  #hold(pose: CameraPose, e: Event): void {
    this.#camera = { x: restingSpring(pose.x), y: restingSpring(pose.y), z: restingSpring(pose.z) };
    this.#pendingInput ??= { time: eventNow(e), turn: false };
    this.#wake();
  }

  #settle(offset: number): void {
    void this.#turnMotion.run(offset, 0, (value) => {
      this.#slide = value;
      this.#wake();
    });
  }

  #drag(axis: 'horizontal' | 'vertical', dx: number, dy: number, e: PointerEvent): void {
    if (this.#isZoomed) {
      const p = this.#pose();
      const moved = { x: p.x - dx / p.z, y: p.y - dy / p.z, z: p.z };
      this.#hold(clampPose(moved, this.#content(), this.#vw, this.#vh), e);
      return;
    }
    // Only a sideways drag of a whole page moves it; panels change on release, vertical swipes do nothing.
    if (axis !== 'horizontal' || this.#panel !== null) return;
    this.#pendingInput ??= { time: eventNow(e), turn: false };
    if (!this.#slide) this.#options.onDrag?.();
    this.#turnMotion.cancel();
    this.#slide += dx * (this.#hasNeighbour(this.#slide + dx) ? 1 : 0.35);
    this.#wake();
  }

  #hasNeighbour(slide: number): boolean {
    const forwards = slide > 0 === (this.#manifest.direction === 'rtl');
    return forwards ? this.#view < this.#views.length - 1 : this.#view > 0;
  }

  #release(
    g: { axis: 'horizontal' | 'vertical'; totalX: number; vx: number; vy: number },
    e: PointerEvent,
  ): void {
    if (this.#isZoomed) {
      const p = this.#pose();
      const thrown = { x: p.x - (g.vx * 0.12) / p.z, y: p.y - (g.vy * 0.12) / p.z, z: p.z };
      this.#aim(clampPose(thrown, this.#content(), this.#vw, this.#vh), false);
      return;
    }
    const committed = g.axis === 'horizontal' && commitsSwipe(g.totalX, g.vx, this.#vw);
    const action = committed
      ? resolveGesture(this.#context(), { kind: 'swipe', axis: g.axis, delta: g.totalX })
      : 'noop';
    const from = this.#slide;
    const step = action === 'turn_next' ? 1 : action === 'turn_prev' ? -1 : 0;
    if (step !== 0 && this.#views[this.#view + step]) {
      this.#enter(this.#view + step, step > 0 ? 'first' : 'last', step > 0);
      this.#settle(from + this.#span(step));
    } else {
      this.#settle(from);
      if (step > 0) this.#options.onPastEnd?.();
      if (step === 0) this.#perform(action, eventNow(e));
    }
    this.#wake();
  }

  #act(input: GestureInput, time: number, at?: PointerEvent): void {
    this.#perform(resolveGesture(this.#context(), input), time, at);
  }

  #perform(action: InteractionAction, time: number, at?: PointerEvent): void {
    const panels = this.#panels(this.#view);
    switch (action) {
      case 'first_page':
        return this.goTo(0);
      case 'last_page':
        return this.goTo(this.#manifest.pages.length - 1);
      case 'turn_next':
        this.#turn(1, time);
        return;
      case 'turn_prev':
        this.#turn(-1, time);
        return;
      case 'panel_next':
      case 'panel_prev': {
        const step = action === 'panel_next' ? 1 : -1;
        const next = this.#panel === null ? (step > 0 ? 0 : -1) : this.#panel + step;
        if (!panels || next < 0 || next >= panels.length) {
          this.#turn(step, time);
          return;
        }
        this.#panel = next;
        this.#options.onPanelTurn?.(step > 0);
        this.#pendingInput = { time, turn: false };
        this.#aim(this.#restPose(), false);
        this.#request();
        return;
      }
      case 'toggle_zoom': {
        const box = this.#canvas.getBoundingClientRect();
        const sx = at ? at.clientX - box.left - this.#vw / 2 : 0;
        const sy = at ? at.clientY - box.top - this.#vh / 2 : 0;
        const pose = this.#isZoomed ? FITTED : zoomAbout(FITTED, DOUBLE_TAP_ZOOM, sx, sy);
        this.#aim(clampPose(pose, this.#content(), this.#vw, this.#vh), false);
        this.#request();
        return;
      }
      case 'zoom_reset':
        if (this.#options.guided) {
          this.guide(false);
          this.#options.onGuidedChange?.(false);
          return;
        }
        this.#panel = null;
        this.#aim(FITTED, false);
        this.#request();
        return;
      case 'toggle_chrome':
        this.#options.onToggleChrome();
    }
  }

  #span(step: number): number {
    return step * (this.#manifest.direction === 'rtl' ? -1 : 1) * (this.#vw + VIEW_GAP);
  }

  #turn(step: 1 | -1, time: number): void {
    const view = this.#view + step;
    if (view >= this.#views.length) this.#options.onPastEnd?.();
    if (view < 0 || view >= this.#views.length) return;
    this.#pendingInput = { time, turn: true };
    const wholePage = this.#panel === null && !this.#isZoomed;
    this.#enter(view, step > 0 ? 'first' : 'last', step > 0);
    if (wholePage && this.#panel === null) this.#settle(this.#span(step));
  }

  guide(on: boolean): void {
    if (!on && this.#panel !== null) this.#savedPanel = { page: this.page, panel: this.#panel };
    const keep =
      on && this.#savedPanel && this.view.includes(this.#savedPanel.page) ? this.#savedPanel : null;
    if (on) this.#savedPanel = null;
    this.#options.guided = on;
    this.#panel = keep ? keep.panel : null;
    const { format, pages } = this.#manifest;
    const pairs = resolveFitPolicy(format, this.#options.device, this.#vw, this.#vh).layout === 'spread';
    if (pairs || this.#views.length < pages.length) return this.#layout(keep ? keep.page : this.page);
    const panels = this.#panels(this.#view);
    this.#panel = panels ? (keep ? Math.min(panels.length - 1, keep.panel) : 0) : null;
    this.#aim(this.#restPose(), false);
    this.#request();
    this.#options.onProgress(this.page, pages.length);
  }

  goTo(page: number): void {
    this.#enter(
      this.#views.findIndex((v) => v.includes(page)),
      'first',
    );
  }

  async dispose(): Promise<void> {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#turnMotion.cancel();
    this.#events.abort();
    this.#resizes.disconnect();
    cancelAnimationFrame(this.#frame);
    this.#frame = 0;
    if (!this.#recovering) {
      this.#images.dispose();
      this.#backend.dispose();
      this.#canvas.remove();
    }
  }
}
