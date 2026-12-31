const MiB = 1024 * 1024;
const keys = new Set(['/Type', '/Root', '/Pages', '/Parent', '/Kids', '/Contents', '/Count', '/Encrypt', '/Length', '/N', '/First', '/Filter']);
const text = new TextDecoder('latin1');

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
function ascii85(input: Uint8Array, limit: number) {
  const out = new Uint8Array(Math.min(limit, input.length * 4));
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

// The viewer can recover from malformed Flate data by substituting a blank.
// Use a strict zlib decoder for admission, with a limit on every filter layer.
async function inflate(data: Uint8Array, limit: number) {
  const reader = new Blob([new Uint8Array(data)]).stream().pipeThrough(new DecompressionStream('deflate')).getReader();
  const parts = [];
  let length = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    length += value.length;
    if (length > limit) {
      await reader.cancel();
      throw Error('PDF stream limit exceeded');
    }
    parts.push(value);
  }
  const output = new Uint8Array(length);
  let start = 0;
  for (const chunk of parts) {
    output.set(chunk, start);
    start += chunk.length;
  }
  return output;
}

async function decode(data: Uint8Array, filters: string | undefined, limit: number) {
  if (limit <= 0) throw Error('PDF stream limit exceeded');
  if (!filters) return data;
  const chain = filters.split(',');
  if (chain.length > 8) throw Error('Too many PDF filters');
  for (const filter of chain) {
    if (filter === '/FlateDecode' || filter === '/Fl') data = await inflate(data, limit);
    else if (filter === '/ASCII85Decode' || filter === '/A85') data = ascii85(data, limit);
    else throw Error('Unsupported PDF stream filter');
  }
  return data;
}

