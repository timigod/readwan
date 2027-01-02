import type { Rgb } from '../manifest.ts';
import { BYTES_PER_PIXEL, planEviction, planResidency, type ResidencyBudget } from '../rules/residency.ts';
import {
  decode,
  reusesBitmaps,
  type DecodeHooks,
  type DecodeReply,
  type DecodeRequest,
} from '../worker/decode.ts';
// Part of this bundle: a worker with a file of its own is asked for each time a book opens.
import DecodeWorker from '../worker/decode.worker.ts?worker&inline';
import type { Probe } from './probe.ts';

export interface PageSource extends DecodeHooks {
  archiveFor?(url: string): Blob | undefined;
  worker?: new () => Worker;
  onFailed?(url: string): void;
  pageUrl?(page: VisualPage): string;
}
import type { VisualPage } from '../manifest.ts';

export interface Want {
  key: string;
  url: string;
  sourceW: number;
  sourceH: number;
  outW: number;
  outH: number;
  visible: boolean;
}

export interface Holder<H> {
  kind: 'texture' | 'canvas';
  sampleEdges: boolean;
  /** Copies of the last row added below each image, to lie under the next image down. */
  bleedRows: number;
  /** Takes ownership of the bitmap, and must close or hand it on by the time the handle is released. */
  install(want: Want, bitmap: ImageBitmap): H;
  release(handle: H): void;
  /** The drawing backend refused the image. */
  failed?(error: unknown): void;
}

interface Resident<H> {
  handle: H;
  bytes: number;
  edge: Rgb | null;
}

/** Owns every decoded image a reader holds: decides what to decode, what to keep, and frees the rest. */
export class ResidentSet<H> {
  #budget: ResidencyBudget;
  #probe: Probe;
  #holder: Holder<H>;
  #onArrive: (key: string) => void;
  /** `null` once a worker has failed. The page does its share from then on. */
  #workers: (Worker | null)[];
  /** Least recently wanted first. */
  #residents = new Map<string, Resident<H>>();
  #wants: Want[] = [];
  #accepted = new Set<string>();
  #inFlight = new Map<number, Want>();
  /** Which of those the page is decoding itself. */
  #here = new Set<number>();
  #failed = new Set<string>();
  #source: PageSource;
  #attempts = new Map<string, number>();
  #timers = new Map<string, number>();
  #online = () => {
    this.#failed.clear();
    this.#attempts.clear();
    for (const timer of this.#timers.values()) clearTimeout(timer);
    this.#timers.clear();
    this.#pump();
  };
  #nextId = 0;
  #loads = new AbortController();
  #disposed = false;

