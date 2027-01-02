import { Uint8ArrayReader, ZipReader, type FileEntry } from '@zip.js/zip.js';
import { isEpubContainer } from '../../../packages/core/bake-contract.ts';
import { findArchiveProblem } from '../../../packages/reader-literary/archive-limits.ts';
import { RangeReader } from '../../../packages/reader-literary/archive-port.ts';
import { bytesOf } from './bytes';
import { comparePages, statedFormat } from './rules';

const directories = new WeakMap<Blob, Promise<FileEntry[]>>();
export function entriesOf(blob: Blob) {
  let entries = directories.get(blob);
  if (!entries) {
    entries = readDirectory(blob);
    directories.set(blob, entries);
    entries.catch(() => directories.delete(blob));
  }
  return entries;
}
async function readDirectory(blob: Blob) {
  const zip = new ZipReader(
    new RangeReader({ size: blob.size, read: (start, end) => bytesOf(blob, start, end) }),
  );
  const entries = await zip.getEntries();
  if (
    findArchiveProblem(
      entries.map((e) => ({ name: e.filename, size: e.uncompressedSize, compressedSize: e.compressedSize })),
    )
  )
    throw Error();
  return entries.filter(
    (e): e is FileEntry =>
      !e.directory && !e.filename.split('/').some((part) => part.startsWith('.') || part === '__MACOSX'),
  );
}
export async function isEpub(blob: Blob) {
  const entries = await entriesOf(blob);
  const mime = entries.find((e) => e.filename.toLowerCase() === 'mimetype' && e.uncompressedSize <= 256);
  return isEpubContainer(
    entries.map((e) => e.filename),
    mime ? new TextDecoder().decode(await readPage(mime)) : '',
  );
}

/** What a file of pictures says about itself, in the lines the server reads too. */
export async function comicInfo(blob: Blob) {
  const info = (await entriesOf(blob)).find((e) => /(^|\/)comicinfo\.xml$/i.test(e.filename));
  if (!info || info.uncompressedSize > 1 << 20) return;
  const text = new TextDecoder().decode(await readPage(info));
  if (text.includes('<!DOCTYPE')) return;
  const { children } = new DOMParser().parseFromString(text, 'text/xml').documentElement;
  return (name: string) => [...children].find((el) => el.tagName === name)?.textContent?.trim() || undefined;
}
/** Whether the file itself says it is manga. */
export const statedIn = async (blob: Blob) => statedFormat((await comicInfo(blob))?.('Manga'));
export async function pageFiles(blob: Blob) {
  if (await isEpub(blob)) throw Error();
  const pages = (await entriesOf(blob))
    .filter((e) => /\.(png|jpe?g|webp)$/i.test(e.filename))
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

/** One file from an archive that is in memory. */
export async function packed(archive: ArrayBuffer, name: string) {
  let entries = packs.get(archive);
  if (!entries)
    packs.set(archive, (entries = new ZipReader(new Uint8ArrayReader(new Uint8Array(archive))).getEntries()));
  const entry = (await entries).find((e): e is FileEntry => !e.directory && e.filename === name);
  if (!entry) throw Error();
  return readPage(entry);
}
const packs = new WeakMap<ArrayBuffer, ReturnType<ZipReader<unknown>['getEntries']>>();

let last: { book: string; files: ReturnType<typeof pageFiles> } | undefined;
// A decode worker lives for one reader. Blob structured cloning shares
// the backing file, so no archive-sized ArrayBuffer crosses the boundary.
// The page itself does this for a worker that cannot.
export async function pageResponse({ url, archive }: { url: string; archive?: Blob }, signal?: AbortSignal) {
  if (!archive) return fetch(url, { cache: 'no-store', signal });
  const [book, page] = url.split('#');
  if (last?.book !== book) last = { book, files: pageFiles(archive) };
  const reading = last;
  const entry = (
    await reading.files.catch((e) => {
      // The next page asks again. It may be readable by then.
      if (last === reading) last = undefined;
      throw e;
    })
  )[Number(page)];
  const type = entry.filename.split('.').pop()!.toLowerCase();
  return new Response(await readPage(entry), {
    headers: { 'Content-Type': 'image/' + (type === 'jpg' ? 'jpeg' : type) },
  });
}

export function onRefused(status: number) {
  const channel = new BroadcastChannel('readwan-access');
  channel.postMessage(status);
  channel.close();
}
