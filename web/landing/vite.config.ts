import { defineConfig } from 'vite';

export default defineConfig(({ isSsrBuild }) => ({
  build: {
    target: 'es2022',
    assetsInlineLimit: 2048,
    modulePreload: { polyfill: false },
    rolldownOptions: isSsrBuild ? {} : { input: ['index.html', 'install.html'] },
  },
}));
