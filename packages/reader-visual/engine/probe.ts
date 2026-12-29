/**
 * Returns `event.timeStamp` when it shares `performance.now()`'s clock origin, falling back to `performance.now()`.
 * Guards against macOS WebKit synthetic mouse/pointer events that carry Mach-uptime timestamps.
 */
export function eventNow(event: Pick<Event, 'timeStamp'>): number {
  const now = performance.now();
  const ts = event.timeStamp;
  return Number.isFinite(ts) && ts >= 0 && ts <= now && now - ts < 5000 ? ts : now;
}

/** Live image-memory ledger, exposed as window.__readwanProbe. The benchmark reads it; readers write it. */
export class Probe {
  readonly #timings: boolean;
  constructor(timings = true) {
    this.#timings = timings;
  }
  backend = 'none';
  liveBitmaps = 0;
  liveTextures = 0;
  liveCanvases = 0;
  decodesInFlight = 0;
  bitmapBytes = 0;
  residentBytes = 0;
  peakBitmapBytes = 0;
  peakResidentBytes = 0;
  peakTotalBytes = 0;
  peakDecodesInFlight = 0;
  bitmapsClosed = 0;
  resourcesReleased = 0;
  /** Milliseconds from an input event to the frame after the one that drew its result. */
  readonly inputLatencies: number[] = [];
  readonly turnLatencies: number[] = [];
  framesDrawn = 0;
  /** Frames that showed a stand-in colour because a visible image was not ready. */
  framesWithBlanks = 0;
  drawMs = 0;

  resetTimings(): void {
    this.inputLatencies.length = 0;
    this.turnLatencies.length = 0;
    this.framesDrawn = 0;
    this.framesWithBlanks = 0;
    this.drawMs = 0;
  }

  decodeStarted(sourceBytes: number): void {
    this.decodesInFlight++;
    this.bitmapBytes += sourceBytes;
    this.#peaks();
  }

  decodeEnded(sourceBytes: number, bitmapBytes: number | null): void {
    this.decodesInFlight--;
    this.bitmapBytes -= sourceBytes;
    if (bitmapBytes !== null) {
      this.liveBitmaps++;
      this.bitmapBytes += bitmapBytes;
    }
    this.#peaks();
  }

  bitmapGone(bytes: number): void {
    this.liveBitmaps--;
    this.bitmapBytes -= bytes;
    this.bitmapsClosed++;
  }

  residentAdded(kind: 'texture' | 'canvas', bytes: number): void {
    if (kind === 'texture') this.liveTextures++;
    else this.liveCanvases++;
    this.residentBytes += bytes;
    this.#peaks();
  }

  residentGone(kind: 'texture' | 'canvas', bytes: number): void {
    if (kind === 'texture') this.liveTextures--;
    else this.liveCanvases--;
    this.residentBytes -= bytes;
    this.resourcesReleased++;
  }

  #peaks(): void {
    this.peakBitmapBytes = Math.max(this.peakBitmapBytes, this.bitmapBytes);
    this.peakResidentBytes = Math.max(this.peakResidentBytes, this.residentBytes);
    this.peakTotalBytes = Math.max(this.peakTotalBytes, this.bitmapBytes + this.residentBytes);
    this.peakDecodesInFlight = Math.max(this.peakDecodesInFlight, this.decodesInFlight);
  }

  /**
   * Call in the frame that draws an input's result. The clock stops at the next frame callback, by when the
   * browser has taken the drawn frame, so this overstates latency by up to one refresh and never flatters it.
   */
  presented(into: number[], inputTime: number): void {
    if (this.#timings) requestAnimationFrame(() => into.push(performance.now() - inputTime));
  }
}

declare global {
  interface Window {
    __readwanProbe: Probe;
  }
}
