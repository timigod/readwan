import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { inflateSync } from 'node:zlib';

const MiB = 1024 * 1024;
const keys = new Set(['/Type', '/Root', '/Pages', '/Parent', '/Kids', '/Contents', '/Count', '/Encrypt', '/Length', '/N', '/First', '/Filter']);
const parser = new URL('../../web/app/node_modules/pdfjs-dist/legacy/build/pdf.mjs', import.meta.url);

// Read dictionary entries at their own depth only. Text, comments and nested
// resources can contain any of the names used by a page tree.
function dictionary(source: string, start: number) {
  source = source.slice(start, start + MiB);
  const tokens = /\s+|%[^\r\n]*|<<|>>|<[^>]*>|\d{1,10}\s+\d{1,5}\s+R\b|\/?[^\s()[\]<>/%]+|./y;
  const fields = new Map<string, string>();
  const ends: string[] = [];
  let key = '', arrayKey = '';
  let items: string[] = [];
  const arrayObject = source.startsWith('[');
  if (arrayObject) arrayKey = '/Array';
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
      if (arrayKey && ends.length === (arrayObject ? 0 : 1)) {
        fields.set(arrayKey, items.join(','));
        arrayKey = '';
      }
      if (!ends.length) return { fields, end: start + tokens.lastIndex };
      continue;
    }
    if (arrayKey && ends.length === (arrayObject ? 1 : 2)) {
      items.push(value.replace(/\s+/g, ' '));
    } else if (!arrayObject && ends.length === 1) {
      if (!key) key = value;
      else {
        if (keys.has(key)) fields.set(key, value.replace(/\s+/g, ' '));
        if (value === '[' && keys.has(key)) {
          arrayKey = key;
          items = [];
        }
        key = '';
      }
    }
    if (value === '<<') ends.push('>>');
    if (value === '[') ends.push(']');
    if (ends.length > 64) throw Error('Too many nested PDF objects');
  }
  throw Error('Incomplete PDF dictionary');
}

// Some writers wrap Flate data in ASCII85. Decode the chain in order;
// accepting the wrapper as raw page commands would miss a broken inner stream.
function ascii85(input: Buffer, limit: number) {
  const out = Buffer.allocUnsafe(Math.min(limit, input.length * 4));
  let offset = 0, digits = 0, word = 0;
  function emit(count: number) {
    if (offset + count > out.length || word > 0xffffffff) throw Error('Invalid ASCII85 group');
    for (let i = 0; i < count; i++) out[offset++] = word >>> (24 - i * 8);
    digits = word = 0;
  }
  for (let i = 0; i < input.length; i++) {
    const c = input[i];
    if (c === 126 && input[i + 1] === 62 && digits !== 1) { // ~>
      if (digits) {
        const count = digits - 1;
        for (; digits < 5; digits++) word = word * 85 + 84;
        emit(count);
      }
      return out.subarray(0, offset);
    }
    if ([0, 9, 10, 12, 13, 32].includes(c)) continue;
    if (c === 122 && !digits) { // z abbreviates four zero bytes
      emit(4);
      continue;
    }
    if (c < 33 || c > 117) throw Error('Invalid ASCII85 character');
    word = word * 85 + c - 33;
    if (++digits === 5) emit(4);
  }
  throw Error('Incomplete ASCII85 stream');
}

function decode(data: Buffer, filters: string | undefined, limit: number) {
  if (limit <= 0) throw Error('PDF stream limit exceeded');
  if (!filters) return data;
  const chain = filters.split(',');
  if (chain.length > 8) throw Error('Too many PDF filters');
  for (const filter of chain) {
    if (filter === '/FlateDecode' || filter === '/Fl') data = inflateSync(data, { maxOutputLength: limit });
    else if (filter === '/ASCII85Decode' || filter === '/A85') data = ascii85(data, limit);
    else throw Error('Unsupported PDF stream filter');
  }
  return data;
}

