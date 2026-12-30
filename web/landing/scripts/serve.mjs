/** Serves a built folder the way a static host does, for the two browser checks. */
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { extname, join, normalize } from 'node:path';

const types = {
  '.css': 'text/css', '.html': 'text/html; charset=utf-8', '.jpg': 'image/jpeg', '.js': 'text/javascript', '.json': 'application/json',
  '.md': 'text/markdown; charset=utf-8', '.mjs': 'text/javascript', '.pdf': 'application/pdf', '.png': 'image/png', '.svg': 'image/svg+xml',
  '.txt': 'text/plain; charset=utf-8', '.wasm': 'application/wasm', '.webmanifest': 'application/manifest+json', '.webp': 'image/webp', '.woff2': 'font/woff2',
};

/** The block of _headers under `/*`, which holds for every file. */
async function everywhere(folder) {
  const text = await readFile(join(folder, '_headers'), 'utf8').catch(() => '');
  const [, block = ''] = text.match(/^\/\*\n((?: .*\n)+)/m) ?? [];
  return block.trim().split('\n').filter(Boolean).map((line) => [line.slice(0, line.indexOf(':')).trim(), line.slice(line.indexOf(':') + 1).trim()]);
}

export async function serve(folder) {
  const headers = await everywhere(folder);
  const server = createServer(async (request, response) => {
    const path = normalize(decodeURIComponent(new URL(request.url, 'http://x').pathname));
    let file = join(folder, path.endsWith('/') ? path + 'index.html' : path);
    // Static hosts resolve clean URLs after trying the literal file (including extensionless assets).
    if (!extname(file) && !existsSync(file)) file += '.html';
    try {
      const body = await readFile(file);
      for (const [name, value] of headers) response.setHeader(name, value);
      response.setHeader('Content-Type', types[extname(file)] ?? 'application/octet-stream');
      response.end(body);
    } catch {
      response.writeHead(404).end();
    }
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  return {
    url: `http://localhost:${server.address().port}`,
    close: () => new Promise((done) => { server.close(done); server.closeAllConnections(); }),
  };
}
