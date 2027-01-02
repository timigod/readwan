export { pdfPanels } from './pdf-panels';
// Everything that needs PDF.js, in one file of the built app.
import {
  AnnotationMode,
  getDocument,
  PDFDataRangeTransport,
  PDFWorker,
  Util,
  type PageViewport,
  type PDFDocumentProxy,
} from 'pdfjs-dist';
import { renderedPages, structuralPdf } from '../../../packages/cli/pdf.ts';
import type { PdfPiece } from './companion/slice.ts';
import { PDF_FRONT_PAGES, pdfDistributionNotice, pdfNoticePages } from './positions';
import { bookDetails, pdfTitle } from './publication';
import { pdfPageText, pdfTitles, type PdfSource } from '../../../packages/reader-literary/pdf-viewer.ts';
export { PdfViewer } from '../../../packages/reader-literary/pdf-viewer.ts';

const FOLDERS = { cMapUrl: 'cmaps/', standardFontDataUrl: 'standard_fonts/', wasmUrl: 'wasm/' };

/** Opens a file to read from, apart from the one on the screen. Only the parts that are asked for are read. */
function openFile({ size, read }: PdfSource, port: Worker, asset: (path: string) => Promise<Uint8Array>, stopAtErrors = false) {
  const failed = Promise.withResolvers<never>();
  failed.promise.catch(() => {});
  const range = new (class extends PDFDataRangeTransport {
    override requestDataRange(start: number, end: number) {
      read(start, end).then((bytes) => this.onDataRange(start, new Uint8Array(bytes!)), failed.reject);
    }
  })(size, null);
  const worker = PDFWorker.create({ port });
  const task = getDocument({
    range,
    stopAtErrors,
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
  return { task, failed };
}
async function pdfCredits(file: PDFDocumentProxy, fallback: string, fileStem?: string) {
  const fields = await file.getMetadata();
  const { Author } = fields.info as { Author?: string };
  const title = pdfTitle(pdfTitles(fields), fallback, fileStem);
  const creator = Author || [fields.metadata?.get('dc:creator') ?? []].flat().join(', ');
  return bookDetails({ title }, title, creator);
}

/** Use the same range reader and worker as the PDF viewer before storing any bytes. */
export async function readablePages(
  source: PdfSource,
  port: Worker,
  asset: (path: string) => Promise<Uint8Array>,
  fallback: string,
  fileStem: string,
) {
  const { task, failed } = openFile(source, port, asset, true);
  let late = setTimeout(failed.reject, 30_000);
  const progress = () => {
    clearTimeout(late);
    late = setTimeout(failed.reject, 30_000);
  };
  try {
    const check = async (file: PDFDocumentProxy) => {
      if ((await structuralPdf(source, { progress })) !== file.numPages) throw Error('Invalid PDF contents');
      const pageCount = await renderedPages(file, document.createElement('canvas'), AnnotationMode.DISABLE, progress);
      // Keep the credit with the first saved record, even if cover rendering fails later.
      const credits = await pdfCredits(file, fallback, fileStem).catch(() => ({ title: fallback }));
      return { pageCount, ...credits };
    };
    return await Promise.race([task.promise.then(check), failed.promise]);
  } finally {
    clearTimeout(late);
    void task.destroy().catch(() => {});
  }
}

async function draw(file: PDFDocumentProxy, number: number, scaleFor: (size: PageViewport) => number) {
  const page = await file.getPage(number);
  const viewport = page.getViewport({ scale: scaleFor(page.getViewport({ scale: 1 })) });
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(viewport.width);
  canvas.height = Math.round(viewport.height);
  await page.render({ canvas, viewport }).promise;
  page.cleanup();
  return canvas;
}

/** Text extraction can fail independently of painting. Keep page numbers even for missing text. */
export async function pdfFrontMatter(
  title: unknown,
  count: number,
  pageText: (page: number) => Promise<string>,
) {
  const read = (number: number) => pageText(number).catch(() => '');
  if (!pdfDistributionNotice(await read(1))) return;
  const later = [];
  for (let number = 2; number <= Math.min(count, PDF_FRONT_PAGES); number++) later.push(await read(number));
  return pdfNoticePages(title, later);
}

/** The title, writer and cover of a PDF, read from only the parts of it that hold them. */
export async function pdfDetails(
  source: PdfSource,
  port: Worker,
  asset: (path: string) => Promise<Uint8Array>,
  width: number,
  bookTitle: string,
  fileStem?: string,
) {
  const { task, failed } = openFile(source, port, asset);
  // A file that never ends would keep every later one waiting.
  const late = setTimeout(failed.reject, 30_000);
  const reading = (async () => {
    const file = await task.promise;
    const { title, creator } = await pdfCredits(file, bookTitle, fileStem);
    const front = await pdfFrontMatter(title, file.numPages, (number) => pdfPageText(file, number));
    return {
      title,
      creator,
      pageCount: file.numPages,
      // The title is still worth having without it.
      page: await draw(file, front?.cover ?? 1, (size) => width / size.width).catch(() => undefined),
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

const PICTURE = 2048;
/** The words and the look of single pages, to go along with a question. */
export async function openPages(
  source: PdfSource,
  port: Worker,
  asset: (path: string) => Promise<Uint8Array>,
) {
  const { task, failed } = openFile(source, port, asset);
  const file = await Promise.race([task.promise, failed.promise]);
  const within = <T>(work: Promise<T>) => Promise.race([work, failed.promise]);
  return {
    /** The words of a page and where they stand on it, as parts of its width and height. */
    pieces: (number: number) =>
      within(
        (async (): Promise<PdfPiece[]> => {
          const page = await file.getPage(number);
          const { items } = await page.getTextContent();
          const { width, height, transform } = page.getViewport({ scale: 1 });
          page.cleanup();
          return items.flatMap((item) => {
            if (!('str' in item) || !item.str.trim()) return [];
            const [, , , , x, y] = Util.transform(transform, item.transform);
            const tall = Math.hypot(item.transform[2], item.transform[3]);
            return [
              {
                text: item.str,
                x: x / width,
                y: (y - tall) / height,
                w: item.width / width,
                h: tall / height,
              },
            ];
          });
        })(),
      ),
    picture: (number: number) =>
      within(
        (async () => {
          const canvas = await draw(file, number, ({ width, height }) => PICTURE / Math.max(width, height));
          const picture = await createImageBitmap(canvas);
          canvas.width = 0;
          return picture;
        })(),
      ),
    async close() {
      await task.destroy().catch(() => {});
      port.terminate();
    },
  };
}
