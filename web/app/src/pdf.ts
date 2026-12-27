// Everything that needs PDF.js, in one file of the built app.
import { getDocument, PDFDataRangeTransport, PDFWorker } from 'pdfjs-dist';
import type { PdfSource } from '../../spikes/literary/pdf-viewer.ts';
export { PdfViewer } from '../../spikes/literary/pdf-viewer.ts';

const FOLDERS = { cMapUrl: 'cmaps/', standardFontDataUrl: 'standard_fonts/', wasmUrl: 'wasm/' };

/** The title, writer and first page of a PDF, read from only the parts of it that hold them. */
export async function pdfDetails(
  { size, read }: PdfSource,
  port: Worker,
  asset: (path: string) => Promise<Uint8Array>,
  width: number,
) {
  const failed = Promise.withResolvers<never>();
  failed.promise.catch(() => {});
  // A file that never ends would keep every later one waiting.
  const late = setTimeout(failed.reject, 30_000);
  const range = new (class extends PDFDataRangeTransport {
    override requestDataRange(start: number, end: number) {
      read(start, end).then((bytes) => this.onDataRange(start, new Uint8Array(bytes!)), failed.reject);
    }
  })(size, null);
  const worker = PDFWorker.create({ port });
  const task = getDocument({
    range,
    worker,
    rangeChunkSize: 1 << 18,
    disableAutoFetch: true,
    disableStream: true,
    useWorkerFetch: false,
    BinaryDataFactory: class {
      fetch({ kind, filename }: { kind: keyof typeof FOLDERS; filename: string }) {
        return asset(FOLDERS[kind] + filename);
      }
    },
    cMapUrl: FOLDERS.cMapUrl,
    standardFontDataUrl: FOLDERS.standardFontDataUrl,
    wasmUrl: FOLDERS.wasmUrl,
    disableWorkerRendering: true,
    enableXfa: false,
    maxImageSize: 64 * 1024 * 1024,
    verbosity: 0,
  });
  const reading = (async () => {
    const file = await task.promise;
    const { info, metadata } = await file.getMetadata();
    const { Title, Author } = info as { Title?: string; Author?: string };
    const canvas = document.createElement('canvas');
    let drawn = true;
    try {
      const page = await file.getPage(1);
      const viewport = page.getViewport({ scale: width / page.getViewport({ scale: 1 }).width });
      canvas.width = width;
      canvas.height = Math.round(viewport.height);
      await page.render({ canvas, viewport }).promise;
    } catch {
      // The title is still worth having.
      drawn = false;
    }
    return {
      title: Title || metadata?.get('dc:title') || undefined,
      creator: Author || [metadata?.get('dc:creator') ?? []].flat().join(', '),
      pageCount: file.numPages,
      page: drawn ? canvas : undefined,
    };
  })();
  try {
    return await Promise.race([reading, failed.promise]);
  } finally {
    clearTimeout(late);
    reading.catch(() => {});
    void task.destroy().catch(() => {});
  }
}
