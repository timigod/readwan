import type { DeviceCapabilities } from '../../../packages/core/capabilities-contract.ts';
export function device(): DeviceCapabilities {
  const gl = document.createElement('canvas').getContext('webgl2');
  const maxTextureSize = gl?.getParameter(gl.MAX_TEXTURE_SIZE) ?? 0;
  gl?.getExtension('WEBGL_lose_context')?.loseContext();
  return {
    deviceClass: Math.min(innerWidth, innerHeight) < 700 ? 'phone' : innerWidth < 1000 ? 'tablet' : 'desktop',
    isAppleWebKit: /AppleWebKit/.test(navigator.userAgent) && !/Chrome/.test(navigator.userAgent),
    hasWebGPU: !!navigator.gpu,
    hasWebGL2: !!gl,
    maxTextureSize,
    hasOPFS: !!navigator.storage?.getDirectory,
    hasWorker: !!window.Worker,
    opfsSyncAccessHandle: !!navigator.storage?.getDirectory,
    hasIndexedDB: !!window.indexedDB,
    devicePixelRatio,
    prefersReducedMotion: matchMedia('(prefers-reduced-motion: reduce)').matches,
  };
}
