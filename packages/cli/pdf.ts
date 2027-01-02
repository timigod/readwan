import { validateJpeg } from './jpeg.ts';

const MiB = 1024 * 1024;
const arrays = new Set(['/Kids', '/Contents', '/Filter', '/F', '/BBox', '/MediaBox', '/CropBox']);
const text = new TextDecoder('latin1');

// Read dictionary entries at their own depth only. Text, comments and nested
// resources can contain any of the names used by a page tree.
function dictionary(source: string, start: number) {
  source = source.slice(start, start + MiB);
  const tokens = /\s+|%[^\r\n]*|<<|>>|<[^>]*>|\d{1,10}\s+\d{1,5}\s+R\b|\/?[^\s()[\]<>/%]+|./y;
  const fields = new Map<string, string>();
  const ends: string[] = [];
  let key = '', arrayKey = '', nestedKey = '', nestedStart = 0;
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
      if (nestedKey && ends.length === 1) {
        fields.set(nestedKey, source.slice(nestedStart, tokens.lastIndex));
        nestedKey = '';
      }
      if (arrayKey && ends.length === (arrayObject ? 0 : 1)) {
        // Keep an array of streams distinct from a single dictionary value.
        fields.set(arrayKey === '/Contents' ? '/ContentsArray' : arrayKey, items.join(','));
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
        if (value === '<<') {
          nestedKey = key;
          nestedStart = tokens.lastIndex - 2;
        } else fields.set(key, value.replace(/\s+/g, ' '));
        if (value === '[' && arrays.has(key)) {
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

function asciiHex(input: Uint8Array, limit: number) {
  const out = new Uint8Array(Math.min(limit, Math.ceil(input.length / 2)));
  let digits = 0;
  for (const c of input) {
    if (c === 62) return out.subarray(0, Math.ceil(digits / 2));
    if ([0, 9, 10, 12, 13, 32].includes(c)) continue;
    const letter = c | 32;
    const digit = c >= 48 && c <= 57 ? c - 48 : letter >= 97 && letter <= 102 ? letter - 87 : -1;
    if (digit < 0 || digits >= out.length * 2)
      throw Error('Invalid ASCIIHex stream');
    out[digits >> 1] |= digit << (digits % 2 ? 0 : 4);
    digits++;
  }
  throw Error('Incomplete ASCIIHex stream');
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
    else if (filter === '/ASCIIHexDecode' || filter === '/AHx') data = asciiHex(data, limit);
    else throw Error('Unsupported PDF stream filter');
  }
  return data;
}

type Fields = Map<string, string>;

// Inspect resource references only. Skip strings, comments and inline image bytes.
function* references(source: string): Generator<{ op: 'Do' | 'Tf'; name: string } | { op: 'BI'; fields: Fields; start: number; stop: number }> {
  const tokens = /%[^\r\n]*|<<|>>|<[^>]*>|\(|\[|\]|\/?[^\s()[\]<>/%]+/g;
  let name = '', nested = 0;
  for (let match; (match = tokens.exec(source));) {
    const op = match[0];
    if (op.startsWith('%')) continue;
    if (op === '(') {
      let depth = 1;
      while (depth && tokens.lastIndex < source.length) {
        const c = source[tokens.lastIndex++];
        if (c === '\\') tokens.lastIndex++;
        else if (c === '(') depth++;
        else if (c === ')') depth--;
      }
      if (depth) throw Error('Incomplete PDF string');
      continue;
    }
    if (op === '<<' || op === '[') { nested++; continue; }
    if (op === '>>' || op === ']') { nested--; continue; }
    if (nested || Number.isFinite(Number(op))) continue;
    if (op.startsWith('/')) { name = op; continue; }
    if (op === 'Tf' || op === 'Do') yield { op, name };
    if (op === 'BI') {
      const begin = /\sID(?:\r\n|\s)/g, end = /\sEI(?=\s|$)/g;
      begin.lastIndex = tokens.lastIndex;
      const marker = begin.exec(source);
      if (!marker) throw Error('Missing inline image data');
      const fields = dictionary('<<' + source.slice(tokens.lastIndex, marker.index) + '>>', 0).fields;
      end.lastIndex = begin.lastIndex;
      const finish = end.exec(source);
      if (!finish) throw Error('Incomplete inline image');
      tokens.lastIndex = end.lastIndex;
      yield { op: 'BI', fields, start: begin.lastIndex, stop: finish.index };
    }
    name = '';
  }
}

// Rebuild the page index from object definitions instead of trusting startxref.
// A classic trailer and a PDF 1.5 cross-reference stream both identify the catalog.
interface PdfBytes {
  size: number;
  read(start: number, end: number): Promise<ArrayBuffer | null>;
}

interface StreamRange { start: number; stop: number; length?: number | string; filter?: string }

// Validate the page tree, stream boundaries and resources without interpreting paint.
export async function structuralPdf(
  { size, read }: PdfBytes,
  { recoveryOnly = false, recover, progress }: { recoveryOnly?: boolean; recover?: (offset: number) => void; progress?: () => void } = {},
) {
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
  const indexed = offset < size && /^(?:xref\b|\d+\s+\d+\s+obj\b)/.test(await at(offset, 64));
  if (recoveryOnly && indexed) return false;
  let recovered: number | undefined;

  const objects = new Map<string, Map<string, string>>();
  const streams = new Map<string, StreamRange>();
  const scalars = new Map<string, string>();
  function scalar(value = ''): string {
    for (let depth = 0; depth < 32; depth++) {
      const next = scalars.get(value);
      if (next === undefined) return value;
      value = next;
    }
    throw Error('Cyclic or too deep PDF reference');
  }
  function list(value = '') {
    const target = scalar(value);
    const array = objects.get(target)?.get('/Array') ?? target;
    return array ? array.split(',').map(scalarValue => scalar(scalarValue)) : [];
  }
  function integer(value?: string) {
    const n = scalar(value);
    return /^[+]?\d+$/.test(n) && Number.isSafeInteger(Number(n)) ? Number(n) : NaN;
  }
  const nulls = new Set<string>();
  const packed: { fields: Map<string, string>; stream: StreamRange }[] = [];
  const positions = new Map<string, number>();
  let root: string | undefined, remaining = 32 * MiB, budget = 200_000;
  function remember(id: string, position: number, value: Map<string, string> | string | null, stream?: StreamRange) {
    if (--budget < 0) throw Error('Too many PDF objects');
    // Deferred entries must not overwrite a later incremental update.
    if ((positions.get(id) ?? -1) > position) return;
    positions.set(id, position);
    nulls.delete(id);
    scalars.delete(id);
    if (value === null || typeof value === 'string') {
      if (value === null) nulls.add(id);
      else scalars.set(id, value);
      objects.delete(id);
      streams.delete(id);
      return;
    }
    const fields = value;
    if (stream) streams.set(id, stream);
    else streams.delete(id);
    objects.set(id, fields);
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
      const id = index[i] + ' 0 R';
      if (body.startsWith('<<') || body.startsWith('[')) remember(id, stream.start, dictionary(body, 0).fields);
      else if (body === 'null') remember(id, stream.start, null);
      else remember(id, stream.start, body.replace(/\s+/g, ' '));
    }
  }

  const header = /%[^\r\n]*|(?:^|\s)(?:(\d{1,10})\s+(\d{1,5})\s+obj\b|trailer\b)/g;
  const space = /^(?:\s|%[^\r\n]*)*/;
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
  async function streamEnd(stop: number) {
    if (stop <= size) return /^\s*endstream\s+endobj\b/.exec(await at(stop, 128));
  }
  async function streamBoundary(start: number, length?: string) {
    // Only direct lengths are final during the scan. An indirect value
    // could still be superseded by a later definition.
    if (length && /^\d+$/.test(length)) {
      const stop = start + Number(length);
      const marker = await streamEnd(stop);
      if (marker) return { stop, end: stop + marker[0].length, length: Number(length) };
    }
    const marker = await find(/endstream\s+endobj\b/g, start);
    if (marker) return { stop: marker.start, end: marker.end, length };
  }
  async function contents({ start, stop, length, filter }: StreamRange, limit: number) {
    // A marker found while scanning can itself be part of the data.
    // Validate a forward reference at the declared offset, independently.
    const exact = typeof length === 'string' ? integer(length) : length;
    const known = exact !== undefined && Number.isSafeInteger(exact) && (typeof length === 'number' || !!await streamEnd(start + exact));
    if (known) stop = start + exact;
    if (stop - start > 32 * MiB) throw Error('PDF stream too large');
    const bytes = await range(start, stop);
    filter = list(filter).join(',');
    if (known || bytes.at(-1) !== 10) return decode(bytes, filter, limit);
    // With no usable length, CR LF can be either a delimiter or the last
    // checksum byte followed by LF. Only retry this ambiguous boundary.
    if (bytes.at(-2) === 13) {
      try {
        return await decode(bytes.subarray(0, -2), filter, limit);
      } catch {
        return decode(bytes.subarray(0, -1), filter, limit);
      }
    }
    return decode(bytes.subarray(0, -1), filter, limit);
  }
  let cursor = 0;
  while (cursor < size) {
    const found = await find(header, cursor);
    if (!found) break;
    const { match, end: headerEnd } = found;
    cursor = headerEnd;
    if (match[0].startsWith('%')) continue;
    const body = await at(headerEnd, 64 * 1024);
    const skip = space.exec(body)![0].length;
    const startDict = headerEnd + skip;
    const id = match[1] + ' ' + match[2] + ' R';
    if (!body.startsWith('<<', skip) && !body.startsWith('[', skip)) {
      const atom = /^(null|\d+\s+\d+\s+R|[+-]?[.\d]+|\/[^\s()[\]<>/%]+)(?:\s|%[^\r\n]*[\r\n])+endobj\b/.exec(body.slice(skip));
      if (match[1] && atom) {
        remember(id, headerEnd, atom[1] === 'null' ? null : atom[1].replace(/\s+/g, ' '));
        cursor = startDict + atom[0].length;
      }
      continue;
    }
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
      if (type === '/XRef') recovered = found.start + match[0].search(/\d/);
      root = fields.get('/Root') ?? root;
    }
    cursor = end;
    if (!match[1]) continue;
    const after = await at(end, 128);
    const stream = /^\s*stream[ \t]*\r?\n/.exec(after);
    if (stream) {
      const start = end + stream[0].length;
      const boundary = await streamBoundary(start, fields.get('/Length'));
      if (!boundary) return false;
      const span = { start, stop: boundary.stop, length: boundary.length, filter: fields.get('/Filter') ?? fields.get('/F') };
      remember(id, headerEnd, fields, span);
      if (type === '/ObjStm') packed.push({ fields, stream: span });
      cursor = boundary.end;
    } else {
      const marker = /^\s*endobj\b/.exec(after);
      if (!marker) return false;
      remember(id, headerEnd, fields);
      cursor = end + marker[0].length;
    }
  }
  // Object streams may refer forward to a length. Page lengths in turn may
  // be integers stored inside one of those object streams.
  for (const { fields, stream } of packed) await unpack(fields, stream);
  const catalog = root && objects.get(root);
  if (!catalog || catalog.get('/Type') !== '/Catalog') return false;
  // A null dictionary value is absent (ISO 32000-1 7.3.9). Missing objects
  // and null members of a stream array are still errors. A failed lookup or
  // decode invalidates the document even if another stream already painted.
  const resolve = (value?: string) => value?.startsWith('<<') ? dictionary(value, 0).fields : objects.get(scalar(value));
  function inheritedFields(node: Fields, inherited: Fields) {
    const result = new Map(inherited);
    for (const key of ['/Resources', '/MediaBox', '/CropBox']) {
      const value = node.get(key);
      if (value && value !== 'null') result.set(key, value);
    }
    return result;
  }
  function checkBox(fields: Fields, key: string) {
    if (!fields.has(key)) return;
    const values = list(fields.get(key)).map(Number);
    if (values.length !== 4 || !values.every(Number.isFinite)) throw Error('Invalid PDF page box');
  }
  function dimensions(dict: Fields) {
    const width = integer(dict.get('/Width') ?? dict.get('/W'));
    const height = integer(dict.get('/Height') ?? dict.get('/H'));
    if (!(width > 0 && height > 0 && width * height <= 64 * MiB)) throw Error('Invalid PDF image dimensions');
    return { width, height };
  }

  async function checkImageStream(dict: Fields, load: (outer: string, limit: number) => Promise<Uint8Array>) {
    const { width, height } = dimensions(dict);
    const filters = list(dict.get('/Filter') ?? dict.get('/F'));
    if (filters.length > 8 || filters.some(name => !name.startsWith('/'))) throw Error('Invalid PDF image filters');
    const last = filters.at(-1);
    if (last === '/DCTDecode' || last === '/DCT') {
      const limit = Math.min(width * height * 8 + MiB, 256 * MiB);
      const jpeg = await load(filters.slice(0, -1).join(','), limit);
      if (jpeg.length > limit) throw Error('PDF image too large');
      validateJpeg(jpeg, width, height);
    } else if (filters.length === 1 && (last === '/FlateDecode' || last === '/Fl')) {
      await load(last, Math.min(width * height * 8 + height, 256 * MiB));
    }
  }

  // An image can appear on many pages. Validate its original bytes once,
  // before handing them to a renderer that can conceal missing blocks.
  const checked = new Set<string>();
  async function checkImage(id: string, mask = false) {
    if (checked.has(id)) return;
    const dict = objects.get(id), stream = streams.get(id);
    if (!dict || !stream) throw Error('Missing PDF image');
    for (const key of ['/SMask', '/Mask']) {
      const target = scalar(dict.get(key));
      if (!target || target === '/None' || target === 'null' || nulls.has(target)) continue;
      // A colour key is an array of sample ranges, not an image.
      if (key === '/Mask' && (target === '[' || objects.get(target)?.has('/Array'))) continue;
      if (mask) throw Error('Invalid PDF mask');
      await checkImage(target, true);
    }
    await checkImageStream(dict, (filter, limit) => contents({ ...stream, filter }, limit));
    checked.add(id);
  }
  // Inline image offsets are byte offsets. Preserve 0x80..0x9f even in
  // browsers whose latin1 decoder maps them to Windows-1252 characters.
  function programText(data: Uint8Array) {
    const source = text.decode(data);
    if (!source.includes('BI')) return source;
    const chunks = [];
    for (let i = 0; i < data.length; i += 8192)
      chunks.push(String.fromCharCode(...data.subarray(i, i + 8192)));
    return chunks.join('');
  }
  async function checkPage(page: Fields, inherited: Fields) {
    const value = page.get('/Contents');
    if (!value || value === 'null' || nulls.has(value)) return;
    const array = page.get('/ContentsArray');
    const ids = array === undefined ? list(value) : array ? array.split(',') : [];
    let left = 16 * MiB;
    const parts: string[] = [];
    for (const id of ids) {
      const stream = streams.get(id);
      if (!stream) throw Error('Missing PDF stream');
      const data = await contents(stream, left);
      if (data.length > left) throw Error('PDF page too large');
      left -= data.length + 1;
      parts.push(programText(data));
    }
    const fields = inheritedFields(page, inherited);
    checkBox(fields, '/MediaBox');
    checkBox(fields, '/CropBox');
    let budget = 32 * MiB;
    async function checkResources(program: string, resources?: Fields, depth = 0): Promise<void> {
      if (depth > 24 || (budget -= program.length) < 0) throw Error('PDF form limit exceeded');
      const fonts = resolve(resources?.get('/Font'));
      const external = resolve(resources?.get('/XObject'));
      for (const ref of references(program)) {
        if (ref.op === 'BI') {
          await checkImageStream(ref.fields, (filters, limit) => {
            const bytes = Uint8Array.from(program.slice(ref.start, ref.stop), c => c.charCodeAt(0));
            return decode(bytes, filters, limit);
          });
        } else if (ref.op === 'Tf') {
          if (!resolve(fonts?.get(ref.name))) throw Error('Missing PDF font');
        } else {
          const id = scalar(external?.get(ref.name));
          const object = objects.get(id), stream = streams.get(id);
          if (!stream || !object || stream.stop <= stream.start) throw Error('Missing PDF resource');
          const type = scalar(object.get('/Subtype'));
          if (type === '/Image') await checkImage(id);
          if (type === '/Form') {
            checkBox(object, '/BBox');
            const data = await contents(stream, Math.min(budget, 16 * MiB));
            await checkResources(programText(data), resolve(object.get('/Resources')) ?? resources, depth + 1);
          }
        }
      }
    }
    await checkResources(parts.join('\n'), resolve(fields.get('/Resources')));
  }
  const visited = new Set<string>();
  async function visit(id: string, depth: number, inherited: Fields = new Map()): Promise<number> {
    if (depth >= 64 || visited.has(id)) throw Error('Invalid PDF page tree');
    visited.add(id);
    const pages = objects.get(id);
    if (pages?.get('/Type') !== '/Pages') throw Error('Missing PDF pages');
    const resources = inheritedFields(pages, inherited);
    let count = 0;
    for (const kid of list(pages.get('/Kids'))) {
      const child = objects.get(kid);
      if (child?.get('/Parent') !== id) throw Error('Invalid PDF parent');
      if (child.get('/Type') === '/Page') {
        if (visited.has(kid)) throw Error('Duplicate PDF page');
        visited.add(kid);
        await checkPage(child, resources);
        progress?.();
        count++;
      } else count += await visit(kid, depth + 1, resources);
    }
    if (!count || count !== Number(pages.get('/Count'))) throw Error('Invalid PDF page count');
    return count;
  }
  const count = await visit(catalog.get('/Pages') ?? '', 0);
  if (!indexed && recovered !== undefined) recover?.(recovered);
  return count;
}

// The shared structural pass has already resolved content and resources.
// Blank leaves are allowed, but every page must render and the book needs visible ink.
export async function renderedPages(
  file: import('pdfjs-dist').PDFDocumentProxy, canvas: HTMLCanvasElement, annotationMode: number,
  progress?: () => void,
) {
  let visible = false;
  for (let number = 1; number <= file.numPages; number++) {
    const page = await file.getPage(number);
    try {
      const options = { annotationMode };
      const { width, height } = page.getViewport({ scale: 1 });
      const viewport = page.getViewport({ scale: 1024 / Math.max(width, height) });
      canvas.width = Math.ceil(viewport.width);
      canvas.height = Math.ceil(viewport.height);
      await page.render({ ...options, canvas, viewport, background: 'white' }).promise;
      if (!visible) {
        const pixels = canvas.getContext('2d')!.getImageData(0, 0, canvas.width, canvas.height);
        visible = pixels.data.some(channel => channel !== 255);
      }
      progress?.();
    } finally {
      page.cleanup();
      canvas.width = canvas.height = 0;
    }
  }
  if (!visible) throw Error('No readable PDF page');
  return file.numPages;
}

// Keep the Node adapters out of the browser's shared stream reader.
const install = 'To bake PDFs, install pdfjs-dist with npm ci --prefix web/app or put Poppler’s pdftoppm on PATH.';
export async function pdfCompositor() {
  const { existsSync } = process.getBuiltinModule('fs');
  const { spawnSync } = process.getBuiltinModule('child_process');
  const location = '../../web/app/node_modules/pdfjs-dist/legacy/build/pdf.mjs';
  const parser = new URL(location, import.meta.url);
  if (existsSync(parser)) {
    const pdf = await import(parser.href);
    if (typeof globalThis.DOMMatrix !== 'undefined') return { pdf, parser };
  }
  if (spawnSync('pdftoppm', ['-v'], { timeout: 5000 }).status !== 0) throw Error(install);
  return null;
}

export async function readablePdf(path: string, compositor: Awaited<ReturnType<typeof pdfCompositor>>) {
  const { promises: { open, copyFile, appendFile, mkdtemp, rm } } = process.getBuiltinModule('fs');
  const { join } = process.getBuiltinModule('path');
  const { tmpdir } = process.getBuiltinModule('os');
  let scratch: string | undefined;
  const { spawnSync } = process.getBuiltinModule('child_process');
  const input = await open(path, 'r');
  try {
    const { size } = await input.stat();
    const check = (options = {}) => structuralPdf({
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
    }, options);
    if (compositor) {
      const count = await check();
      if (!count) return false;
      const { pdf: { getDocument, AnnotationMode }, parser } = compositor;
      const task = getDocument({
        url: path, verbosity: 0, stopAtErrors: true, enableXfa: false, disableAutoFetch: true, disableStream: true,
        maxImageSize: 64 * MiB, disableWorkerRendering: true,
        standardFontDataUrl: new URL('../../standard_fonts/', parser).pathname,
        wasmUrl: new URL('../../wasm/', parser).pathname,
      });
      try {
        const file = await task.promise;
        if (file.numPages !== count) return false;
        const surface = file.canvasFactory.create(1, 1);
        try {
          return !!await renderedPages(file, surface.canvas, AnnotationMode.DISABLE);
        } finally {
          file.canvasFactory.destroy(surface);
        }
      } finally {
        await task.destroy();
      }
    }
    const result = spawnSync('pdfinfo', ['-f', '1', '-l', '1', '-box', path], {
      encoding: 'utf8', timeout: 30_000, env: { ...process.env, LC_ALL: 'C' },
    });
    const absent = result.error && 'code' in result.error && result.error.code === 'ENOENT';
    const known = result.status === 0 && /^Pages:\s+[1-9]\d*$/m.test(result.stdout) &&
      /^Page\s+1 size:/m.test(result.stdout) && !result.stderr.includes('Syntax Error');
    let offset: number | undefined;
    const count = await check({ recoveryOnly: !absent && !known, recover: (value: number) => { offset = value; } });
    if (!count) return false;
    // Poppler cannot rediscover a compressed index without a trailer. Point
    // it to the verified cross-reference stream on a disposable copy only.
    if (offset !== undefined) {
      scratch = await mkdtemp(join(tmpdir(), 'readwan-pdf-'));
      const copy = join(scratch, 'recovered.pdf');
      await copyFile(path, copy);
      await appendFile(copy, '\nstartxref\n' + offset + '\n%%EOF\n');
      path = copy;
    }
    let visible = false;
    for (let n = 1; n <= count; n++) {
      const page = spawnSync('pdftoppm', [
        '-singlefile', '-f', String(n), '-l', String(n), '-hide-annotations', '-cropbox', '-scale-to', '1024', path,
      ], { timeout: 30_000, maxBuffer: 4 * MiB });
      if (page.error && 'code' in page.error && page.error.code === 'ENOENT') throw Error(install);
      if (page.status !== 0) return false;
      const header = /^P6\s+(\d+)\s+(\d+)\s+255\s/.exec(page.stdout.toString('ascii', 0, 64));
      if (!header || page.stdout.length !== header[0].length + Number(header[1]) * Number(header[2]) * 3) return false;
      visible ||= page.stdout.subarray(header[0].length).some(channel => channel !== 255);
    }
    return visible;
  } catch (error) {
    if (error instanceof Error && error.message === install) throw error;
    return false;
  } finally {
    await input.close();
    if (scratch) await rm(scratch, { recursive: true, force: true });
  }
}
