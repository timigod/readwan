import type { Rgb } from '../manifest.ts';
import { dataURL } from './data-url.ts';

export interface DecodeRequest {
  id: number;
  url: string;
  archive?: Blob;
  outW: number;
  outH: number;
  sampleEdges: boolean;
  /** How many times to repeat the last row below the image. */
  bleedRows: number;
}

export type DecodeReply =
  | { id: number; bitmap: ImageBitmap; edge: Rgb | null }
  /** `refused`: the network did not give it, and will not give it to the page either. */
  | { id: number; error: string; refused: boolean };

/** Average colour of the outermost columns, used to paint the space beside a webtoon strip. */
function edgeColour(bitmap: ImageBitmap): Rgb {
  const rows = 32;
  const ctx = new OffscreenCanvas(2, rows).getContext('2d', { willReadFrequently: true });
  if (!ctx) return [0, 0, 0];
  ctx.drawImage(bitmap, 0, 0, 1, bitmap.height, 0, 0, 1, rows);
  ctx.drawImage(bitmap, bitmap.width - 1, 0, 1, bitmap.height, 1, 0, 1, rows);
  const px = ctx.getImageData(0, 0, 2, rows).data;
  const sum = [0, 0, 0];
  for (let i = 0; i < px.length; i += 4) {
    for (let c = 0; c < 3; c++) sum[c] = (sum[c] as number) + (px[i + c] as number);
  }
  const mean = (c: number) => Math.round((sum[c] as number) / (rows * 2));
  return [mean(0), mean(1), mean(2)];
}

function withBleed(bitmap: ImageBitmap, rows: number): ImageBitmap {
  const { width, height } = bitmap;
  const canvas = new OffscreenCanvas(width, height + rows);
  const ctx = canvas.getContext('2d', { alpha: false });
  if (!ctx) throw new Error('No 2D context to decode in');
  ctx.drawImage(bitmap, 0, 0);
  ctx.drawImage(bitmap, 0, height - 1, width, 1, 0, height, width, rows);
  bitmap.close();
  return canvas.transferToImageBitmap();
}

/**
 * WebKit draws the next image of the same size into the memory of one it has already handed over. If the
 * page has not used that one yet, it shows the wrong page. A copy is its own.
 */
export const reusesBitmaps = /AppleWebKit/.test(navigator.userAgent) && !/Chrome|Chromium/.test(navigator.userAgent);

async function bitmapOf(bytes: ArrayBuffer, type: string, size: ImageBitmapOptions): Promise<ImageBitmap> {
  try {
    return await createImageBitmap(new Blob([bytes], { type }), size);
  } catch (error) {
    // WebKit can refuse to read any Blob while it is disconnected, even one made from memory.
    // On a page, an image can carry the same bytes in its address.
    if (typeof Image === 'undefined') throw error;
    const image = new Image();
    image.src = dataURL(bytes, type);
    await image.decode();
    return createImageBitmap(image, size);
  }
}

/** Runs in a worker, and on the page when a worker cannot do it. */
export interface DecodeHooks {
  load?(data: DecodeRequest, signal?: AbortSignal): Promise<Response>;
  onRefused?(status: number): void;
}
export async function decode(data: DecodeRequest, hooks: DecodeHooks = {}, signal?: AbortSignal): Promise<DecodeReply> {
  let refused = data.url.startsWith('http');
  try {
    const response = await (hooks.load?.(data, signal) ?? fetch(data.url, { signal }));
    refused = !response.ok;
    if ([401, 403, 404].includes(response.status)) hooks.onRefused?.(response.status);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const type = response.headers.get('Content-Type') ?? '';
    const bytes = await response.arrayBuffer();
    signal?.throwIfAborted();
    const decoded = await bitmapOf(bytes, type, {
      resizeWidth: data.outW,
      resizeHeight: data.outH,
      resizeQuality: 'high',
    });
    const edge = data.sampleEdges ? edgeColour(decoded) : null;
    const bitmap = data.bleedRows > 0 ? withBleed(decoded, data.bleedRows) : decoded;
    return { id: data.id, bitmap, edge };
  } catch (error) {
    return { id: data.id, error: String(error), refused };
  }
}
