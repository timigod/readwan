import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { inflateSync } from 'node:zlib';

const MiB = 1024 * 1024;
const keys = new Set(['/Type', '/Root', '/Pages', '/Parent', '/Kids', '/Count', '/Encrypt', '/Length', '/N', '/First', '/Filter']);
const parser = new URL('../../web/app/node_modules/pdfjs-dist/legacy/build/pdf.mjs', import.meta.url);

// Read dictionary entries at their own depth only. Text, comments and nested
// resources can contain any of the names used by a page tree.
function dictionary(source: string, start: number) {
  source = source.slice(start, start + MiB);
  const tokens = /\s+|%[^\r\n]*|<<|>>|<[^>]*>|\d{1,10}\s+\d{1,5}\s+R\b|\/?[^\s()[\]<>/%]+|./y;
  const fields = new Map<string, string>();
  const ends: string[] = [];
  let key = '', firstInArray = '';
  while (tokens.lastIndex < source.length) {
    let value = tokens.exec(source)?.[0];
    if (!value) break;
    if (/^[%\s]/.test(value)) continue;
    if (value === '(') {
      let level = 1;
      while (level && tokens.lastIndex < source.length) {
        const c = source[tokens.lastIndex++];
        if (c === '\\') tokens.lastIndex++;
        if (c === '(') level++;
        if (c === ')') level--;
      }
      value = '()';
    }
    if (value === '>>' || value === ']') {
      if (value !== ends.pop()) throw Error('Mismatched PDF delimiters');
      if (ends.length === 1) firstInArray = '';
      if (!ends.length) return { fields, end: start + tokens.lastIndex };
      continue;
    }
    if (ends.length === 1) {
      if (!key) key = value;
      else {
        if (keys.has(key)) fields.set(key, value.replace(/\s+/g, ' '));
        if (value === '[' && (key === '/Kids' || key === '/Filter')) firstInArray = key;
        key = '';
      }
    } else if (firstInArray) {
      // Follow the first child to page one. A single filter can also be an array.
      fields.set(firstInArray, value.replace(/\s+/g, ' '));
      firstInArray = '';
    }
    if (value === '<<') ends.push('>>');
    if (value === '[') ends.push(']');
    if (ends.length > 64) throw Error('Too many nested PDF objects');
  }
  throw Error('Incomplete PDF dictionary');
}

// Rebuild the page index from object definitions instead of trusting startxref.
// A classic trailer and a PDF 1.5 cross-reference stream both identify the catalog.
function structuralPdf(path: string, recoveryOnly: boolean) {
  if (statSync(path).size > 128 * MiB) return false;
  const bytes = readFileSync(path);
  const source = bytes.toString('latin1');
  const tail = /startxref\s+(\d+)\s+%%EOF\s*$/.exec(source.slice(-1024));
  if (!/^%PDF-(?:1\.[0-7]|2\.0)[ \t]*[\r\n]/.test(source) || !tail) return false;
  const offset = Number(tail[1]);
  if (recoveryOnly && /^(?:xref\b|\d+\s+\d+\s+obj\b)/.test(source.slice(offset, offset + 64))) return false;

  const objects = new Map<string, Map<string, string>>();
  let root: string | undefined, remaining = 32 * MiB, budget = 200_000;
  function remember(id: string, fields: Map<string, string>) {
    if (--budget < 0) throw Error('Too many PDF objects');
    const type = fields.get('/Type');
    if (type === '/Catalog' || type === '/Pages' || type === '/Page') objects.set(id, fields);
    else objects.delete(id);
  }
  function unpack(fields: Map<string, string>, data: Buffer) {
    const count = Number(fields.get('/N')), first = Number(fields.get('/First'));
    if (!Number.isSafeInteger(count) || count < 1 || count > budget || !Number.isSafeInteger(first) || first < 1)
      throw Error('Invalid object stream index');
    const filter = fields.get('/Filter');
    if (filter === '/FlateDecode') data = inflateSync(data, { maxOutputLength: Math.min(8 * MiB, remaining) });
    else if (filter) throw Error('Unsupported object stream filter');
    remaining -= data.length;
    if (remaining < 0 || first > data.length || first > MiB) throw Error('Invalid object stream size');
    const text = data.toString('latin1');
    const index = text.slice(0, first).trim().split(/\s+/).map(Number);
    if (index.length !== count * 2) throw Error('Invalid object stream header');
    for (let i = 0; i < index.length; i += 2) {
      const start = first + index[i + 1], end = i + 2 < index.length ? first + index[i + 3] : text.length;
      if (!(start >= first && start < end && end <= text.length)) throw Error('Invalid object offset');
      const body = text.slice(start, end).trim();
      if (body.startsWith('<<')) remember(index[i] + ' 0 R', dictionary(body, 0).fields);
    }
  }

  const header = /(?:^|[\r\n])[ \t]*(?:(\d{1,10})\s+(\d{1,5})\s+obj\b|trailer\b)\s*(?=<<)/g;
  for (let match; (match = header.exec(source));) {
    const { fields, end } = dictionary(source, header.lastIndex);
    const type = fields.get('/Type');
    if (!match[1] || type === '/XRef') {
      if (fields.has('/Encrypt')) return false;
      root = fields.get('/Root') ?? root;
    }
    header.lastIndex = end;
    if (!match[1]) continue;
    const stream = /^\s*stream[ \t]*\r?\n/.exec(source.slice(end, end + 128));
    if (stream) {
      const start = end + stream[0].length;
      const length = Number(fields.get('/Length'));
      const stop = Number.isSafeInteger(length) && length >= 0 ? start + length : source.indexOf('endstream', start);
      if (stop < start || !/^\s*endstream\s+endobj\b/.test(source.slice(stop, stop + 128))) return false;
      if (type === '/ObjStm') unpack(fields, bytes.subarray(start, stop));
      header.lastIndex = stop;
    } else {
      if (!/^\s*endobj\b/.test(source.slice(end, end + 128))) return false;
      remember(match[1] + ' ' + match[2] + ' R', fields);
    }
  }
  const catalog = root && objects.get(root);
  if (!catalog || catalog.get('/Type') !== '/Catalog') return false;
  let id = catalog.get('/Pages');
  for (let depth = 0; id && depth < 64; depth++) {
    const pages = objects.get(id);
    if (pages?.get('/Type') !== '/Pages' || !/^[1-9]\d*$/.test(pages.get('/Count') ?? '')) return false;
    const kid = pages.get('/Kids');
    const child = kid && objects.get(kid);
    if (!child || child.get('/Parent') !== id) return false;
    if (child.get('/Type') === '/Page') return true;
    id = kid;
  }
  return false;
}

export async function readablePdf(path: string) {
  try {
    if (existsSync(parser)) {
      const { getDocument } = await import(parser.href);
      const task = getDocument({ url: path, verbosity: 0, enableXfa: false });
      try {
        const file = await task.promise;
        if (!(file.numPages >= 1)) return false;
        await file.getPage(1);
        return true;
      } finally {
        await task.destroy();
      }
    }
    const result = spawnSync('pdfinfo', ['-f', '1', '-l', '1', '-box', path], {
      encoding: 'utf8', timeout: 30_000, env: { ...process.env, LC_ALL: 'C' },
    });
    if (result.error) return 'code' in result.error && result.error.code === 'ENOENT' && structuralPdf(path, false);
    if (result.status === 0 && /^Pages:\s+[1-9]\d*$/m.test(result.stdout) &&
      /^Page\s+1 size:/m.test(result.stdout) && !result.stderr.includes('Syntax Error')) return true;
    return structuralPdf(path, true);
  } catch {
    return false;
  }
}
