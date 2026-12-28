// Runs before the app in every benchmark page. Watches the browser's own image objects, so the leak count
// does not depend on the app's bookkeeping, and records frame times.
(() => {
  const bitmaps = [];
  const textures = [];
  const canvases = new Set();

  const NativeWorker = window.Worker;
  window.Worker = class extends NativeWorker {
    constructor(...args) {
      super(...args);
      this.addEventListener('message', ({ data }) => {
        if (data?.bitmap instanceof ImageBitmap) bitmaps.push(data.bitmap);
      });
    }
    // The decoder is built into the page's own script, so it has no address to complete a short one from. The app
    // gives it whole addresses. This page's fixtures have short ones, and are completed here.
    postMessage(message, ...rest) {
      const whole = message?.url?.startsWith('/') ? { ...message, url: new URL(message.url, location.href).href } : message;
      super.postMessage(whole, ...rest);
    }
  };

  const gl = WebGL2RenderingContext.prototype;
  const { createTexture, deleteTexture } = gl;
  gl.createTexture = function () {
    const texture = createTexture.call(this);
    textures.push({ texture, live: true });
    return texture;
  };
  gl.deleteTexture = function (texture) {
    deleteTexture.call(this, texture);
    // Ask the driver rather than assume the delete worked. A lost context has freed everything already.
    const entry = textures.find((t) => t.texture === texture);
    if (entry) entry.live = this.isTexture(texture);
  };
  if (window.GPUDevice) {
    const create = GPUDevice.prototype.createTexture;
    GPUDevice.prototype.createTexture = function (...args) {
      const texture = create.apply(this, args);
      const entry = { texture, live: true };
      textures.push(entry);
      const destroy = texture.destroy.bind(texture);
      texture.destroy = () => {
        entry.live = false;
        destroy();
      };
      return texture;
    };
  }
  const { getContext } = HTMLCanvasElement.prototype;
  HTMLCanvasElement.prototype.getContext = function (...args) {
    canvases.add(this);
    return getContext.apply(this, args);
  };

  const frames = { times: null };
  const tick = (t) => {
    if (!frames.times) return;
    frames.times.push(t);
    requestAnimationFrame(tick);
  };

  window.__bench = {
    /** What the browser still holds. A closed or transferred ImageBitmap reports width 0. */
    live: () => ({
      bitmaps: bitmaps.filter((b) => b.width > 0).length,
      textures: textures.filter((t) => t.live).length,
      canvases: [...canvases].filter((c) => c.width * c.height > 0).length,
      seen: { bitmaps: bitmaps.length, textures: textures.length, canvases: canvases.size },
    }),
    /** Drops the ledger's own references, which would otherwise count as retained memory. */
    forget: () => {
      bitmaps.length = 0;
      textures.length = 0;
      canvases.clear();
    },
    startFrames: () => {
      frames.times = [];
      requestAnimationFrame(tick);
    },
    stopFrames: () => {
      const { times } = frames;
      frames.times = null;
      return times.slice(1).map((t, i) => t - times[i]);
    },
    /** Waits for the reader to be 'settled' (nothing left to load) or 'complete' (nothing missing on screen). */
    settled: (what = 'settled') =>
      new Promise((resolve, reject) => {
        const started = performance.now();
        let calm = 0;
        const check = () => {
          calm = window.__spike.reader?.[what] ? calm + 1 : 0;
          if (calm >= 3) resolve();
          else if (performance.now() - started > 15000) reject(new Error('Reader did not settle in 15 s'));
          else requestAnimationFrame(check);
        };
        // Two frames first: a scroll is reported in one and acted on in the next.
        requestAnimationFrame(() => requestAnimationFrame(check));
      }),
  };
})();
