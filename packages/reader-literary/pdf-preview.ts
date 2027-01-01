// ISO 32000 Annex F puts the opening page's objects and their cross-reference
// table first. PDF.js also checks the last page at load time, which can read
// every page dictionary in a flat page tree. Give it just the first section
// with a temporary one-page catalog for the preview. Never alter the source.
export function previewSection(prefix: Uint8Array, size: number) {
  if (size <= prefix.length) return;
  const decoder = new TextDecoder('latin1');
  const header = decoder.decode(prefix.subarray(0, 4096));
  const linear = header.match(/^%PDF-[^\r\n]+\s+(?:%[^\r\n]*\s+)*\d+\s+0\s+obj\s*<<([^<>]*)>>\s*endobj\s*/);
  if (!linear || !/\/Linearized\s+1\b/.test(linear[1])) return;
  const value = (key: string) => Number(linear[1].match(new RegExp('/' + key + '\\s+(\\d+)\\b'))?.[1]);
  const end = value('E'), page = value('O');
  if (value('L') !== size || value('P') > 0 || !(value('N') > 1) ||
      !(end > linear[0].length && end <= Math.min(size, 8 << 20))) return;
  const xref = linear[0].length;
  // Both a classic table and a cross-reference stream have a trailer dictionary.
  const trailer = decoder.decode(prefix.subarray(xref)).match(/^(?:xref\s+[\d\sfn]+trailer|\d+\s+0\s+obj)\s*<<.*?>>/s)?.[0];
  if (!trailer || xref + trailer.length >= end || /\/Encrypt\b/.test(trailer)) return;
  const root = Number(trailer.match(/\/Size\s+(\d+)/)?.[1]);
  const prev = trailer.match(/\/Prev\s+\d+/);
  if (!prev || !(page > 0 && page < root && root < 10_000_000)) return;
  const catalog = `\n${root} 0 obj\n<< /Type /Catalog /Pages ${root + 1} 0 R >>\nendobj\n`;
  const pages = `${root + 1} 0 obj\n<< /Type /Pages /Count 1 /Kids [${page} 0 R] >>\nendobj\n`;
  const entry = (offset: number) => String(offset).padStart(10, '0') + ' 00000 n \n';
  const tail = new TextEncoder().encode(catalog + pages +
    `xref\n${root} 2\n${entry(end + 1)}${entry(end + catalog.length)}` +
    `trailer\n<< /Size ${root + 2} /Root ${root} 0 R /Prev ${xref} >>\n` +
    `startxref\n${end + catalog.length + pages.length}\n%%EOF\n`);
  return {
    end,
    document(bytes: Uint8Array) {
      const data = new Uint8Array(end + tail.length);
      data.set(bytes.subarray(0, end));
      // Preserve byte offsets, dropping the link to the full document's table.
      const at = xref + prev.index!;
      data.fill(32, at, at + prev[0].length);
      data.set(tail, end);
      return data;
    },
  };
}
