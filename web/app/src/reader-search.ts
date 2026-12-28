import type { TocEntry } from '../../spikes/literary/src/bridge.ts';

export type SearchHit = {
  label: string;
  before: string;
  match: string;
  after: string;
  target: string | number;
};
type Source = {
  length: number;
  read(index: number): Promise<{ label: string; text: string; target(offset: number): string | number }>;
};

export function pdfSource(length: number, pageText: (page: number) => Promise<string>): Source {
  return {
    length,
    async read(index) {
      return { label: 'Page ' + (index + 1), text: await pageText(index + 1), target: () => index };
    },
  };
}

export function epubSource(
  sections: { createDocument(): Promise<Document> }[],
  toc: TocEntry[],
  view: {
    resolveNavigation(href: string): { index: number } | undefined;
    getCFI(index: number, range?: Range): string;
  },
): Source {
  const labels = new Map<number, string>();
  for (const item of toc) {
    const index = view.resolveNavigation(item.href)?.index;
    if (index !== undefined && !labels.has(index)) labels.set(index, item.label);
  }
  return {
    length: sections.length,
    async read(index) {
      const doc = await sections[index]!.createDocument();
      const walker = doc.createTreeWalker(doc.body ?? doc.documentElement, 4 | 8);
      const positions: { node: Node; start: number }[] = [];
      let text = '',
        block: Element | null | undefined;
      while (walker.nextNode()) {
        const node = walker.currentNode;
        if (node.parentElement?.closest('script, style, rt, rp, [hidden], [aria-hidden="true"]')) continue;
        const parent = node.parentElement?.closest(
          'p, div, li, td, th, h1, h2, h3, h4, h5, h6, blockquote, section',
        );
        if (parent !== block) text += '\n';
        block = parent;
        positions.push({ node, start: text.length });
        text += node.nodeValue;
      }
      return {
        label:
          labels.get(index) ||
          doc.querySelector('h1,h2,title')?.textContent?.trim() ||
          'Section ' + (index + 1),
        text,
        target(offset) {
          const pos = positions.findLast((p) => p.start <= offset);
          if (!pos) return view.getCFI(index);
          const range = doc.createRange();
          range.setStart(pos.node, offset - pos.start);
          range.collapse(true);
          return view.getCFI(index, range);
        },
      };
    },
  };
}

// Keep the offsets of the original glyphs. Whitespace, soft hyphens, composed
// accents and PDF line wraps can all change the length of the search text.
function normalize(text: string) {
  const offsets: number[] = [];
  let value = '';
  for (const part of text.matchAll(/-\r?\n(?=\p{L})|\u00ad|\s+|.\p{M}*/gu)) {
    if (part[0] === '\u00ad' || part[0].startsWith('-\n') || part[0].startsWith('-\r')) continue;
    const glyph = /^\s/.test(part[0]) ? ' ' : part[0].normalize('NFKC').toLowerCase();
    for (let i = 0; i < glyph.length; i++) offsets.push(part.index);
    value += glyph;
  }
  offsets.push(text.length);
  return { value, offsets };
}

// Read one chapter or PDF page at a time. Nothing is uploaded or cached across accounts.
export async function searchBook(
  source: Source,
  query: string,
  signal: AbortSignal,
  show: (hit: SearchHit) => void,
) {
  const needle = normalize(query).value.trim();
  let hits = 0,
    searchable = false,
    skipped = 0;
  for (let i = 0; needle && i < source.length; i++) {
    signal.throwIfAborted();
    try {
      const page = await source.read(i);
      signal.throwIfAborted();
      const { value, offsets } = normalize(page.text);
      if (value.trim()) searchable = true;
      let from = 0;
      while (from < value.length) {
        const at = value.indexOf(needle, from);
        if (at < 0) break;
        from = at + needle.length;
        const start = offsets[at]!,
          end = offsets[from]!;
        show({
          label: page.label,
          before: page.text.slice(Math.max(0, start - 44), start),
          match: page.text.slice(start, end),
          after: page.text.slice(end, end + 62),
          target: page.target(start),
        });
        if (++hits === 200) return { hits, searchable, skipped };
      }
    } catch {
      signal.throwIfAborted();
      skipped++;
    }
    // Let a new query cancel even a fully cached search.
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  return { hits, searchable, skipped };
}
