import type { CropPlan } from './slice.ts';

export interface CroppedImage {
  pages: number[];
  dataUrl: string;
}

/** The caller supplies original decoded page assets. Display canvases are never accepted. */
type Original = HTMLImageElement | ImageBitmap;

function surface(width: number, height: number) {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d', { alpha: false });
  if (!context) throw Error('Could not open the picture.');
  context.fillStyle = '#fff';
  context.fillRect(0, 0, width, height);
  return context;
}

export function cropUninvertedRegion(
  plan: CropPlan,
  originals: ReadonlyMap<number, Original>,
  type: 'image/jpeg' | 'image/png' = 'image/jpeg',
): CroppedImage {
  const { output, pieces, width, height } = plan;
  const pixels = surface(width, height);
  try {
    for (const piece of pieces) {
      const image = originals.get(piece.page);
      if (
        !image ||
        !(
          image instanceof HTMLImageElement ||
          (typeof ImageBitmap !== 'undefined' && image instanceof ImageBitmap)
        )
      )
        throw Error('Use the original page.');
      const actualWidth = image instanceof HTMLImageElement ? image.naturalWidth : image.width;
      const actualHeight = image instanceof HTMLImageElement ? image.naturalHeight : image.height;
      if (actualWidth !== piece.width || actualHeight !== piece.height) throw Error('Page size changed.');
      const { x, y, w, h } = piece.source;
      pixels.imageSmoothingEnabled = false;
      pixels.drawImage(image, x, y, w, h, 0, piece.top, w, h);
      for (const mask of piece.masks) pixels.fillRect(mask.x - x, piece.top + mask.y - y, mask.w, mask.h);
    }
    // The resize filter can only sample already cropped, opaque pixels.
    const resized = surface(output.width, output.height);
    try {
      resized.imageSmoothingEnabled = true;
      resized.imageSmoothingQuality = 'high';
      resized.drawImage(pixels.canvas, 0, 0, output.width, output.height);
      const pages = pieces.map((p) => p.page);
      // Include base64 overhead and reserve space for the rest of the question.
      for (const quality of [0.92, 0.8, 0.6, 0.4]) {
        const dataUrl = resized.canvas.toDataURL(quality === 0.92 ? type : 'image/jpeg', quality);
        if (dataUrl.startsWith('data:image/') && dataUrl.length <= 1_900_000) return { pages, dataUrl };
      }
      throw Error('Select a smaller area.');
    } finally {
      resized.canvas.width = 0;
    }
  } finally {
    pixels.canvas.width = 0;
  }
}
