import { createHash } from 'node:crypto';
import {
  closeSync, constants, createWriteStream, existsSync, lstatSync, mkdirSync,
  mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync,
} from 'node:fs';
import { open } from 'node:fs/promises';
import { dirname, extname, join, relative, resolve, sep } from 'node:path';
import { pipeline } from 'node:stream/promises';
import {
  buildBakedLibraryIndex, buildIsolatedEpubCsp, inferFormatFromPath, normalizeSafeRelativePath,
  type BakeInputFile,
} from '../core/bake-contract.ts';
import { validatePublicationManifest } from '../core/capabilities-contract.ts';
import type { PublicationManifest } from '../core/source-adapter.ts';
import { inspectArchive } from './archive.ts';
import { pdfCompositor, readablePdf } from './pdf.ts';

interface Options { title?: string; baseUrl?: string }

function* walk(root: string, dir = root): Generator<string> {
  for (const item of readdirSync(dir, { withFileTypes: true })) {
    if (item.name.startsWith('.') || item.isSymbolicLink()) continue;
    const file = join(dir, item.name);
    const path = relative(root, file).split(sep).join('/');
    if (normalizeSafeRelativePath(path) !== path) continue;
    if (item.isDirectory()) yield* walk(root, file);
    else if (item.isFile() && inferFormatFromPath(path)) yield path;
  }
}

function outputDirectory(raw: string, input: string) {
  const out = resolve(raw);
  // Check ancestors too, including dangling links, before making directories.
  for (let path = out; path !== dirname(path); path = dirname(path)) {
    if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) {
      throw new Error('Output path contains a symbolic link');
    }
  }
  const within = (a: string, b: string) => a === b || a.startsWith(b + sep);
  if (input === dirname(input) || out === dirname(out) || within(out, input) || within(input, out)) {
    throw new Error('Input and output must be separate directories');
  }
  if (existsSync(out)) {
    if (!lstatSync(out).isDirectory()) throw new Error('Output must be a directory');
    if (!readdirSync(out).length) return out;
    const index = join(out, 'library.json');
    if (!lstatSync(index, { throwIfNoEntry: false })?.isFile()) {
      throw new Error('Use an empty output directory or a previous bake');
    }
    const previous = JSON.parse(readFileSync(index, 'utf8'));
    if (previous.schemaVersion !== 1 || !Array.isArray(previous.publications) || !previous.baseUrl) {
      throw new Error('Unrecognized output directory');
    }
    const expected = new Set(['library.json', 'index.html', '_headers', 'books']);
    for (const book of previous.publications) {
      expected.add(dirname(book.manifestPath));
      expected.add(book.manifestPath);
      expected.add(book.assetPrefix.slice(0, -1));
      const extension = book.format === 'epub' ? '.epub' : extname(book.sourceRelativePath).toLowerCase();
      expected.add(book.assetPrefix + book.contentHash + extension);
    }
    function check(dir: string) {
      for (const item of readdirSync(dir, { withFileTypes: true })) {
        const file = join(dir, item.name);
        if (item.isSymbolicLink() || !expected.has(relative(out, file).split(sep).join('/'))) {
          throw new Error('Unexpected file or symbolic link in output directory');
        }
        if (item.isDirectory()) check(file);
      }
    }
    check(out);
  }
  return out;
}

function escapeHtml(text: string) {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}

function json(path: string, value: unknown) {
  writeFileSync(path, JSON.stringify(value, null, 2) + '\n');
}

