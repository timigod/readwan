import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';

// Prefer the viewer's parser. A standalone checkout can also use the system PDF reader.
export async function readablePdf(path: string) {
  const parser = new URL('../../web/app/node_modules/pdfjs-dist/legacy/build/pdf.mjs', import.meta.url);
  if (!existsSync(parser)) {
    const result = spawnSync('pdfinfo', ['-f', '1', '-l', '1', '-box', path], {
      encoding: 'utf8', timeout: 30_000, env: { ...process.env, LC_ALL: 'C' },
    });
    if (result.error) throw new Error('PDF validation needs pdfinfo or npm ci --prefix web/app', { cause: result.error });
    return result.status === 0 && /^Pages:\s+[1-9]\d*$/m.test(result.stdout) &&
      /^Page\s+1 size:/m.test(result.stdout) && !result.stderr.includes('Syntax Error');
  }
  const { getDocument } = await import(parser.href);
  const task = getDocument({ url: path, verbosity: 0, enableXfa: false });
  try {
    const file = await task.promise;
    if (!(file.numPages >= 1)) return false;
    await file.getPage(1);
    return true;
  } catch {
    return false;
  } finally {
    await task.destroy();
  }
}
