import type { NightInkMode } from '../../../../../packages/core/interaction-contract.ts';
import type { Rect, Rgb } from '../fixtures/spec.ts';

export type BackendKind = 'webgpu' | 'webgl2' | '2d';

export interface Draw<T> {
  image: T;
  /** Destination in device pixels. */
  dest: Rect;
  /** Visible part of the image, 0..1. */
  source: Rect;
  ink: NightInkMode;
}

/** Draws images into one viewport-sized canvas that lives as long as the reader. */
export interface Backend<T = unknown> {
  readonly kind: BackendKind;
  readonly maxTextureSize: number;
  /** Takes ownership of the bitmap: closes it once copied, or keeps it open until destroy. */
  upload(bitmap: ImageBitmap): T;
  destroy(image: T): void;
  resize(width: number, height: number): void;
  /** `enhance` adds the one-off sharpening pass; callers set it only for a frame at rest. */
  draw(draws: Draw<T>[], background: Rgb, enhance: boolean): void;
  dispose(): void;
}

/** Fraction of brightness kept for colour pages in the dark theme, where inverting would wreck the art. */
export const DIM = 0.72;
export const ENHANCE_STRENGTH = 0.35;
export const inkCode = { normal: 0, invert: 1, dim: 2 } as const;
