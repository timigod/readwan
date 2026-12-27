import zlib from 'node:zlib';
import { readZip } from './zip.ts';

const count = (text: string, pattern: RegExp): number => text.match(pattern)?.length ?? 0;

function inspectEpub(bytes: Uint8Array): Record<string, unknown> {
  const files = readZip(bytes);
  const names = [...files.keys()];
  const text = (suffix: string) => files.get(names.find((n) => n.endsWith(suffix)) ?? '')?.toString('utf8') ?? '';
  const opf = text('.opf');
  const docs = names.filter((n) => n.endsWith('.xhtml')).map((n) => files.get(n)!.toString('utf8')).join('\n');
  const css = names.filter((n) => n.endsWith('.css')).map((n) => files.get(n)!.toString('utf8')).join('\n');
  const vertical = /writing-mode:\s*vertical-rl/.test(css);
  return {
    direction: vertical ? 'vertical-rl' : /page-progression-direction="rtl"/.test(opf) ? 'rtl' : 'ltr',
    spineItems: count(opf, /<itemref\b/g),
    footnoteCount: count(text('endnotes.xhtml'), /<li id="note-/g),
    noterefCount: count(docs, /epub:type="noteref"/g),
    rubyCount: count(docs, /<ruby>/g),
  };
}

/** Page count from the PDF page tree, which may sit in compressed object streams. Counting page objects would
 * also count superseded copies left behind by incremental updates such as arXiv's margin stamp. */
function inspectPdf(bytes: Uint8Array): Record<string, unknown> {
  let text = Buffer.from(bytes).toString('latin1');
  for (const { index, 0: head } of [...text.matchAll(/\/Type\s*\/ObjStm[\s\S]{0,300}?stream\r?\n/g)]) {
    const start = index + head.length;
    text += zlib.inflateSync(bytes.subarray(start, text.indexOf('endstream', start))).toString('latin1');
  }
  const trees = text.match(/<<[^<>]*\/Type\s*\/Pages\b[^<>]*>>/g) ?? [];
  return { pageCount: Math.max(0, ...trees.map((tree) => Number(/\/Count\s+(\d+)/.exec(tree)?.[1] ?? 0))) };
}

/** Facts measured from the file itself, to hold against the `golden` block in the manifest. */
export function inspect(format: string, bytes: Uint8Array): Record<string, unknown> {
  if (format === 'epub') return inspectEpub(bytes);
  if (format === 'pdf') return inspectPdf(bytes);
  return { pageCount: [...readZip(bytes).keys()].filter((n) => /\.(png|jpe?g)$/.test(n)).length };
}

/** Golden keys that can be measured and do not match. */
export function goldenMismatches(golden: Record<string, unknown>, measured: Record<string, unknown>): string[] {
  return Object.keys(measured)
    .filter((key) => key in golden && golden[key] !== measured[key])
    .map((key) => `golden.${key} is ${String(golden[key])}, file has ${String(measured[key])}`);
}
