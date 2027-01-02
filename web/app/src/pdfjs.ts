import { getDocument as load } from 'pdfjs-dist/legacy/build/pdf.mjs';
export * from 'pdfjs-dist/legacy/build/pdf.mjs';

// WebKit can decode a solid JPEG to an empty frame. Use PDF.js's own
// decoder for admission, the reader and covers so they see the same pixels.
export const getDocument: typeof load = (options) => load({ ...options, isImageDecoderSupported: false });
