import type { Rgb } from '../fixtures/spec.ts';
import { pixelSource } from '../rules/camera.ts';
import { DIM, type Backend, type Draw } from './types.ts';

/** Draws straight from the decoded bitmaps, so it keeps each one open until the image is destroyed. */
export class Canvas2dBackend implements Backend<ImageBitmap> {
  readonly kind = '2d';
  readonly maxTextureSize = 8192;
  #canvas: HTMLCanvasElement;
  #ctx: CanvasRenderingContext2D;

  static create(canvas: HTMLCanvasElement): Canvas2dBackend | null {
    const ctx = canvas.getContext('2d', { alpha: false });
    return ctx && new Canvas2dBackend(canvas, ctx);
  }

  constructor(canvas: HTMLCanvasElement, ctx: CanvasRenderingContext2D) {
    this.#canvas = canvas;
    this.#ctx = ctx;
  }

  upload(bitmap: ImageBitmap): ImageBitmap {
    return bitmap;
  }

  destroy(bitmap: ImageBitmap): void {
    bitmap.close();
  }

  resize(width: number, height: number): void {
    this.#canvas.width = width;
    this.#canvas.height = height;
  }

  draw(draws: Draw<ImageBitmap>[], [r, g, b]: Rgb): void {
    const ctx = this.#ctx;
    ctx.fillStyle = `rgb(${r} ${g} ${b})`;
    ctx.fillRect(0, 0, this.#canvas.width, this.#canvas.height);
    for (const { image, dest, source, ink } of draws) {
      // Unlike the GPU, 2D drawing blends fractional edges into the background, so edges go on whole pixels.
      const x = Math.round(dest.x);
      const y = Math.round(dest.y);
      const w = Math.round(dest.x + dest.w) - x;
      const h = Math.round(dest.y + dest.h) - y;
      const from = pixelSource(source, image.width, image.height, w, h);
      ctx.drawImage(image, from.x, from.y, from.w, from.h, x, y, w, h);
      if (ink === 'normal') continue;
      ctx.globalCompositeOperation = ink === 'invert' ? 'difference' : 'source-over';
      ctx.fillStyle = ink === 'invert' ? '#fff' : `rgb(0 0 0 / ${1 - DIM})`;
      ctx.fillRect(x, y, w, h);
      ctx.globalCompositeOperation = 'source-over';
    }
  }

  dispose(): void {
    this.resize(0, 0);
  }
}
