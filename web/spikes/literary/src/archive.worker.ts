import { BlobReader, configure, ZipReader, type FileEntry } from '@zip.js/zip.js';
import { findArchiveProblem } from './archive-limits.ts';
import { getObject } from './offline/objects.ts';
import type { PublicationRecord } from './offline/store.ts';

/*
 * Reads one publication from OPFS and hands out pieces of it. The file is never
 * loaded whole: `File.slice` reads only the byte ranges that are asked for.
 *
 * The other end of `port` is the untrusted renderer. It can name an entry or a
 * range of the publication that was opened, and nothing else.
 */

export interface OpenArchive {
  account: string;
  namespace: string;
  publication: PublicationRecord;
  port: MessagePort;
  reply: MessagePort;
}
export type ArchiveOpened =
  | { ok: true; entries: Array<{ name: string; size: number }> }
  | { ok: false; reason: string };

export type ArchiveRequest = { id: number; name: string } | { id: number; start: number; end: number };
export type ArchiveReply = { id: number; bytes: ArrayBuffer | null };

const MAX_SLICE = 16 * 1024 * 1024;

// this already is a worker, and browsers inflate natively
configure({ useWebWorkers: false });

let close = () => {};
/** The index of the last book, so that going back to it does not read it again. */
let lastIndex: { key: string; entries: Map<string, FileEntry> } | null = null;

async function readEntry(entry: FileEntry): Promise<ArrayBuffer> {
  // the declared size was checked when opening; do not trust it while inflating
  const bytes = new Uint8Array(entry.uncompressedSize);
  let at = 0;
  await entry.getData(
    new WritableStream<Uint8Array>({
      write(chunk) {
        if (at + chunk.byteLength > bytes.byteLength) throw new Error('Entry is larger than declared');
        bytes.set(chunk, at);
        at += chunk.byteLength;
      },
    }),
  );
  if (at !== bytes.byteLength) throw new Error('Entry is smaller than declared');
  return bytes.buffer;
}

async function open({ account, namespace, publication, port }: Omit<OpenArchive, 'reply'>): Promise<ArchiveOpened> {
  close();
  const file = await getObject({ account, namespace }, publication);
  if (!file) return { ok: false, reason: 'This book is not on this device' };

  // the date changes if the file was removed and downloaded again
  const key = JSON.stringify([account, namespace, publication.sha256, file.lastModified]);
  const entries = lastIndex?.key === key ? lastIndex.entries : new Map<string, FileEntry>();
  if (publication.format === 'epub' && entries.size === 0) {
    const reader = new ZipReader(new BlobReader(file));
    const all = await reader.getEntries();
    const files = all.filter((entry): entry is FileEntry => !entry.directory);
    const problem = findArchiveProblem(
      files.map((entry) => ({
        name: entry.filename,
        size: entry.uncompressedSize,
        compressedSize: entry.compressedSize,
      })),
    );
    if (problem) return { ok: false, reason: problem };
    for (const entry of files) entries.set(entry.filename, entry);
    lastIndex = { key, entries };
  }

  port.onmessage = async ({ data }: MessageEvent<ArchiveRequest>) => {
    let bytes: ArrayBuffer | null = null;
    try {
      if ('name' in data) {
        const entry = entries.get(data.name);
        if (entry) bytes = await readEntry(entry);
      } else if (data.start >= 0 && data.end > data.start && data.end - data.start <= MAX_SLICE) {
        bytes = await file.slice(data.start, data.end).arrayBuffer();
      }
    } catch (error) {
      console.warn('Could not read from the book', error);
    }
    port.postMessage({ id: data.id, bytes } satisfies ArchiveReply, bytes ? [bytes] : []);
  };
  close = () => port.close();
  return { ok: true, entries: [...entries.values()].map((e) => ({ name: e.filename, size: e.uncompressedSize })) };
}

let queue = Promise.resolve();
self.onmessage = ({ data }: MessageEvent<OpenArchive>) => {
  // one at a time: opening a book closes the one before it
  queue = queue.then(async () => {
    let answer: ArchiveOpened;
    try {
      answer = await open(data);
    } catch (error) {
      console.warn('Could not open the book', error);
      answer = { ok: false, reason: 'This file could not be opened' };
    }
    data.reply.postMessage(answer);
  });
};
