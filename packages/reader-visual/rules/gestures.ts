import { EDGE_GUTTER_PX, type TapZone } from '../../core/interaction-contract.ts';

import { TAP_SLOP_PX, TAP_MAX_MS, DOUBLE_TAP_MS, DOUBLE_TAP_RADIUS_PX } from '../../core/reader-input.ts';
export { TAP_SLOP_PX, TAP_MAX_MS, DOUBLE_TAP_MS };
const VELOCITY_WINDOW_MS = 80;

export function tapZone(x: number, viewportW: number): TapZone {
  if (x < viewportW / 3) return 'left';
  return x >= (viewportW * 2) / 3 ? 'right' : 'center';
}

export const inEdgeGutter = (x: number, viewportW: number): boolean =>
  x <= EDGE_GUTTER_PX || x >= viewportW - EDGE_GUTTER_PX;

export interface PointerSample {
  id: number;
  x: number;
  y: number;
  t: number;
}

export type Recognised =
  | { kind: 'tap'; zone: TapZone; inInertEdgeGutter: boolean }
  /** A first centre tap: becomes a tap unless a second lands within DOUBLE_TAP_MS. */
  | { kind: 'centre_tap_pending' }
  | { kind: 'double_tap'; zone: TapZone }
  | { kind: 'drag'; axis: 'horizontal' | 'vertical'; dx: number; dy: number }
  | { kind: 'drag_end'; axis: 'horizontal' | 'vertical'; totalX: number; vx: number; vy: number }
  | { kind: 'pinch'; factor: number; x: number; y: number; dx: number; dy: number }
  | { kind: 'pinch_end' }
  | { kind: 'cancelled' };

/** Turns pointer samples into reading gestures. Holds no timers and reads no clock. */
export class GestureRecogniser {
  #viewportW: number;
  #pointers = new Map<number, PointerSample>();
  #start: PointerSample | null = null;
  #axis: 'horizontal' | 'vertical' | null = null;
  // Set by the first pointer down, before anything reads them.
  #inert!: boolean;
  #pinched!: boolean;
  #trail!: PointerSample[];
  #lastCentreTap: PointerSample | null = null;

  constructor(viewportW: number) {
    this.#viewportW = viewportW;
  }

  set viewportW(w: number) {
    this.#viewportW = w;
  }

  get active(): boolean {
    return this.#pointers.size > 0;
  }

  down(p: PointerSample): void {
    this.#pointers.set(p.id, p);
    if (this.#pointers.size === 1) {
      this.#start = p;
      this.#axis = null;
      this.#pinched = false;
      this.#inert = inEdgeGutter(p.x, this.#viewportW);
      this.#trail = [p];
    } else {
      this.#pinched = true;
    }
  }

  move(p: PointerSample): Recognised | null {
    let before = this.#pointers.get(p.id);
    if (!before) return null;
    if (this.#pointers.size === 2) {
      const other = [...this.#pointers.values()].find((o) => o.id !== p.id) as PointerSample;
      this.#pointers.set(p.id, p);
      const was = Math.hypot(before.x - other.x, before.y - other.y);
      const now = Math.hypot(p.x - other.x, p.y - other.y);
      return {
        kind: 'pinch',
        factor: was > 0 && now > 0 ? now / was : 1,
        x: (p.x + other.x) / 2,
        y: (p.y + other.y) / 2,
        dx: (p.x - before.x) / 2,
        dy: (p.y - before.y) / 2,
      };
    }
    this.#pointers.set(p.id, p);
    if (this.#pinched || this.#inert) return null;
    const start = this.#start as PointerSample;
    if (!this.#axis) {
      const dx = p.x - start.x;
      const dy = p.y - start.y;
      if (Math.hypot(dx, dy) <= TAP_SLOP_PX) return null;
      // Include the motion before axis lock so the page stays under the finger.
      before = start;
      this.#axis = Math.abs(dx) >= Math.abs(dy) ? 'horizontal' : 'vertical';
    }
    this.#trail = [...this.#trail.filter((s) => p.t - s.t <= VELOCITY_WINDOW_MS), p];
    return { kind: 'drag', axis: this.#axis, dx: p.x - before.x, dy: p.y - before.y };
  }

  up(p: PointerSample): Recognised | null {
    if (!this.#pointers.delete(p.id)) return null;
    if (this.#pinched) return this.#pointers.size === 0 ? { kind: 'pinch_end' } : null;
    const start = this.#start as PointerSample;
    if (this.#axis) {
      const from = this.#trail[0] as PointerSample;
      const dt = p.t - from.t;
      const recent = dt > 0 && p.t - from.t <= VELOCITY_WINDOW_MS * 2;
      return {
        kind: 'drag_end',
        axis: this.#axis,
        totalX: p.x - start.x,
        vx: recent ? ((p.x - from.x) / dt) * 1000 : 0,
        vy: recent ? ((p.y - from.y) / dt) * 1000 : 0,
      };
    }
    if (p.t - start.t > TAP_MAX_MS || Math.hypot(p.x - start.x, p.y - start.y) > TAP_SLOP_PX) return null;
    const zone = tapZone(p.x, this.#viewportW);
    // Side taps act at once. Only the centre third waits, because only it can become a double tap.
    if (zone !== 'center') return { kind: 'tap', zone, inInertEdgeGutter: this.#inert };
    const first = this.#lastCentreTap;
    if (first && p.t - first.t <= DOUBLE_TAP_MS && Math.hypot(p.x - first.x, p.y - first.y) <= DOUBLE_TAP_RADIUS_PX) {
      this.#lastCentreTap = null;
      return { kind: 'double_tap', zone };
    }
    this.#lastCentreTap = p;
    return { kind: 'centre_tap_pending' };
  }

  cancel(id: number): Recognised | null {
    if (!this.#pointers.delete(id)) return null;
    this.#axis = null;
    return this.#pointers.size === 0 ? { kind: 'cancelled' } : null;
  }
}

/** Whether a released sideways drag has gone far enough, or fast enough the same way, to turn the page. */
export function commitsSwipe(totalX: number, vx: number, viewportW: number): boolean {
  const projected = totalX + vx * 0.15;
  return Math.sign(projected) === Math.sign(totalX) && Math.abs(projected) > viewportW * 0.25;
}
