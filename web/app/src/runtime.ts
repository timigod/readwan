// What opening a book needs besides this page. It is kept in memory from the first time, or from
// when a book is saved, so that opening a saved book asks the network for nothing. A private
// window has no service worker to answer in its place.
import controllerUrl from './controller.ts?worker&url';
import controllerPage from '../controller.html?raw';
import pdfWorkerUrl from 'pdfjs-dist/legacy/build/pdf.worker.min.mjs?url';
import panelUrl from '../target/wasm32-unknown-unknown/wasm/readwan_panel_cv.wasm?url';
import { dataURL } from '../../../packages/reader-visual/worker/data-url.ts';
import { packed } from './archive';
import { request } from './network';
import type { PdfSource } from '../../../packages/reader-literary/pdf-viewer.ts';
import { bytesOf } from './bytes';
import type { ReadingFormat } from '../../../packages/core/interaction-contract.ts';

let page = new AbortController();
export const unloadSignal = () => page.signal;
for (const type of ['beforeunload', 'pagehide'] as const)
  addEventListener(type, () => page.abort());
addEventListener('pageshow', (event) => {
  if (event.persisted) page = new AbortController();
});

// PDF.js can ask for another range during navigation. WebKit has already stopped
// accepting the internal blob loads that arrayBuffer() starts by then.
export function pdfFile(file: Blob) {
  return {
    size: file.size,
    async read(start: number, end: number) {
      page.signal.throwIfAborted();
      return bytesOf(file, start, end);
    },
  };
}

// Start the first read while the worker boots. A host that ignores ranges
// supplies one reusable copy. PDF.js transfers (detaches) each returned slice.
export async function remotePdf(path: string, length: number | undefined, lifetime: AbortSignal): Promise<PdfSource> {
  const signal = AbortSignal.any([unloadSignal(), lifetime]);
  const options = { credentials: 'same-origin', signal } as const;
  let size = length;
  let whole: ArrayBuffer | undefined;
  if (!size) {
    const head = await request(path, { ...options, method: 'HEAD' }).catch((error) => {
      if (error.status !== 405 && error.status !== 501) throw error;
    });
    size = Number(head?.headers.get('Content-Length'));
  }
  async function range(start: number, end: number) {
    const response = await request(path, { ...options, headers: { Range: `bytes=${start}-${end - 1}` } });
    const bytes = await response.arrayBuffer();
    if (response.status === 200) {
      whole = bytes;
      size = bytes.byteLength;
      return;
    }
    const span = response.headers.get('Content-Range')?.match(/^bytes (\d+)-(\d+)\/(\d+)$/);
    if (response.status !== 206 || !span || +span[1] !== start || +span[2] !== Math.min(end, +span[3]) - 1 ||
        bytes.byteLength !== +span[2] - start + 1 || (size && +span[3] !== size)) throw Error('Invalid PDF range');
    size = +span[3];
    return bytes;
  }
  const chunk = 1 << 18;
  let first = await range(0, Math.min(size || Infinity, chunk));
  if (!size || !Number.isSafeInteger(size)) throw Error('Invalid PDF length');
  // The cross-reference table normally sits in the final chunk. Fetch it
  // during worker initialization, once we know the host honors ranges.
  const tail = Math.floor((size - 1) / chunk) * chunk;
  let last = first && tail ? range(tail, size) : undefined;
  last?.catch(() => {});
  return {
    size,
    async read(start, end) {
      signal.throwIfAborted();
      if (!start && first?.byteLength === end) {
        const bytes = first;
        first = undefined;
        return bytes;
      }
      if (whole) return whole.slice(start, end);
      if (last && start === tail && end === size) {
        const pending = last;
        last = undefined;
        return (await pending) ?? whole!.slice(start, end);
      }
      return (await range(start, end)) ?? whole!.slice(start, end);
    },
  };
}

const PDF_PACK = '/assets/pdf.pack';
const held = new Map<string, Promise<ArrayBuffer>>();
function hold(url: string) {
  let bytes = held.get(url);
  if (!bytes) {
    bytes = fetch(url).then((r) => {
      if (!r.ok) throw Error();
      return r.arrayBuffer();
    });
    held.set(url, bytes);
    bytes.catch(() => held.delete(url));
  }
  return bytes;
}
export const pdfViewer = () => import('./pdf');
export const panelDetector = () => hold(panelUrl);

/** Get everything a kind of book needs to open. Pictures need nothing more than the app. */
export async function prepare(format: ReadingFormat) {
  if (format === 'epub') await hold(controllerUrl);
  if (format === 'pdf') {
    void panelDetector().catch(() => {});
    await Promise.all([pdfViewer(), hold(pdfWorkerUrl), hold(PDF_PACK)]);
  }
}

/** The trusted page that lays out an EPUB, whole. Its own script is the only one that may run. */
export async function controller() {
  const code = new TextDecoder().decode(await hold(controllerUrl));
  const parts: Record<string, string> = {
    APP_ORIGIN: location.origin,
    // Not randomUUID, which a plain http address does not have.
    NONCE: btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16)))),
    // Neither may appear inside a script element. In a string or a pattern this means the same.
    CONTROLLER: code.replaceAll(/<(?=!--|\/script)/gi, '\\x3c'),
  };
  return controllerPage.replaceAll(/__(APP_ORIGIN|NONCE|CONTROLLER)__/g, (_, name) => parts[name]);
}

const started = (url: string) =>
  new Promise<Worker>((resolve, reject) => {
    const worker = new Worker(url, { type: 'module' });
    // It says so once it is ready.
    worker.addEventListener('message', () => resolve(worker), { once: true });
    worker.addEventListener(
      'error',
      () => {
        worker.terminate();
        reject(Error());
      },
      { once: true },
    );
  });
export async function pdfWorker() {
  const code = await hold(pdfWorkerUrl);
  page.signal.throwIfAborted();
  const url = URL.createObjectURL(new Blob([code], { type: 'text/javascript' }));
  try {
    // A disconnected WebKit takes only the second.
    return await started(url).catch(() => {
      page.signal.throwIfAborted();
      return started(dataURL(code, 'text/javascript'));
    });
  } finally {
    URL.revokeObjectURL(url);
  }
}
/** One of the fonts, character maps and decoders of PDF.js. */
export const pdfAsset = (path: string) =>
  hold(PDF_PACK)
    .then((pack) => packed(pack, path))
    .catch(async () => new Uint8Array((await hold('/assets/pdf/' + path)).slice(0)));
/** Whether those are here already. */
export const holdsPdfAssets = () => held.has(PDF_PACK);
