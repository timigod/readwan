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
    swap(file, code, [['`/fixtures/${page.file}`', 'page.file']]),
  '/visual/src/engine/paged.ts': (code, file) =>
    from('ownKeys', 'rules.ts') +
    swap(file, code, [
      ['`/fixtures/${page.file}`', 'page.file'],
      // A turn past the last page leads to what comes after the book.
      [
        'if (view < 0 || view >= this.#views.length) return;\n    this.#pendingInput',
        `if (view >= this.#views.length) this.#options.onPastEnd?.();
    if (view < 0 || view >= this.#views.length) return;
    this.#pendingInput`,
      ],
      [
        '      this.#settle(from);\n      if (step === 0)',
        '      this.#settle(from);\n      if (step > 0) this.#options.onPastEnd?.();\n      if (step === 0)',
      ],
      [
        'if (e.repeat)',
        'if (e.repeat || e.defaultPrevented || (e.target instanceof Element && e.target.closest(ownKeys(e.code))))',
      ],
      // Turning the device over keeps the panel being read, not only its page. So does another theme.
      [
        '  #panel: number | null = null;',
        '  #panel: number | null = null;\n  #savedPanel: { page: number; panel: number } | null = null;',
      ],
      [
        'this.#view = options.startPage;',
        'this.#view = options.startPage;\n    this.#panel = options.startPanel ?? null;',
      ],
      ["v.includes(anchorPage)),\n      'first',", "v.includes(anchorPage)),\n      this.#panel ?? 'first',"],
      [
        '  #enter(view: number, at: \'first\' | \'last\', forward = false): void {\n    this.#view = view;',
        `  #enter(view: number, at: 'first' | 'last' | number, forward = false): void {
    if (this.#savedPanel && !this.#views[view]?.includes(this.#savedPanel.page)) this.#savedPanel = null;
    this.#view = view;`,
      ],
      [
        "(at === 'first' ? 0 : panels.length - 1)",
        "(typeof at === 'number' ? Math.min(panels.length - 1, Math.max(0, at)) : at === 'first' ? 0 : panels.length - 1)",
      ],
      // Between the panels and the whole page the camera moves. What is decoded stays, so the
      // screen is never empty. Only a pair of pages has to be laid out again.
      [
        '  goTo(page: number): void {',
        `  guide(on: boolean): void {
    if (!on && this.#panel !== null) this.#savedPanel = { page: this.page, panel: this.#panel };
    const keep = on && this.#savedPanel && this.view.includes(this.#savedPanel.page) ? this.#savedPanel : null;
    if (on) this.#savedPanel = null;
    this.#options.guided = on;
    this.#panel = keep ? keep.panel : null;
    const { format, pages } = this.#manifest;
    const pairs = resolveFitPolicy(format, this.#options.device, this.#vw, this.#vh).layout === 'spread';
    if (pairs || this.#views.length < pages.length) return this.#layout(keep ? keep.page : this.page);
    const panels = this.#panels(this.#view);
    this.#panel = panels ? (keep ? Math.min(panels.length - 1, keep.panel) : 0) : null;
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
  '/literary/pdf-viewer.ts': (code, file) =>
    from('paperWidth, printed', 'rules.ts') +
    swap(file, code, [
      // On a wide screen a page keeps a width that is comfortable to read, in the middle.
      [
        'return (this.#scroller.clientWidth / (page.width * page.crop.w)) * this.#zoom;',
        `const { clientWidth, clientHeight } = this.#scroller;
    const wide = page.width * page.crop.w;
    return (paperWidth(clientWidth, clientHeight, wide / (page.height * page.crop.h)) / wide) * this.#zoom;`,
      ],
      [
        "Object.assign(page.element.style, { top: `${top}px`, left: '0',",
        "Object.assign(page.element.style, { top: `${top}px`, left: '50%', translate: '-50%',",
      ],
      [
        'const middle = (scrollLeft + clientWidth / 2) / this.#zoom;',
        'const middle = (scrollLeft + clientWidth / 2 - this.#column.offsetLeft) / this.#zoom;',
      ],
      [
        'this.#scroller.scrollLeft = middle * next - clientWidth / 2;',
        'this.#scroller.scrollLeft = middle * next - clientWidth / 2 + this.#column.offsetLeft;',
      ],
      [
        'const left = (el.scrollLeft + x) * ratio - x;',
        'const left = (el.scrollLeft + x - this.#column.offsetLeft) * ratio - x;',
      ],
      ['el.scrollLeft = left;', 'el.scrollLeft = left + this.#column.offsetLeft;'],
      // What comes after the last page is not part of the way through the book.
      [
        'fraction * (this.#scroller.scrollHeight - this.#scroller.clientHeight)',
        'fraction * (this.#column.offsetHeight - this.#scroller.clientHeight)',
      ],
      [
        'const { scrollTop, scrollHeight, clientHeight } = this.#scroller;',
        'const { scrollTop, clientHeight } = this.#scroller;\n    const scrollHeight = this.#column.offsetHeight;',
      ],
      // Print on white can be turned to light on black at night. A picture only gets dimmer.
      [
        'page.sheet.prepend(canvas);',
        'page.sheet.prepend(canvas);\n    page.element.classList.toggle("printed", isPrinted(canvas));',
      ],
      [
        'const FULL_PAGE: Box',
        `function isPrinted(canvas: HTMLCanvasElement) {
  const small = document.createElement('canvas');
  small.width = small.height = 32;
  const context = small.getContext('2d', { willReadFrequently: true })!;
  context.drawImage(canvas, 0, 0, 32, 32);
  return printed(context.getImageData(0, 0, 32, 32).data);
}
const FULL_PAGE: Box`,
      ],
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
    from('noteFrom, noteGone, showNote as noteShown, withoutWayBack', 'footnote.ts') +
    swap(file, code, [
      // A note stands beside its mark, as tall as its words, where the engine laid a sheet over the page.
      [
        'const shown = footnotes.handle(book, event);',
        'noteFrom(event.detail.a);\n    const shown = footnotes.handle(book, event);',
      ],
      ["  view.renderer.setAttribute('margin', '16px');", "  view.renderer.setAttribute('margin', '6px');"],
      [
        "    detail.doc.addEventListener('keydown', (event: KeyboardEvent) => onKeyDown(detail.doc, event));",
        "    withoutWayBack(detail.doc);\n    detail.doc.addEventListener('keydown', (event: KeyboardEvent) => onKeyDown(detail.doc, event));",
      ],
      [
        '  note.append(view);\n  scrim.hidden = false;',
        '  scrim.hidden = false;\n  noteShown(note, view);\n  note.querySelector("button")!.onclick = closeNote;',
      ],
      ['  noteView?.close();', '  noteGone(note);\n  noteView?.close();'],
      ["from './theme.ts'", 'from ' + JSON.stringify(resolve(import.meta.dirname, 'src/book-theme.ts'))],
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
      if (main && missed.size)
        throw new Error(`Never built: ${[...missed].join(', ')}. Update vite.config.ts`);
    },
  };
}
export default defineConfig({
  base: '/',
  resolve: {
    alias: [
      {
        find: /^pdfjs-dist$/,
        replacement: resolve(import.meta.dirname, 'node_modules/pdfjs-dist/legacy/build/pdf.mjs'),
      },
    ],
    dedupe: ['@zip.js/zip.js', 'pdfjs-dist', '@noble/hashes'],
  },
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
