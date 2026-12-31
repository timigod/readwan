import type { PanelSet } from '../../../packages/reader-visual/manifest.ts';

interface Detector extends WebAssembly.Exports {
  memory: WebAssembly.Memory;
  input(width: number, height: number): number;
  detect(width: number, height: number, rtl: number): number;
}

// Each worker owns a single detector. Never retain a view across a call that can grow memory.
let detector: Detector;
self.onmessage = ({ data }) => {
  if (data instanceof ArrayBuffer) {
    detector = new WebAssembly.Instance(new WebAssembly.Module(data)).exports as Detector;
    return;
  }
  const { page, bitmap, rtl }: { page: number; bitmap: ImageBitmap; rtl: boolean } = data;
  const { width, height } = bitmap;
  let panels: PanelSet | null = null;
  try {
    const canvas = new OffscreenCanvas(width, height);
    const context = canvas.getContext('2d', { willReadFrequently: true })!;
    context.drawImage(bitmap, 0, 0);
    const input = detector.input(width, height);
    if (!input) throw Error();
    new Uint8Array(detector.memory.buffer, input, width * height * 4).set(
      context.getImageData(0, 0, width, height).data,
    );
    const output = detector.detect(width, height, Number(rtl));
    if (!output) throw Error();
    const values = new Float32Array(detector.memory.buffer, output);
    const boxes = [];
    let confidence = 1;
    for (let i = 0, at = 2; i < values[0]; i++, at += 5) {
      boxes.push({
        x: values[at],
        y: values[at + 1],
        w: values[at + 2],
        h: values[at + 3],
      });
      confidence = Math.min(confidence, values[at + 4]);
    }
    panels = { boxes, confidence, orderConfidence: values[1] };
  } finally {
    bitmap.close();
    self.postMessage({ page, panels });
  }
};