// PDF content operators, as in verifier/inspect.rs. Ignore operands, including
// names, comments, hex strings and nested or escaped literal strings.
const paints = new Set(['Tj', 'TJ', "'", '"', 'Do', 'BI', 'sh', 'S', 's', 'F', 'f', 'f*', 'B', 'B*', 'b', 'b*']);
function visibleContent(data: Uint8Array) {
  const source = text.decode(data);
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
interface PdfBytes {
  size: number;
  read(start: number, end: number): Promise<ArrayBuffer | null>;
}

interface StreamRange { start: number; stop: number; filter?: string }

// Keep only offsets for streams. In particular a scan's large image objects
// need neither decoding nor a second full-size copy in memory.
export async function structuralPdf({ size, read }: PdfBytes, recoveryOnly = false) {
  let base = 0, window = '';
  async function range(start: number, stop: number) {
    if (start < 0 || start > stop || stop > size) throw Error('Invalid PDF range');
    const data = await read(start, stop);
    if (!data || data.byteLength !== stop - start) throw Error('Short PDF read');
    return new Uint8Array(data);
  }
  async function at(start: number, length: number) {
    const stop = Math.min(size, start + length);
    if (start < base || stop > base + window.length) {
      base = start;
      window = text.decode(await range(start, Math.min(size, start + Math.max(MiB, length))));
    }
    return window.slice(start - base, stop - base);
  }
  if (!/^%PDF-(?:1\.[0-7]|2\.0)[ \t]*[\r\n]/.test(await at(0, 1024))) return false;
  const tail = /startxref\s+(\d+)\s+%%EOF\s*$/.exec(await at(Math.max(0, size - 1024), 1024));
  if (!tail) return false;
  const offset = Number(tail[1]);
  if (recoveryOnly && offset < size && /^(?:xref\b|\d+\s+\d+\s+obj\b)/.test(await at(offset, 64))) return false;

  const objects = new Map<string, Map<string, string>>();
  const streams = new Map<string, StreamRange>();
  let root: string | undefined, remaining = 32 * MiB, budget = 200_000;
  function remember(id: string, fields: Map<string, string>, stream?: StreamRange) {
    if (--budget < 0) throw Error('Too many PDF objects');
    const type = fields.get('/Type');
    if (stream) streams.set(id, stream);
    else streams.delete(id);
    if (fields.has('/Array') || type === '/Catalog' || type === '/Pages' || type === '/Page') objects.set(id, fields);
    else objects.delete(id);
  }
  async function unpack(fields: Map<string, string>, stream: StreamRange) {
    const count = Number(fields.get('/N')), first = Number(fields.get('/First'));
    if (!Number.isSafeInteger(count) || count < 1 || count > budget || !Number.isSafeInteger(first) || first < 1)
      throw Error('Invalid object stream index');
    const data = await contents(stream, Math.min(8 * MiB, remaining));
    remaining -= data.length;
    if (remaining < 0 || first > data.length || first > MiB) throw Error('Invalid object stream size');
    const text = new TextDecoder('latin1').decode(data);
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
  // Overlap windows for object headers and indirect-length end markers.
  async function find(pattern: RegExp, start: number) {
    while (start < size) {
      const chunk = await at(start, 64 * 1024);
      pattern.lastIndex = 0;
      const match = pattern.exec(chunk);
      if (match) return { match, start: start + match.index, end: start + pattern.lastIndex };
      if (start + chunk.length === size) break;
      start += chunk.length - 128;
    }
  }
  async function contents({ start, stop, filter }: StreamRange, limit: number) {
    if (stop - start > 32 * MiB) throw Error('PDF stream too large');
    return decode(await range(start, stop), filter, limit);
  }
  let cursor = 0;
  while (cursor < size) {
    const found = await find(header, cursor);
    if (!found) break;
    const { match, end: startDict } = found;
    // Most dictionaries fit in the current window. Refill across a boundary.
    const available = Math.min(MiB, base + window.length - startDict);
    let parsed;
    try {
      parsed = dictionary(await at(startDict, available), 0);
    } catch {
      if (available >= MiB || startDict + available >= size) return false;
      parsed = dictionary(await at(startDict, MiB), 0);
    }
    const { fields } = parsed;
    const end = startDict + parsed.end;
    const type = fields.get('/Type');
    if (!match[1] || type === '/XRef') {
      if (fields.has('/Encrypt')) return false;
      root = fields.get('/Root') ?? root;
    }
    cursor = end;
    if (!match[1]) continue;
    const id = match[1] + ' ' + match[2] + ' R';
    const after = await at(end, 128);
    const stream = /^\s*stream[ \t]*\r?\n/.exec(after);
    if (stream) {
      const start = end + stream[0].length;
      const length = Number(fields.get('/Length'));
      const stop = Number.isSafeInteger(length) && length >= 0 ? start + length :
        (await find(/endstream\s+endobj\b/g, start))?.start;
      if (stop === undefined || stop > size || !/^\s*endstream\s+endobj\b/.test(await at(stop, 128))) return false;
      // An indirect length leaves the delimiter before endstream outside the data.
      const delimiter = !Number.isSafeInteger(length) && stop > start
        ? /\r?\n$/.exec(await at(Math.max(start, stop - 2), Math.min(2, stop - start)))?.[0].length ?? 0 : 0;
      const span = { start, stop: stop - delimiter, filter: fields.get('/Filter') };
      remember(id, fields, span);
      if (type === '/ObjStm') await unpack(fields, span);
      cursor = stop;
    } else {
      if (!/^\s*endobj\b/.test(after)) return false;
      remember(id, fields);
    }
  }
  const catalog = root && objects.get(root);
  if (!catalog || catalog.get('/Type') !== '/Catalog') return false;
  function references(value = '') {
    const list = objects.get(value)?.get('/Array') ?? value;
    return list ? list.split(',') : [];
  }
  // Missing Contents and empty arrays are legal blanks. A failed lookup or
  // decode invalidates the document even if another stream already painted.
  let visible = false;
  async function checkPage(value?: string) {
    if (!value) return;
    let left = 16 * MiB;
    for (const id of references(value)) {
      const stream = streams.get(id);
      if (!stream) throw Error('Missing PDF stream');
      const data = await contents(stream, left);
      if (data.length > left) throw Error('PDF page too large');
      left -= data.length + 1;
      visible ||= visibleContent(data);
    }
  }
  const visited = new Set<string>();
  async function visit(id: string, depth: number): Promise<number> {
    if (depth >= 64 || visited.has(id)) throw Error('Invalid PDF page tree');
    visited.add(id);
    const pages = objects.get(id);
    if (pages?.get('/Type') !== '/Pages') throw Error('Missing PDF pages');
    let count = 0;
    for (const kid of references(pages.get('/Kids'))) {
      const child = objects.get(kid);
      if (child?.get('/Parent') !== id) throw Error('Invalid PDF parent');
      if (child.get('/Type') === '/Page') {
        await checkPage(child.get('/Contents'));
        count++;
      } else count += await visit(kid, depth + 1);
    }
    if (!count || count !== Number(pages.get('/Count'))) throw Error('Invalid PDF page count');
    return count;
  }
  const count = await visit(catalog.get('/Pages') ?? '', 0);
  return visible ? count : false;
}

// Keep the Node adapters out of the browser's shared stream reader.
export async function readablePdf(path: string, nodeLimit = 128 * MiB) {
  const { existsSync, promises: { open } } = process.getBuiltinModule('fs');
  const { spawnSync } = process.getBuiltinModule('child_process');
  const location = '../../web/app/node_modules/pdfjs-dist/legacy/build/pdf.mjs';
  const parser = new URL(location, import.meta.url);
  const input = await open(path, 'r');
  try {
    const { size } = await input.stat();
    const check = (recoveryOnly = false) => structuralPdf({
      size,
      async read(start, end) {
        const bytes = new ArrayBuffer(end - start);
        let pos = 0;
        while (pos < bytes.byteLength) {
          const { bytesRead } = await input.read(new Uint8Array(bytes, pos), 0, bytes.byteLength - pos, start + pos);
          if (!bytesRead) return null;
          pos += bytesRead;
        }
        return bytes;
      },
    }, recoveryOnly);
    if (existsSync(parser)) {
      const count = await check();
      if (!count) return false;
      const { getDocument } = await import(parser.href);
      const task = getDocument({ url: path, verbosity: 0, enableXfa: false, disableAutoFetch: true, disableStream: true });
      try {
        const file = await task.promise;
        if (file.numPages !== count) return false;
        await file.getPage(1);
        return true;
      } finally {
        await task.destroy();
      }
    }
    const result = spawnSync('pdfinfo', ['-f', '1', '-l', '1', '-box', path], {
      encoding: 'utf8', timeout: 30_000, env: { ...process.env, LC_ALL: 'C' },
    });
    if (result.error) {
      if (!('code' in result.error) || result.error.code !== 'ENOENT' || size > nodeLimit) return false;
      return !!(await check());
    }
    if (result.status === 0 && /^Pages:\s+[1-9]\d*$/m.test(result.stdout) &&
      /^Page\s+1 size:/m.test(result.stdout) && !result.stderr.includes('Syntax Error')) return !!(await check());
    return !!(await check(true));
  } catch {
    return false;
  } finally {
    await input.close();
  }
}
