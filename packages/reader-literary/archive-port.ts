import { configure, Reader, ZipReader, type FileEntry } from '@zip.js/zip.js';
import { findArchiveProblem } from './archive-limits.ts';

/*
 * Hands out pieces of one publication. The file is never loaded whole: only the
 * byte ranges that are asked for are read.
 *
 * The other end of `port` is the untrusted renderer. It can name an entry or a
 * range of the publication that was opened, and nothing else.
 */

/** Where the bytes are. How they are read is up to whoever has the file. */
export interface PublicationSource {
  format: string;
  size: number;
  read(start: number, end: number): Promise<ArrayBuffer>;
  /** The same for the same bytes, so that going back to a book does not read its index again. */
  key?: string;
}
export type ArchiveOpened =
  | { ok: true; entries: Array<{ name: string; size: number }> }
  | { ok: false; reason: string };

export type ArchiveRequest = { id: number; name: string } | { id: number; start: number; end: number };
export type ArchiveReply = { id: number; bytes: ArrayBuffer | null };

const MAX_SLICE = 16 * 1024 * 1024;

// browsers inflate natively, away from the thread that asks
configure({ useWebWorkers: false });

/** Lets the ZIP library read from anything that can read a range. */
export class RangeReader extends Reader<Pick<PublicationSource, 'size' | 'read'>> {
  #source: Pick<PublicationSource, 'size' | 'read'>;
  constructor(source: Pick<PublicationSource, 'size' | 'read'>) {
    super(source);
    this.#source = source;
    this.size = source.size;
  }
  override async readUint8Array(start: number, length: number): Promise<Uint8Array> {
    return new Uint8Array(await this.#source.read(start, Math.min(start + length, this.size)));
  }
}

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

export async function serveArchive(source: PublicationSource, port: MessagePort): Promise<ArchiveOpened> {
  const { key } = source;
  const entries = key && lastIndex?.key === key ? lastIndex.entries : new Map<string, FileEntry>();
  if (source.format === 'epub' && entries.size === 0) {
    const all = await new ZipReader(new RangeReader(source)).getEntries();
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
    if (key) lastIndex = { key, entries };
  }

  port.onmessage = async ({ data }: MessageEvent<ArchiveRequest>) => {
    let bytes: ArrayBuffer | null = null;
    try {
      if ('name' in data) {
        const entry = entries.get(data.name);
        if (entry) bytes = await readEntry(entry);
      } else if (data.start >= 0 && data.end > data.start && data.end - data.start <= MAX_SLICE) {
        bytes = await source.read(data.start, data.end);
      }
    } catch (error) {
      console.warn('Could not read from the book', error);
    }
    port.postMessage({ id: data.id, bytes } satisfies ArchiveReply, bytes ? [bytes] : []);
  };
  return { ok: true, entries: [...entries.values()].map((e) => ({ name: e.filename, size: e.uncompressedSize })) };
}
