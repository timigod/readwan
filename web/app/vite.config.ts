import { defineConfig, type Plugin } from 'vite';
import { resolve } from 'node:path';

// The spike uses a fixed fixture directory. Keep its engine, decode workers and
// memory policy intact, substituting publication URLs at the build boundary.
function readers(): Plugin {
  return {
    name: 'publication-sources',
    enforce: 'pre',
    transform(code, id) {
      // Reuse the strip's pre-paint scroll sample. Measuring its column after
      // mounting canvases would force Safari to lay out newly decoded slices.
      if (id.endsWith('/visual/src/engine/strip.ts')) {
        const progress =
          'this.#options.onProgress(this.#anchor, (pages[this.#anchor.index] as FixturePage).chapter);';
        if (!code.includes(progress)) throw new Error('Strip progress callback changed');
        code = code.replace(
          progress,
          `const travel = Math.max(1, Math.round(boundaries.at(-1) / dpr) - Math.round(this.#viewportPx / dpr));
           this.#options.onProgress(this.#anchor, pages[this.#anchor.index].chapter, Math.min(1, Math.max(0, top / travel)));`,
        );
      }
      if (/visual\/src\/engine\/(paged|strip)\.ts$/.test(id))
        return code
          .replace('`/fixtures/${page.file}`', 'page.file')
          .replace(
            'if (e.repeat)',
            'if (e.repeat || e.defaultPrevented || (e.target instanceof Element && e.target.closest("input,button,textarea,select")))',
          );
      // WebKit rejects even the fork's synthetic probe event in a scriptless
      // frame. Use its documented WebKit listener mode with the publication CSP.
      if (id.endsWith('/foliate-fork/sandbox.js'))
        return code.replace(
          'const probe = async () => {',
          `const probe = async () => {
      if ('WebKitCSSMatrix' in window && !('chrome' in window) && /AppleWebKit/.test(navigator.userAgent)) return 'allow-same-origin allow-scripts'
    `,
        );
      if (id.endsWith('/visual/src/engine/resident-set.ts'))
        return (
          'import {archiveFor} from ' +
          JSON.stringify(resolve('src/visual.ts')) +
          ';\n' +
          code.replace('.postMessage(request)', '.postMessage({...request,archive:archiveFor(url)})')
        );
      if (id.endsWith('/visual/src/worker/decode.worker.ts'))
        return (
          'import {pageResponse} from ' +
          JSON.stringify(resolve('src/archive.ts')) +
          ';\n' +
          code.replace('fetch(data.url)', 'pageResponse(data)').replace(
            'if (!response.ok)',
            `if ([401,403,404].includes(response.status)) new BroadcastChannel('readwan-access').postMessage(response.status);
      if (!response.ok)`,
          )
        );
      if (id.endsWith('/literary/src/archive.worker.ts'))
        return code.replace(
          'const file = await getObject({ account, namespace }, publication);',
          'const file = publication.file;',
        );
      if (id.endsWith('/foliate-fork/paginator.js') || id.endsWith('/foliate-fork/fixed-layout.js')) {
        return (
          'import {chapterURL} from ' +
          JSON.stringify(resolve('src/chapter.ts')) +
          ';\n' +
          code
            // Do not synchronously resize a frame during its own resize delivery.
            .replace(
              'new ResizeObserver(() => this.expand())',
              'new ResizeObserver(() => requestAnimationFrame(() => this.expand()))',
            )
            .replace(
              'new ResizeObserver(() => this.render())',
              'new ResizeObserver(() => requestAnimationFrame(() => this.render()))',
            )
            .replace(
              'this.#observer.observe(chapter.container)',
              'requestAnimationFrame(() => { if (!chapter.destroyed) this.#observer.observe(chapter.container) })',
            )
            .replace(
              'async load(src, afterLoad, beforeRender) {',
              'async load(src, afterLoad, beforeRender) { src = await chapterURL(src);',
            )
            .replace(
              'const src = srcOptionIsString ? srcOption : srcOption?.src',
              'const src = await chapterURL(srcOptionIsString ? srcOption : srcOption?.src)',
            )
        );
      }
      if (id.endsWith('/literary/src/epub-renderer.ts'))
        return code
          .replace("from './theme.ts'", 'from ' + JSON.stringify(resolve('src/book-theme.ts')))
          .replace(
            'listenToChapter(detail.doc, detail.index, opened);',
            'listenToChapter(detail.doc, detail.index, opened); observeChapter(detail.doc);',
          )
          .replace(
            "send({ type: 'moved', position: detail.cfi",
            "document.documentElement.dataset.page = String(detail.pageItem?.label ?? (view.renderer.page + 1)); send({ type: 'moved', position: detail.cfi",
          )
          .replace(
            "import '../../../../packages/foliate-fork/fixed-layout.js';",
            `import {observeChapter} from ${JSON.stringify(resolve('src/illustration.ts'))}; import '../../../../packages/foliate-fork/fixed-layout.js';`,
          );
    },
  };
}
export default defineConfig({
  base: '/',
  resolve: { dedupe: ['@zip.js/zip.js', 'pdfjs-dist', '@noble/hashes'] },
  plugins: [readers()],
  worker: { format: 'es', plugins: () => [readers()] },
  build: {
    target: 'es2023',
    assetsInlineLimit: 0,
    modulePreload: { polyfill: false },
    rollupOptions: { input: ['index.html', 'signin.html', 'invite.html', 'controller.html'] },
  },
});