export async function bake(inputDir: string, outputDir: string, options: Options = {}) {
  const input = realpathSync(inputDir);
  const out = outputDirectory(outputDir, input);
  const title = options.title?.trim() || 'Readwan';
  const baseUrl = (options.baseUrl ?? '/').replace(/\/?$/, '/');
  if (!/^\/(?:[\w.-]+\/)*$/.test(baseUrl) || baseUrl.split('/').some(part => part === '.' || part === '..')) {
    throw new Error('--base-url must be a root-relative path such as /library/');
  }
  const files = [...walk(input)].sort();
  const compositor = files.some(path => /\.pdf$/i.test(path)) ? await pdfCompositor() : null;
  mkdirSync(dirname(out), { recursive: true });
  const temp = mkdtempSync(join(dirname(out), '.readwan-'));
  const site = join(temp, 'site');
  mkdirSync(site);
  const previous = join(temp, 'previous');
  let installed = false;
  try {
    const unique = new Map<string, BakeInputFile>();
    for (const relativePath of files) {
      const source = join(input, relativePath);
      if (realpathSync(source) !== source) throw new Error('Input changed while scanning');
      const hash = createHash('sha256');
      const file = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW);
      const stream = file.createReadStream();
      stream.on('data', chunk => hash.update(chunk));
      const copy = join(temp, 'publication');
      await pipeline(stream, createWriteStream(copy));
      const sha256 = hash.digest('hex');
      if (!stream.bytesRead) continue;
      const previous = unique.get(sha256);
      if (previous) {
        // Prefer a correctly named source even when the ZIP alias sorted first.
        if (/\.epub$/i.test(relativePath) && !/\.epub$/i.test(previous.relativePath))
          previous.relativePath = relativePath;
        continue;
      }
      if (/\.pdf$/i.test(relativePath) && !(await readablePdf(copy, compositor))) {
        console.warn('Skipping unreadable PDF: ' + relativePath);
        continue;
      }
      unique.set(sha256, { relativePath, sha256, byteLength: stream.bytesRead });
      renameSync(copy, join(temp, sha256));
    }
    // A reproducible timestamp, independent of directory order, wall clock and mtimes.
    const generatedAt = new Date(Number(process.env.SOURCE_DATE_EPOCH ?? 0) * 1000).toISOString();
    const index = buildBakedLibraryIndex([...unique.values()], generatedAt);
    const links = [];
    for (const entry of index.publications) {
      const { assetPrefix, contentHash, title, slug } = entry;
      const source = join(temp, contentHash);
      try {
        let extension = extname(entry.sourceRelativePath).toLowerCase();
        let pages: ReturnType<typeof inspectArchive>['pages'] = [];
        if (entry.format !== 'pdf') {
          const fd = openSync(source, 'r');
          try {
            const archive = inspectArchive(fd, entry.byteLength);
            if (archive.epub) {
              entry.format = 'epub';
              entry.defaultDirection = 'ltr';
              extension = '.epub';
            } else if (entry.format === 'epub') throw new Error('Missing EPUB package');
            pages = archive.pages;
          } finally { closeSync(fd); }
        }
        const { format, defaultDirection } = entry;
        const assetPath = assetPrefix + contentHash + extension;
        const asset = join(site, assetPath);
        mkdirSync(dirname(asset), { recursive: true });
        renameSync(source, asset);
        const manifest = {
          editionId: contentHash, workId: slug, contentHash, manifestRevision: 1,
          title, format, defaultDirection, assetPath, byteLength: entry.byteLength,
          chapters: [{ id: 'main', title, ordinal: 0, pages }],
        } satisfies PublicationManifest & { assetPath: string; byteLength: number };
        const validation = validatePublicationManifest(manifest);
        if (!validation.valid) throw new Error(validation.errors.join(', '));
        json(join(site, entry.manifestPath), manifest);
        links.push(`<li><a href="${baseUrl}${assetPath}" download>${escapeHtml(title)}</a> (${extension.slice(1).toUpperCase()})</li>`);
      } catch (error) {
        throw new Error(`${entry.sourceRelativePath}: ${(error as Error).message}`);
      }
    }
    const library = { ...index, title, baseUrl };
    json(join(site, 'library.json'), library);
    const csp = buildIsolatedEpubCsp({ rendererOrigin: "'self'" });
    writeFileSync(join(site, '_headers'), `${baseUrl}render-epub/*
  Content-Security-Policy: ${csp}
${baseUrl}books/:edition/assets/*
  Cache-Control: public, max-age=31536000, immutable
  X-Content-Type-Options: nosniff
`);
    writeFileSync(join(site, 'index.html'), `<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>html{color-scheme:light dark;font:1.2rem/1.6 Georgia,serif}body{margin:4vh auto;max-width:38rem;padding:1rem;overflow-wrap:anywhere}li{padding-block:.4rem}</style>
<h1>${escapeHtml(title)}</h1>
<ul>${links.join('\n')}</ul></html>\n`);
    if (existsSync(out)) renameSync(out, previous);
    try { renameSync(site, out); }
    catch (error) {
      if (existsSync(previous)) renameSync(previous, out);
      throw error;
    }
    installed = true;
    return library;
  } finally {
    // Preserve the last good site even if the host failed during rollback.
    if (installed || !existsSync(previous)) rmSync(temp, { recursive: true, force: true });
  }
}
