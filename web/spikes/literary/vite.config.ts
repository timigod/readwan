import { defineConfig } from 'vite';

export default defineConfig({
  build: {
    target: 'es2023',
    // the polyfill uses fetch(), which the renderer pages are not allowed to do
    modulePreload: { polyfill: false },
    assetsInlineLimit: 0,
    rollupOptions: { input: ['index.html', 'epub.html', 'pdf.html', 'fault.html'] },
  },
  worker: { format: 'es' },
});
