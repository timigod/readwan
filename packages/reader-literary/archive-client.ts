import type { ArchiveReply, ArchiveRequest } from './archive-port.ts';

type Without<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

/** Renderer side of the archive port. */
export class ArchiveClient {
  #port: MessagePort;
  #nextId = 1;
  #waiting = new Map<number, (bytes: ArrayBuffer | null) => void>();
  #ahead = new Map<string, Promise<ArrayBuffer | null>>();

  constructor(port: MessagePort) {
    this.#port = port;
    port.onmessage = ({ data }: MessageEvent<ArchiveReply>) => {
      this.#waiting.get(data.id)?.(data.bytes);
      this.#waiting.delete(data.id);
    };
  }

  #request(request: Without<ArchiveRequest, 'id'>): Promise<ArrayBuffer | null> {
    const id = this.#nextId++;
    return new Promise((resolve) => {
      this.#waiting.set(id, resolve);
      this.#port.postMessage({ id, ...request });
    });
  }

  readEntry(name: string): Promise<ArrayBuffer | null> {
    const ahead = this.#ahead.get(name);
    this.#ahead.delete(name);
    return ahead ?? this.#request({ name });
  }

  /** Ask for files that will certainly be read next, instead of one after the other. */
  readAhead(names: string[]): void {
    for (const name of names) if (!this.#ahead.has(name)) this.#ahead.set(name, this.#request({ name }));
  }

  readRange(start: number, end: number): Promise<ArrayBuffer | null> {
    return this.#request({ start, end });
  }

  close(): void {
    this.#port.close();
    for (const resolve of this.#waiting.values()) resolve(null);
    this.#waiting.clear();
    this.#ahead.clear();
  }
}

const READ_FIRST = /^META-INF\/(?:container|encryption)\.xml$|\.(?:opf|ncx|css)$|(?:^|\/)(?:nav|toc)[^/]*\.x?html?$/i;
const MAX_READ_FIRST = 512 * 1024;

/** Files every reading session starts with: the package, its contents list, its styles. */
export function pickFirstReads(entries: Array<{ name: string; size: number }>): string[] {
  return entries.filter(({ name, size }) => size <= MAX_READ_FIRST && READ_FIRST.test(name)).slice(0, 16).map(({ name }) => name);
}

/** The loader interface the EPUB parser expects. */
export function makeEpubLoader(client: ArchiveClient, entries: Array<{ name: string; size: number }>, makeBlob = (bytes: ArrayBuffer, type: string) => new Blob([bytes], {type})) {
  const sizes = new Map(entries.map(({ name, size }) => [name, size]));
  const read = (name: string) => (sizes.has(name) ? client.readEntry(name) : Promise.resolve(null));
  const decoder = new TextDecoder();
  return {
    loadText: async (name: string) => {
      const bytes = await read(name);
      return bytes && decoder.decode(bytes);
    },
    loadBlob: async (name: string, type = '') => {
      const bytes = await read(name);
      return bytes && makeBlob(bytes, type);
    },
    getSize: (name: string) => sizes.get(name) ?? 0,
  };
}