// PDF content operators, as in verifier/inspect.rs. Ignore operands, including
// names, comments, hex strings and nested or escaped literal strings.
const paints = new Set(['Tj', 'TJ', "'", '"', 'Do', 'BI', 'sh', 'S', 's', 'F', 'f', 'f*', 'B', 'B*', 'b', 'b*']);
function visibleContent(data: Buffer) {
  const source = data.toString('latin1');
  const tokens = /%[^\r\n]*|<<|<[^>]*>|\(|\/?[^\s()[\]<>/%]+/g;
  for (let match; (match = tokens.exec(source));) {
    if (paints.has(match[0])) return true;
    if (match[0] !== '(') continue;
    let depth = 1;
    while (depth && tokens.lastIndex < source.length) {
      const c = source[tokens.lastIndex++];
      if (c === '\\') tokens.lastIndex++;
      if (c === '(') depth++;
      if (c === ')') depth--;
    }
  }
  return false;
}

// Rebuild the page index from object definitions instead of trusting startxref.
// A classic trailer and a PDF 1.5 cross-reference stream both identify the catalog.
function structuralPdf(path: string, recoveryOnly: boolean) {
  const bytes = readFileSync(path);
  const source = bytes.toString('latin1');
  const tail = /startxref\s+(\d+)\s+%%EOF\s*$/.exec(source.slice(-1024));
  if (!/^%PDF-(?:1\.[0-7]|2\.0)[ \t]*[\r\n]/.test(source) || !tail) return false;
  const offset = Number(tail[1]);
  if (recoveryOnly && /^(?:xref\b|\d+\s+\d+\s+obj\b)/.test(source.slice(offset, offset + 64))) return false;

  const objects = new Map<string, Map<string, string>>();
  const streams = new Map<string, { data: Buffer; filter?: string }>();
  let root: string | undefined, remaining = 32 * MiB, budget = 200_000;
  function remember(id: string, fields: Map<string, string>, data?: Buffer) {
    if (--budget < 0) throw Error('Too many PDF objects');
    const type = fields.get('/Type');
    if (data) streams.set(id, { data, filter: fields.get('/Filter') });
    else streams.delete(id);
    if (fields.has('/Array') || type === '/Catalog' || type === '/Pages' || type === '/Page') objects.set(id, fields);
    else objects.delete(id);
  }
  function unpack(fields: Map<string, string>, data: Buffer) {
    const count = Number(fields.get('/N')), first = Number(fields.get('/First'));
    if (!Number.isSafeInteger(count) || count < 1 || count > budget || !Number.isSafeInteger(first) || first < 1)
      throw Error('Invalid object stream index');
    data = decode(data, fields.get('/Filter'), Math.min(8 * MiB, remaining));
    remaining -= data.length;
    if (remaining < 0 || first > data.length || first > MiB) throw Error('Invalid object stream size');
    const text = data.toString('latin1');
    const index = text.slice(0, first).trim().split(/\s+/).map(Number);
    if (index.length !== count * 2) throw Error('Invalid object stream header');
    for (let i = 0; i < index.length; i += 2) {
      const start = first + index[i + 1], end = i + 2 < index.length ? first + index[i + 3] : text.length;
      if (!(start >= first && start < end && end <= text.length)) throw Error('Invalid object offset');
      const body = text.slice(start, end).trim();
      if (body.startsWith('<<') || body.startsWith('[')) remember(index[i] + ' 0 R', dictionary(body, 0).fields);
    }
  }

  const header = /(?:^|[\r\n])[ \t]*(?:(\d{1,10})\s+(\d{1,5})\s+obj\b|trailer\b)\s*(?=<<|\[)/g;
  for (let match; (match = header.exec(source));) {
    const { fields, end } = dictionary(source, header.lastIndex);
    const type = fields.get('/Type');
    if (!match[1] || type === '/XRef') {
      if (fields.has('/Encrypt')) return false;
      root = fields.get('/Root') ?? root;
    }
    header.lastIndex = end;
    if (!match[1]) continue;
    const id = match[1] + ' ' + match[2] + ' R';
    const stream = /^\s*stream[ \t]*\r?\n/.exec(source.slice(end, end + 128));
    if (stream) {
      const start = end + stream[0].length;
      const length = Number(fields.get('/Length'));
      const stop = Number.isSafeInteger(length) && length >= 0 ? start + length : source.indexOf('endstream', start);
      if (stop < start || !/^\s*endstream\s+endobj\b/.test(source.slice(stop, stop + 128))) return false;
      const data = bytes.subarray(start, stop);
      remember(id, fields, data);
      if (type === '/ObjStm') unpack(fields, data);
      header.lastIndex = stop;
    } else {
      if (!/^\s*endobj\b/.test(source.slice(end, end + 128))) return false;
      remember(id, fields);
    }
  }
  const catalog = root && objects.get(root);
  if (!catalog || catalog.get('/Type') !== '/Catalog') return false;
  function references(value = '') {
    return (objects.get(value)?.get('/Array') ?? value).split(',');
  }
  // A blank leaf is legal. One leaf must paint, and all its streams must
  // decode, including streams after the first paint in a /Contents array.
  function visiblePage(contents?: string) {
    let left = 16 * MiB, visible = false;
    for (const id of references(contents)) {
      const stream = streams.get(id);
      if (!stream || left <= 0) return false;
      let data: Buffer;
      try {
        data = decode(stream.data, stream.filter, left);
      } catch {
        return false;
      }
      if (data.length > left) return false;
      left -= data.length + 1;
      visible ||= visibleContent(data);
    }
    return visible;
  }
  const visited = new Set<string>();
  function visit(id: string, depth: number): boolean {
    if (depth >= 64 || visited.has(id)) return false;
    visited.add(id);
    const pages = objects.get(id);
    if (pages?.get('/Type') !== '/Pages' || !/^[1-9]\d*$/.test(pages.get('/Count') ?? '')) return false;
    for (const kid of references(pages.get('/Kids'))) {
      const child = objects.get(kid);
      if (child?.get('/Parent') !== id) return false;
      if (child.get('/Type') === '/Page' ? visiblePage(child.get('/Contents')) : visit(kid, depth + 1))
        return true;
    }
    return false;
  }
  return visit(catalog.get('/Pages') ?? '', 0);
}

export async function readablePdf(path: string) {
  try {
    if (statSync(path).size > 128 * MiB) return false;
    if (existsSync(parser)) {
      if (!structuralPdf(path, false)) return false;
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
      /^Page\s+1 size:/m.test(result.stdout) && !result.stderr.includes('Syntax Error')) return structuralPdf(path, false);
    return structuralPdf(path, true);
  } catch {
    return false;
  }
}
