import { defineConfig } from 'vite';
import { resolve } from 'node:path';

export default defineConfig({
  base: '/',
  resolve: {
    alias: [
      {
        find: /^pdfjs-dist$/,
        replacement: resolve(import.meta.dirname, 'src/pdfjs.ts'),
      },
    ],
    dedupe: ['@zip.js/zip.js', 'pdfjs-dist', '@noble/hashes'],
  },
  // Each is one file: a worker or the EPUB page cannot go back for more without a connection.
  worker: {
    format: 'es',
    rollupOptions: { output: { codeSplitting: false } },
  },
  build: {
    target: 'es2023',
    assetsInlineLimit: 0,
    modulePreload: { polyfill: false },
    rollupOptions: { input: ['index.html', 'signin.html', 'invite.html'] },
  },
});
