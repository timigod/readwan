import { Canvas2dBackend } from './canvas2d.ts';
import type { Backend, BackendKind } from './types.ts';
import { WebGl2Backend } from './webgl2.ts';
import { WebGpuBackend } from './webgpu.ts';

/** Null when `kind` is unavailable. Software GPU emulation counts as unavailable unless forced: 2D is faster. */
async function tryBackend(
  kind: BackendKind,
  canvas: HTMLCanvasElement,
  forced: boolean,
  onLost: () => void,
): Promise<Backend | null> {
  if (kind === 'webgpu') return WebGpuBackend.create(canvas, forced, onLost);
  if (kind === 'webgl2') return WebGl2Backend.create(canvas, forced, onLost);
  return Canvas2dBackend.create(canvas);
}

/** Opens a backend on a fresh canvas (a canvas can only ever have one context type). */
export async function openBackend(
  choice: BackendKind | 'auto',
  exclude: ReadonlySet<BackendKind>,
  onLost: () => void,
): Promise<{ canvas: HTMLCanvasElement; backend: Backend }> {
  // A forced backend that has already been lost falls back like any other.
  const forced = choice !== 'auto' && !exclude.has(choice);
  const order: BackendKind[] = forced ? [choice] : ['webgpu', 'webgl2', '2d'];
  for (const kind of order) {
    if (exclude.has(kind)) continue;
    const canvas = document.createElement('canvas');
    const backend = await tryBackend(kind, canvas, forced, onLost).catch((error: unknown) => {
      console.warn(`${kind} is not usable here:`, error);
      return null;
    });
    if (backend) return { canvas, backend };
    canvas.width = 0;
    canvas.height = 0;
  }
  throw new Error(`No drawing backend available (asked for ${choice})`);
}
