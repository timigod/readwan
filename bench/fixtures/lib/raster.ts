import type { Raster, Rgb } from './png.ts';

/** [x, y, width, height] in source pixels. */
export type Rect = [number, number, number, number];
export type Ink = number | ((x: number, y: number) => number);
export type Rand = (below: number) => number;

/** mulberry32: 32-bit integer arithmetic only, so the sequence is the same on every platform. */
export function prng(seed: number): Rand {
  let state = seed >>> 0;
  return (below) => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % below;
  };
}

export function raster(w: number, h: number, fill: number): Raster {
  return { w, h, data: new Uint8Array(w * h).fill(fill) };
}

/** `period`: the pattern repeats every this many rows, so later rows are copied instead of recomputed. */
export function fillRect(r: Raster, [x, y, w, h]: Rect, ink: Ink, period = Infinity): void {
  const x1 = Math.min(r.w, x + w);
  const y1 = Math.min(r.h, y + h);
  const x0 = Math.max(0, x);
  const y0 = Math.max(0, y);
  for (let py = y0; py < y1; py++) {
    if (typeof ink === 'number') r.data.fill(ink, py * r.w + x0, py * r.w + x1);
    else if (py - y0 >= period) r.data.copyWithin(py * r.w + x0, (py - period) * r.w + x0, (py - period) * r.w + x1);
    else for (let px = x0; px < x1; px++) r.data[py * r.w + px] = ink(px, py);
  }
}

/** Filled ellipse inscribed in `box`, clipped to `clip`. */
export function fillEllipse(r: Raster, [bx, by, bw, bh]: Rect, ink: Ink, clip: Rect = [0, 0, r.w, r.h]): void {
  const limit = bw * bw * bh * bh;
  const y1 = Math.min(by + bh, clip[1] + clip[3]);
  for (let y = Math.max(by, clip[1]); y < y1; y++) {
    const dy = 2 * (y - by) + 1 - bh;
    let half = bw >> 1;
    while (half > 0 && 4 * half * half * bh * bh + dy * dy * bw * bw > limit) half--;
    const x0 = Math.max(bx + (bw >> 1) - half, clip[0]);
    const x1 = Math.min(bx + (bw >> 1) + half, clip[0] + clip[2]);
    if (x1 > x0) fillRect(r, [x0, y, x1 - x0, 1], ink);
  }
}

export function strokeRect(r: Raster, [x, y, w, h]: Rect, t: number, ink: number): void {
  fillRect(r, [x, y, w, t], ink);
  fillRect(r, [x, y + h - t, w, t], ink);
  fillRect(r, [x, y, t, h], ink);
  fillRect(r, [x + w - t, y, t, h], ink);
}

export function crop(r: Raster, [x, y, w, h]: Rect): Raster {
  const out = raster(w, h, 0);
  for (let row = 0; row < h; row++) out.data.set(r.data.subarray((y + row) * r.w + x, (y + row) * r.w + x + w), row * w);
  return out;
}

/** 216-colour cube followed by 40 greys. */
export const PALETTE: readonly Rgb[] = Array.from({ length: 256 }, (_, i): Rgb => {
  if (i >= 216) {
    const grey = 4 + (i - 216) * 6;
    return [grey, grey, grey];
  }
  return [Math.floor(i / 36) * 51, (Math.floor(i / 6) % 6) * 51, (i % 6) * 51];
});
/** Palette index of a cube colour; each channel is 0 to 5. */
export const cube = (r: number, g: number, b: number): number => r * 36 + g * 6 + b;
export const BLACK = cube(0, 0, 0);
export const WHITE = cube(5, 5, 5);

/** Grey levels seen through aged paper: 255 becomes #f2e2b6, 0 stays near-black. */
export const YELLOWED: readonly Rgb[] = Array.from({ length: 256 }, (_, v): Rgb => [
  Math.floor((v * 242) / 255),
  Math.floor((v * 226) / 255),
  Math.floor((v * 182) / 255),
]);

/** Splits a box into rows of `columns[i]` panels with `gutter` between them; uneven but exact integer cuts. */
export function gridPanels([x, y, w, h]: Rect, columns: readonly number[], gutter: number, rand: Rand): Rect[][] {
  const cut = (start: number, size: number, count: number): [number, number][] => {
    const usable = size - gutter * (count - 1);
    const weights = Array.from({ length: count }, () => 8 + rand(5));
    const total = weights.reduce((a, b) => a + b, 0);
    let at = start;
    return weights.map((weight, i) => {
      const length = i === count - 1 ? start + size - at : Math.floor((usable * weight) / total);
      const span: [number, number] = [at, length];
      at += length + gutter;
      return span;
    });
  };
  return cut(y, h, columns.length).map(([ry, rh], i) => cut(x, w, columns[i]!).map(([cx, cw]): Rect => [cx, ry, cw, rh]));
}
