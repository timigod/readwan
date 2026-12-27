import type { Rgb } from '../fixtures/spec.ts';

export interface DecodeRequest {
  id: number;
  url: string;
  outW: number;
  outH: number;
  sampleEdges: boolean;
  /** How many times to repeat the last row below the image. */
  bleedRows: number;
}

export type DecodeReply = { id: number; bitmap: ImageBitmap; edge: Rgb | null } | { id: number; error: string };

/** The worker-side globals used here; the DOM and WebWorker type libraries cannot be loaded together. */
const worker = self as unknown as {
  onmessage: (e: MessageEvent<DecodeRequest>) => void;
  postMessage(reply: DecodeReply, transfer?: Transferable[]): void;
};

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
  if (!ctx) throw new Error('No 2D context in the decode worker');
  ctx.drawImage(bitmap, 0, 0);
  ctx.drawImage(bitmap, 0, height - 1, width, 1, 0, height, width, rows);
  bitmap.close();
  return canvas.transferToImageBitmap();
}

/**
 * WebKit draws the next image of the same size into the memory of one it has already handed over. If the
 * page has not used that one yet, it shows the wrong page. A copy is its own.
 */
const reusesBitmaps = /AppleWebKit/.test(navigator.userAgent) && !/Chrome|Chromium/.test(navigator.userAgent);

worker.onmessage = async ({ data }) => {
  try {
    const response = await fetch(data.url);
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const decoded = await createImageBitmap(await response.blob(), {
      resizeWidth: data.outW,
      resizeHeight: data.outH,
      resizeQuality: 'high',
    });
    const edge = data.sampleEdges ? edgeColour(decoded) : null;
    const bitmap = data.bleedRows > 0 ? withBleed(decoded, data.bleedRows) : decoded;
    const reply: DecodeReply = { id: data.id, bitmap, edge };
    if (reusesBitmaps) {
      worker.postMessage(reply);
      bitmap.close();
    } else worker.postMessage(reply, [bitmap]);
  } catch (error) {
    worker.postMessage({ id: data.id, error: String(error) } satisfies DecodeReply);
  }
};
