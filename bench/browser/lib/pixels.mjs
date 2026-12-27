// Screenshot analysis. Runs inside a browser page, which already knows how to decode PNG.

async function inPage(page, screenshots, fn, extra = []) {
  return page.evaluate(
    async ([shots, source, args]) => {
      const images = [];
      for (const base64 of shots) {
        const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
        const bitmap = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
        const ctx = new OffscreenCanvas(bitmap.width, bitmap.height).getContext('2d', { willReadFrequently: true });
        ctx.drawImage(bitmap, 0, 0);
        images.push(ctx.getImageData(0, 0, bitmap.width, bitmap.height));
        bitmap.close();
      }
      return new Function(`return (${source})`)()(...images, ...args);
    },
    [screenshots.map((s) => s.toString('base64')), fn.toString(), extra],
  );
}

/**
 * Rows where the background shows through the strip. Takes the same view over two different backgrounds:
 * art looks the same in both, so any pixel that differs is background, however faint.
 * `maxRows` excludes any partially covered physical row at the bottom of a fractional-DPR viewport.
 */
export const countSeamRows = (page, overMagenta, overGreen, maxRows = null) =>
  inPage(
    page,
    [overMagenta, overGreen],
    (a, b, limit) => {
      const end = limit == null ? Math.min(a.height, b.height) : Math.min(a.height, b.height, limit);
      let rows = 0;
      for (let y = 0; y < end; y++) {
        const start = y * a.width * 4;
        let differs = false;
        for (let i = start; i < start + a.width * 4; i++) differs ||= Math.abs(a.data[i] - b.data[i]) > 1;
        if (differs) rows++;
      }
      return rows;
    },
    [maxRows],
  );

/** Mean colour of the middle of the screenshot. */
export const meanColour = (page, screenshot) =>
  inPage(page, [screenshot], ({ data, width, height }) => {
    const sum = [0, 0, 0];
    let n = 0;
    for (let y = Math.floor(height * 0.35); y < height * 0.65; y += 2) {
      for (let x = Math.floor(width * 0.1); x < width * 0.9; x += 2, n++) {
        for (let c = 0; c < 3; c++) sum[c] += data[(y * width + x) * 4 + c];
      }
    }
    return sum.map((s) => s / n);
  });

/** Small thumbprint for comparing two screenshots of the same thing. */
export const thumbprint = (page, screenshot) =>
  inPage(page, [screenshot], ({ data, width, height }) => {
    const out = [];
    for (let gy = 0; gy < 60; gy++) {
      for (let gx = 0; gx < 40; gx++) {
        const i = (Math.floor(((gy + 0.5) / 60) * height) * width + Math.floor(((gx + 0.5) / 40) * width)) * 4;
        out.push(data[i], data[i + 1], data[i + 2]);
      }
    }
    return out;
  });