  constructor(
    budget: ResidencyBudget,
    probe: Probe,
    holder: Holder<H>,
    onArrive: (key: string) => void,
    source: PageSource = {},
  ) {
    this.#source = source;
    addEventListener('online', this.#online);
    this.#budget = budget;
    this.#probe = probe;
    this.#holder = holder;
    this.#onArrive = onArrive;
    this.#workers = Array.from({ length: budget.maxDecodesInFlight }, (_, i) => {
      const worker = new (source.worker ?? DecodeWorker)();
      worker.onmessage = ({ data }: MessageEvent<DecodeReply>) => {
        if ('error' in data && !data.refused && !this.#disposed) void this.#decodeHere(data.id);
        else this.#arrived(data);
      };
      worker.onerror = () => {
        worker.terminate();
        this.#workers[i] = null;
        for (const id of [...this.#inFlight.keys()])
          if (id % this.#workers.length === i) void this.#decodeHere(id);
      };
      return worker;
    });
  }

  #bytesOf(w: Want): number {
    return w.outW * (w.outH + this.#holder.bleedRows) * BYTES_PER_PIXEL;
  }

  /** The most a running decode can hold: the full-size image, plus a second copy while bleed rows are added. */
  #decodingBytesOf(w: Want): number {
    return w.sourceW * w.sourceH * BYTES_PER_PIXEL + (this.#holder.bleedRows > 0 ? this.#bytesOf(w) : 0);
  }

  get(key: string): Resident<H> | undefined {
    return this.#residents.get(key);
  }

  /** True when everything that will be decoded for the current wants has been. */
  get settled(): boolean {
    return this.#inFlight.size === 0 && this.#next() === undefined;
  }

  /** Replaces the wish list, most important first. */
  want(wants: Want[]): void {
    this.#wants = wants;
    this.#accepted = planResidency(
      wants.map((w) => ({ key: w.key, bytes: this.#bytesOf(w), visible: w.visible })),
      this.#budget.residentBytes,
    );
    for (const w of [...wants].reverse()) {
      const held = this.#residents.get(w.key);
      if (!held) continue;
      this.#residents.delete(w.key);
      this.#residents.set(w.key, held);
    }
    this.#pump();
  }

  #next(): Want | undefined {
    const decoding = new Set([...this.#inFlight.values()].map((w) => w.key));
    return this.#wants.find(
      (w) =>
        this.#accepted.has(w.key) &&
        !this.#residents.has(w.key) &&
        !decoding.has(w.key) &&
        !this.#failed.has(w.key),
    );
  }

  #pump(): void {
    if (this.#disposed) return;
    while (this.#inFlight.size < this.#budget.maxDecodesInFlight) {
      const want = this.#next();
      if (!want) return;
      const running = [...this.#inFlight.values()].reduce((sum, w) => sum + this.#decodingBytesOf(w), 0);
      if (running > 0 && running + this.#decodingBytesOf(want) > this.#budget.bitmapBytes) return;
      const id = this.#nextId++;
      this.#inFlight.set(id, want);
      this.#probe.decodeStarted(this.#decodingBytesOf(want));
      const worker = this.#workers[id % this.#workers.length];
      if (worker) worker.postMessage(this.#request(id, want));
      else void this.#decodeHere(id);
    }
  }

  #request(id: number, { url, outW, outH }: Want): DecodeRequest {
    const { sampleEdges, bleedRows } = this.#holder;
    const request = { id, url, outW, outH, sampleEdges, bleedRows };
    const archive = this.#source.archiveFor?.(url);
    return archive ? { ...request, archive } : request;
  }

  /** Slower than a worker, but a page is never left blank because a worker could not start or read. */
  async #decodeHere(id: number): Promise<void> {
    const want = this.#inFlight.get(id);
    if (!want || this.#here.has(id)) return;
    this.#here.add(id);
    const reply = await decode(this.#request(id, want), this.#source, this.#loads.signal);
    this.#here.delete(id);
    if ('bitmap' in reply && reusesBitmaps && !this.#disposed) {
      const own = structuredClone(reply.bitmap);
      reply.bitmap.close();
      reply.bitmap = own;
    }
    this.#arrived(reply);
  }

  #arrived(reply: DecodeReply): void {
    const want = this.#inFlight.get(reply.id);
    if (!want) {
      // A local createImageBitmap cannot be cancelled, even after the reader closes.
      if ('bitmap' in reply) reply.bitmap.close();
      return;
    }
    this.#inFlight.delete(reply.id);
    const bytes = this.#bytesOf(want);
    if ('error' in reply) {
      this.#probe.decodeEnded(this.#decodingBytesOf(want), null);
      if (!this.#disposed) {
        this.#failed.add(want.key);
        const attempts = this.#attempts.get(want.key) ?? 0;
        if (attempts < 3) {
          this.#attempts.set(want.key, attempts + 1);
          this.#timers.set(
            want.key,
            window.setTimeout(
              () => {
                this.#timers.delete(want.key);
                this.#failed.delete(want.key);
                this.#pump();
              },
              300 * 2 ** attempts,
            ),
          );
        } else if (this.#wants.some((w) => w.key === want.key && w.visible))
          this.#source.onFailed?.(want.url);
      }
    } else {
      this.#probe.decodeEnded(this.#decodingBytesOf(want), bytes);
      this.#attempts.delete(want.key);
      const installed =
        !this.#disposed && this.#accepted.has(want.key) && this.#install(want, reply.bitmap, reply.edge);
      if (!installed) reply.bitmap.close();
      this.#probe.bitmapGone(bytes);
      if (installed) this.#onArrive(want.key);
    }
    this.#pump();
  }

  #install(want: Want, bitmap: ImageBitmap, edge: Rgb | null): boolean {
    const held = [...this.#residents].map(([key, r]) => ({ key, bytes: r.bytes }));
    const bytes = this.#bytesOf(want);
    let evict = planEviction(held, this.#accepted, bytes, this.#budget.residentBytes);
    // Something on screen must be shown: give up every preload to make room for it.
    if (!evict && want.visible) {
      const onScreen = new Set(this.#wants.filter((w) => w.visible).map((w) => w.key));
      evict = held.map((r) => r.key).filter((key) => !onScreen.has(key));
    }
    if (!evict) return false;
    evict.forEach((key) => this.#release(key));
    let handle: H;
    try {
      handle = this.#holder.install(want, bitmap);
    } catch (error) {
      this.#holder.failed?.(error);
      return false;
    }
    this.#residents.set(want.key, { handle, bytes, edge });
    this.#probe.residentAdded(this.#holder.kind, bytes);
    return true;
  }

  #release(key: string): void {
    const held = this.#residents.get(key) as Resident<H>;
    this.#residents.delete(key);
    this.#holder.release(held.handle);
    this.#probe.residentGone(this.#holder.kind, held.bytes);
  }

  /** A preload may never answer. Release its slot and stop its worker before leaving the reader. */
  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#loads.abort();
    removeEventListener('online', this.#online);
    for (const timer of this.#timers.values()) clearTimeout(timer);
    this.#wants = [];
    for (const key of [...this.#residents.keys()]) this.#release(key);
    for (const want of this.#inFlight.values()) this.#probe.decodeEnded(this.#decodingBytesOf(want), null);
    this.#inFlight.clear();
    this.#here.clear();
    for (const worker of this.#workers) {
      if (!worker) continue;
      worker.onmessage = worker.onerror = null;
      worker.terminate();
    }
    this.#workers.length = 0;
    this.#accepted.clear();
    this.#timers.clear();
    this.#attempts.clear();
    this.#failed.clear();
  }
}
