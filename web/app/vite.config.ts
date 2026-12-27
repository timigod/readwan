import { defineConfig, type Plugin } from 'vite';
import { resolve } from 'node:path';

// The spike uses a fixed fixture directory. Keep its engine, decode workers and
// memory policy intact, substituting publication URLs at the build boundary.
// Every substitution must land: one that silently stops matching would ship a reader
// without its chapter policy, or one that loads fixtures.
function swap(file: string, code: string, pairs: [from: string, to: string][]) {
  for (const [from, to] of pairs) {
    if (!code.includes(from)) throw new Error(`${file} changed. Update vite.config.ts: ${from}`);
    code = code.replace(from, () => to);
  }
  return code;
}
const from = (name: string, file: string) =>
  `import {${name}} from ${JSON.stringify(resolve(import.meta.dirname, 'src', file))};\n`;

const edits: Record<string, (code: string, file: string) => string> = {
  '/visual/src/engine/strip.ts': (code, file) =>
    swap(file, code, [
      // Reuse the strip's pre-paint scroll sample. Measuring its column after
      // mounting canvases would force Safari to lay out newly decoded slices.
      [
        'this.#options.onProgress(this.#anchor, (pages[this.#anchor.index] as FixturePage).chapter);',
        `const travel = Math.max(1, Math.round(boundaries.at(-1) / dpr) - Math.round(this.#viewportPx / dpr));
           this.#options.onProgress(this.#anchor, pages[this.#anchor.index].chapter, Math.min(1, Math.max(0, top / travel)));`,
      ],
      ['`/fixtures/${page.file}`', 'page.file'],
    ]),
  '/visual/src/engine/paged.ts': (code, file) =>
    swap(file, code, [
      ['`/fixtures/${page.file}`', 'page.file'],
      [
        'if (e.repeat)',
        'if (e.repeat || e.defaultPrevented || (e.target instanceof Element && e.target.closest("input,button,textarea,select")))',
      ],
      // Turning the device over keeps the panel being read, not only its page. So does another theme.
      [
        'this.#view = options.startPage;',
        'this.#view = options.startPage;\n    this.#panel = options.startPanel ?? null;',
      ],
      [
        "v.includes(anchorPage)),\n      'first',",
        "v.includes(anchorPage)),\n      this.#panel ?? 'first',",
      ],
      [
        "(at === 'first' ? 0 : panels.length - 1)",
        "(typeof at === 'number' ? at : at === 'first' ? 0 : panels.length - 1)",
      ],
      // Between the panels and the whole page the camera moves. What is decoded stays, so the
      // screen is never empty. Only a pair of pages has to be laid out again.
      [
        '  goTo(page: number): void {',
        `  guide(on: boolean): void {
    this.#options.guided = on;
    this.#panel = null;
    const { format, pages } = this.#manifest;
    const pairs = resolveFitPolicy(format, this.#options.device, this.#vw, this.#vh).layout === 'spread';
    if (pairs || this.#views.length < pages.length) return this.#layout(this.page);
    this.#panel = this.#panels(this.#view) && 0;
    this.#aim(this.#restPose(), false);
    this.#request();
    this.#options.onProgress(this.page, pages.length);
  }

  goTo(page: number): void {`,
      ],
    ]),
  // WebKit rejects even the fork's synthetic probe event in a scriptless
  // frame. Use its documented WebKit listener mode with the publication CSP.
  // Chromium has the same user agent prefix, and headless has no `window.chrome`.
  '/foliate-fork/sandbox.js': (code, file) =>
    swap(file, code, [
      [
        'const probe = async () => {',
        `const probe = async () => {
      if (/AppleWebKit/.test(navigator.userAgent) && !/Chrome|Chromium/.test(navigator.userAgent)) return 'allow-same-origin allow-scripts'
    `,
      ],
    ]),
  '/visual/src/engine/resident-set.ts': (code, file) =>
    from('archiveFor', 'visual.ts') +
    swap(file, code, [['return request;', 'return { ...request, archive: archiveFor(url) };']]),
  '/visual/src/worker/decode.ts': (code, file) =>
    from('pageResponse', 'archive.ts') +
    swap(file, code, [
      ['fetch(data.url)', 'pageResponse(data)'],
      [
        'if (!response.ok) throw',
        `if ([401,403,404].includes(response.status)) new BroadcastChannel('readwan-access').postMessage(response.status);
      if (!response.ok) throw`,
      ],
    ]),
  // The files of a book also have to reach the page while the browser reads no Blobs.
  '/literary/src/archive-client.ts': (code, file) =>
    from('kept', 'bytes.ts') + swap(file, code, [['new Blob([bytes], { type })', 'kept(bytes, type)']]),
  '/foliate-fork/epub.js': (code, file) =>
    from('addressesChanged, resourceURL', 'chapter.ts') +
    from('bytesOf, kept', 'bytes.ts') +
    swap(file, code, [
      ['await blob.slice(0, length).arrayBuffer()', 'await bytesOf(blob)'],
      ['new Blob([array, blob.slice(length)], { type: blob.type })', 'kept(array.buffer, blob.type)'],
      ['URL.createObjectURL(new Blob([newData], { type: newType }))', 'await resourceURL(newData, newType)'],
      [
        'this.#queue.then(() => this.loadItem(item))',
        `this.#queue.then(async () => {
          if (await addressesChanged())
            for (const made of [this.#cache, this.#refCount, this.#children]) made.clear();
          return this.loadItem(item);
        })`,
      ],
    ]),
  '/foliate-fork/paginator.js': (code, file) =>
    from('chapterFor', 'chapter.ts') +
    swap(file, code, [
      // Do not synchronously resize a frame during its own resize delivery.
      [
        'new ResizeObserver(() => this.expand())',
        'new ResizeObserver(() => requestAnimationFrame(() => this.expand()))',
      ],
      [
        'new ResizeObserver(() => this.render())',
        'new ResizeObserver(() => requestAnimationFrame(() => this.render()))',
      ],
      [
        'this.#observer.observe(chapter.container)',
        'requestAnimationFrame(() => { if (!chapter.destroyed) this.#observer.observe(chapter.container) })',
      ],
      [
        'async load(src, afterLoad, beforeRender) {',
        'async load(src, afterLoad, beforeRender) { const chapter = await chapterFor(src); src = chapter.url;',
      ],
      ['this.#iframe.src = src', 'chapter.show(this.#iframe)'],
    ]),
  '/foliate-fork/fixed-layout.js': (code, file) =>
    from('chapterFor', 'chapter.ts') +
    swap(file, code, [
      [
        'new ResizeObserver(() => this.#render())',
        'new ResizeObserver(() => requestAnimationFrame(() => this.#render()))',
      ],
      [
        'const src = srcOptionIsString ? srcOption : srcOption?.src',
        'const page = await chapterFor(srcOptionIsString ? srcOption : srcOption?.src); const src = page.url',
      ],
      ['iframe.src = src', 'page.show(iframe)'],
    ]),
  '/literary/src/epub-renderer.ts': (code, file) =>
    from('observeChapter', 'illustration.ts') +
    swap(file, code, [
      ["from './theme.ts'", 'from ' + JSON.stringify(resolve(import.meta.dirname, 'src/book-theme.ts'))],
      [
        'listenToChapter(detail.doc, detail.index, opened);',
        "listenToChapter(detail.doc, detail.index, opened); observeChapter(detail.doc, (open) => send({ type: 'illustration', open }));",
      ],
    ]),
};

// Shared with the workers, which are bundled while the pages that start them are.
const missed = new Set(Object.keys(edits));
function readers(main = false): Plugin {
  return {
    name: 'publication-sources',
    enforce: 'pre',
    transform(code, id) {
      const file = Object.keys(edits).find((name) => id.endsWith(name));
      if (!file) return;
      missed.delete(file);
      return edits[file](code, file);
    },
    generateBundle() {
      if (main && missed.size) throw new Error(`Never built: ${[...missed].join(', ')}. Update vite.config.ts`);
    },
  };
}
export default defineConfig({
  base: '/',
  resolve: { dedupe: ['@zip.js/zip.js', 'pdfjs-dist', '@noble/hashes'] },
  plugins: [readers(true)],
  // Each is one file: a worker or the EPUB page cannot go back for more without a connection.
  worker: {
    format: 'es',
    plugins: () => [readers()],
    rollupOptions: { output: { codeSplitting: false } },
  },
  build: {
    target: 'es2023',
    assetsInlineLimit: 0,
    modulePreload: { polyfill: false },
    rollupOptions: { input: ['index.html', 'signin.html', 'invite.html'] },
  },
});
