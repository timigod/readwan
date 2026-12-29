import manifest from './en-wordnet-3.0.manifest.json' with { type: 'json' };
import type { Lexicon } from './starter-lexicon.ts';

type Page = { first: string; start: number; end: number; hash: string; data?: Uint8Array };

/** One verified table of byte ranges, followed by sorted, newline-delimited ASCII records. */
export class WordNet implements Lexicon {
  private readonly decoder = new TextDecoder();
  readonly size = manifest.headwords;
  readonly pages: Page[];
  readonly header: ArrayBuffer;

  constructor(buffer: ArrayBuffer) {
    this.header = buffer.slice(0, manifest.headerBytes);
    const header = new Uint8Array(
      this.header,
      manifest.noticeBytes,
      manifest.headerBytes - manifest.noticeBytes,
    );
    this.pages = JSON.parse(this.decoder.decode(header));
    if (buffer.byteLength === manifest.unpackedBytes) {
      for (const page of this.pages)
        page.data = new Uint8Array(buffer, manifest.headerBytes + page.start, page.end - page.start);
    }
  }

  page(word: string) {
    return this.pages.findLast((page) => page.first <= word) ?? this.pages[0];
  }

  /** Binary search by byte position. Only the matching row becomes an entry. */
  get(word: string) {
    const bytes = this.page(word).data;
    if (!bytes) return;
    let lo = 0,
      hi = bytes.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const start = mid === 0 ? 0 : bytes.lastIndexOf(10, mid - 1) + 1;
      const tab = bytes.indexOf(9, start);
      const key = this.decoder.decode(bytes.subarray(start, tab));
      if (word < key) hi = start;
      else {
        const end = bytes.indexOf(10, tab);
        if (word === key) {
          const fields = this.decoder.decode(bytes.subarray(tab + 1, end)).split('\t');
          const parts = new Set<string>();
          const senses = [];
          for (let i = 0; i < fields.length; i += 2) {
            const partOfSpeech = fields[i];
            parts.add(partOfSpeech);
            senses.push({ partOfSpeech, definition:fields[i+1], usage:'' });
          }
          return {partOfSpeech:[...parts].join(', '), senses};
        }
        lo = end + 1;
      }
    }
  }
}
