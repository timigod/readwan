import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { PUBLICATION_CSP } from '../../packages/foliate-fork/sanitize.js';
const once = (source, marker, replacement) => {
  const count = source.split(marker).length - 1;
  if (count !== 1) throw new Error(`Expected one ${marker} marker, found ${count}`);
  return source.replace(marker, () => replacement);
};
export function writeServiceWorker(dir) {
  const source = readFileSync(new URL('./sw.js', import.meta.url), 'utf8');
  const files = readdirSync(join(dir, 'assets'), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => '/' + relative(dir, join(entry.parentPath, entry.name)).replaceAll('\\', '/'))
    .filter(
      (path) =>
        path !== '/assets/pdf.pack' &&
        !path.startsWith('/assets/dictionaries/') &&
        !path.startsWith('/assets/dict/'),
    )
    .sort();
  files.push('/manifest.webmanifest');
  const hash = createHash('sha256').update(source).update(PUBLICATION_CSP);
  for (const path of files) hash.update(path).update(readFileSync(join(dir, path.slice(1))));
  // Offline reload needs the shelf index. Cache each sample only when opened.
  const shell = files.filter(
    (path) => !path.startsWith('/assets/demo/') || path === '/assets/demo/books.json',
  );
  let worker = once(source, 'PRECACHE_LIST', JSON.stringify(shell));
  worker = once(worker, 'CACHE_HASH', hash.digest('hex').slice(0, 16));
  worker = once(worker, 'PUBLICATION_CSP', JSON.stringify(PUBLICATION_CSP + "; frame-ancestors 'self'"));
  writeFileSync(join(dir, 'sw.js'), worker);
}
