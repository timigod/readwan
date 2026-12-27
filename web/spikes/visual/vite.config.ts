import path from 'node:path';
import { defineConfig } from 'vite';
import { ensureFixtures, serveFixture } from './server/fixtures.ts';

export default defineConfig({
  root: import.meta.dirname,
  server: { fs: { allow: [path.join(import.meta.dirname, '../../..')] } },
  worker: { format: 'es' },
  build: { target: 'es2023', emptyOutDir: true },
  plugins: [
    {
      name: 'readwan-fixtures',
      async configureServer(server) {
        await ensureFixtures();
        server.middlewares.use((req, res, next) => {
          if (!serveFixture(req, res)) next();
        });
      },
    },
  ],
});
