import type { PanelSet } from '../../../packages/reader-visual/manifest.ts';
import { confidentPanels } from '../../../packages/reader-visual/rules/views.ts';
import PanelWorker from './pdf-panels.worker.ts?worker&inline';
import { panelDetector } from './runtime';

/** Only geometry outlives a preview. Failure leaves ordinary PDF reading available. */
export function pdfPanels(rtl: boolean, signal: AbortSignal, found: (page: number) => void) {
  const pages = new Map<number, PanelSet | null>();
  const pending = new Set<number>();
  let worker: Worker | undefined;
  let stopped = false;
  function stop() {
    stopped = true;
    worker?.terminate();
  }
  signal.addEventListener('abort', stop, { once: true });
  async function probe(page: number, canvas: HTMLCanvasElement) {
    if (stopped || pages.has(page) || pending.has(page)) return;
    pending.add(page);
    try {
      const wasm = await panelDetector();
      if (stopped || !canvas.width) {
        pending.delete(page);
        return;
      }
      if (!worker) {
        worker = new PanelWorker();
        worker.postMessage(wasm);
        worker.onerror = stop;
        worker.onmessage = ({ data }) => {
          pending.delete(data.page);
          pages.set(data.page, data.panels);
          found(data.page);
        };
      }
      const bitmap = await createImageBitmap(canvas);
      if (stopped) return bitmap.close();
      worker.postMessage({ page, bitmap, rtl }, [bitmap]);
    } catch {
      pending.delete(page);
    }
  }
  return {
    probe,
    boxes(page: number) {
      const boxes = confidentPanels(pages.get(page) ?? null);
      return boxes && boxes.length >= 2 ? boxes : null;
    },
  };
}
