import { readSync } from 'node:fs';
import { constants, inflateRawSync } from 'node:zlib';
import { isEpubContainer, normalizeSafeRelativePath } from '../core/bake-contract.ts';

const order = new Intl.Collator('en', { numeric: true });
const headerLimit = 64 * 1024;

function read(fd: number, start: number, length: number) {
  const bytes = Buffer.alloc(length);
  for (let offset = 0; offset < length;) {
    const count = readSync(fd, bytes, offset, length - offset, start + offset);
    if (!count) throw new Error('Truncated ZIP record');
    offset += count;
  }
  return bytes;
}

// Only inspect the header. Never allocate memory according to an untrusted expanded size.
function dimensions(data: Buffer) {
  if (data.length >= 24 && data.toString('ascii', 12, 16) === 'IHDR' && data.toString('latin1', 0, 8) === '\x89PNG\r\n\x1a\n') {
    return { width: data.readUInt32BE(16), height: data.readUInt32BE(20) };
  }
  if (data.length >= 10 && /^GIF8[79]a$/.test(data.toString('ascii', 0, 6))) {
    return { width: data.readUInt16LE(6), height: data.readUInt16LE(8) };
  }
  if (data.length >= 30 && data.toString('ascii', 0, 4) === 'RIFF' && data.toString('ascii', 8, 12) === 'WEBP') {
    switch (data.toString('ascii', 12, 16)) {
      case 'VP8X': return { width: data.readUIntLE(24, 3) + 1, height: data.readUIntLE(27, 3) + 1 };
      case 'VP8 ': return { width: data.readUInt16LE(26) & 16383, height: data.readUInt16LE(28) & 16383 };
      case 'VP8L': {
        const bits = data.readUInt32LE(21);
        return { width: (bits & 16383) + 1, height: ((bits >>> 14) & 16383) + 1 };
      }
    }
  }
  if (data[0] === 0xff && data[1] === 0xd8) {
    for (let pos = 2; pos + 9 <= data.length && data[pos] === 0xff;) {
      const marker = data[pos + 1]!;
      if (marker === 0xff) { pos++; continue; }
      if (marker === 0xda || marker === 0xd9) break;
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
        return { width: data.readUInt16BE(pos + 7), height: data.readUInt16BE(pos + 5) };
      }
      pos += 2 + data.readUInt16BE(pos + 2);
    }
  }
}

// Inspect only a bounded prefix, even when the first deflate block expands enormously.
function imageHeader(fd: number, offset: number, length: number, method: number) {
  let size = Math.min(length, method === 0 ? headerLimit : 4096);
  let data = read(fd, offset, size);
  if (method === 8) {
    for (;;) {
      try {
        data = inflateRawSync(data.subarray(0, size), {
          finishFlush: size === length ? constants.Z_FINISH : constants.Z_SYNC_FLUSH,
          maxOutputLength: headerLimit,
        });
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ERR_BUFFER_TOO_LARGE' || size < 2) throw error;
        size = Math.floor(size / 2);
      }
    }
  }
  const shape = dimensions(data);
  if (shape?.width && shape.height) return shape;
  // AVIF dimensions are inside nested boxes. A JPEG frame may follow a long metadata segment.
  const avif = data.length >= 16 && data.toString('ascii', 4, 8) === 'ftyp'
    && /avif|avis/.test(data.toString('ascii', 8, Math.min(data.length, data.readUInt32BE(0))));
  if (avif || (!shape && size < length && data[0] === 0xff && data[1] === 0xd8)) return;
  throw new Error('Invalid image header');
}

export function inspectArchive(fd: number, size: number) {
  const tail = read(fd, Math.max(0, size - 65557), Math.min(size, 65557));
  let end = tail.length - 22;
  while (end >= 0 && (tail.readUInt32LE(end) !== 0x06054b50 ||
    end + 22 + tail.readUInt16LE(end + 20) !== tail.length)) end--;
  if (end < 0) throw new Error('Missing ZIP central directory');
  const count = tail.readUInt16LE(end + 10);
  let pos = tail.readUInt32LE(end + 16);
  const start = pos;
  const limit = size - tail.length + end;
  if (tail.readUInt32LE(end + 4) || tail.readUInt16LE(end + 8) !== count ||
      count === 65535 || pos + tail.readUInt32LE(end + 12) !== limit) {
    throw new Error('Invalid, multi-volume or ZIP64 directory');
  }

  if (limit - start > 32 * 1024 * 1024) throw new Error('ZIP directory exceeds 32 MiB');
  const pictures = [];
  let mimetype = '';
  const names = new Set<string>();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  for (let i = 0; i < count; i++) {
    const entry = read(fd, pos, 46);
    const nameSize = entry.readUInt16LE(28);
    const next = pos + 46 + nameSize + entry.readUInt16LE(30) + entry.readUInt16LE(32);
    if (entry.readUInt32LE(0) !== 0x02014b50 || next > limit || nameSize > 4096) {
      throw new Error('Invalid ZIP directory entry');
    }
    const raw = read(fd, pos + 46, nameSize);
    const filename = decoder.decode(raw);
    pos = next;
    const path = filename.replace(/\/$/, '');
    if (normalizeSafeRelativePath(path) !== path || /^[a-z]:/i.test(path) ||
        /[\x00-\x1f]/.test(path) || (entry.readUInt32LE(38) >>> 28) === 10 || names.has(filename)) {
      throw new Error('Unsafe or duplicate ZIP path');
    }
    names.add(filename);
    const method = entry.readUInt16LE(10);
    const offset = entry.readUInt32LE(42);
    const length = entry.readUInt32LE(20);
    const local = read(fd, offset, 30);
    const dataOffset = offset + 30 + nameSize + local.readUInt16LE(28);
    if (local.readUInt32LE(0) !== 0x04034b50 || dataOffset + length > start ||
        local.readUInt16LE(26) !== nameSize || !raw.equals(read(fd, offset + 30, nameSize)) ||
        (entry.readUInt16LE(8) | local.readUInt16LE(6)) & 1 ||
        ![0, 8].includes(method) || local.readUInt16LE(8) !== method) {
      throw new Error('Invalid, encrypted or unsupported ZIP entry');
    }
    if (filename.toLowerCase() === 'mimetype' && entry.readUInt32LE(24) <= 256) {
      if (length > headerLimit) throw new Error('Oversized ZIP mimetype');
      const bytes = read(fd, dataOffset, length);
      mimetype = (method === 8 ? inflateRawSync(bytes, { maxOutputLength: 256 }) : bytes).toString();
    }
    if (/(^|\/)(\.|__MACOSX\/)/i.test(filename) || !/\.(jpe?g|png|gif|webp|avif)$/i.test(filename)) continue;
    pictures.push({ filename, dataOffset, length, method });
  }
  if (pos !== limit) throw new Error('Invalid ZIP directory');
  if (isEpubContainer([...names], mimetype)) return { epub: true, pages: [] };
  if (!pictures.length) throw new Error('Invalid directory or no image pages');
  const pages = pictures.map(({ filename, dataOffset, length, method }) => {
    const shape = imageHeader(fd, dataOffset, length, method);
    // When the header does not fit, the reader must measure on decode.
    // Use a normalized unit square until then, never claim pixel dimensions.
    const { width, height } = shape ?? { width: 1, height: 1 };
    return { filename, width, height, dimensionsKnown: !!shape, isGreyscale: false,
      isSpread: width > height, dataOffset, compressedLength: length, method };
  });
  pages.sort((a, b) => order.compare(a.filename, b.filename));
  return { epub: false, pages: pages.map((page, index) => ({ index, ...page })) };
}
