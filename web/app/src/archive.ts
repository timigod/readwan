import { BlobReader, ZipReader, configure, type FileEntry } from '@zip.js/zip.js';
import { findArchiveProblem } from '../../spikes/literary/src/archive-limits.ts';
import { comparePages } from './rules';
configure({ useWebWorkers: false });

export async function pageFiles(blob: Blob) {
  const zip = new ZipReader(new BlobReader(blob));
  const entries = await zip.getEntries();
  if (
    findArchiveProblem(
      entries.map((e) => ({ name: e.filename, size: e.uncompressedSize, compressedSize: e.compressedSize })),
    )
  )
    throw Error();
  const pages = entries
    .filter(
      (e): e is FileEntry =>
        !e.directory &&
        /\.(png|jpe?g|webp)$/i.test(e.filename) &&
        !e.filename.split('/').some((part) => part.startsWith('.') || part === '__MACOSX'),
    )
    .sort((a, b) => comparePages(a.filename, b.filename));
  if (!pages.length) throw Error();
  return pages;
}

// Bound the inflated size even when the directory lies. A metadata scan
// retains only the header, and a decode retains one requested page.
export async function readPage(entry: FileEntry, limit = entry.uncompressedSize) {
  const bytes = new Uint8Array(Math.min(limit, entry.uncompressedSize));
  let at = 0;
  const enough = new Error('Header complete');
  try {
    await entry.getData(
      new WritableStream<Uint8Array>({
        write(chunk) {
          if (at + chunk.length > entry.uncompressedSize) throw Error();
          const length = Math.min(chunk.length, bytes.length - at);
          bytes.set(chunk.subarray(0, length), at);
          at += length;
          if (at === bytes.length && at < entry.uncompressedSize) throw enough;
        },
      }),
      { checkSignature: true },
    );
  } catch (e) {
    if (e !== enough) throw e;
  }
  if (at !== bytes.length) throw Error();
  return bytes;
}

let files: ReturnType<typeof pageFiles> | undefined;
// A decode worker lives for one reader. Blob structured cloning shares
// the backing file, so no archive-sized ArrayBuffer crosses the boundary.
export async function pageResponse({ url, archive }: { url: string; archive?: Blob }) {
  if (!archive) return fetch(url, { cache: 'no-store' });
  files ??= pageFiles(archive);
  const page = (await files)[Number(url.split('#')[1])];
  const type = page.filename.split('.').pop()!.toLowerCase();
  return new Response(await readPage(page), {
    headers: { 'Content-Type': 'image/' + (type === 'jpg' ? 'jpeg' : type) },
  });
}
