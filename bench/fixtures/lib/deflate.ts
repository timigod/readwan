/**
 * Fixed-Huffman DEFLATE with a single-probe LZ77 matcher.
 *
 * Fixture digests are pinned, so the compressed bytes must be identical on every machine. Node's zlib output
 * changes between zlib versions and CPU architectures (SIMD matchers); this encoder only uses integer arithmetic.
 */
const LEN_BASE = [3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99, 115, 131, 163, 195, 227, 258];
const LEN_EXTRA = [0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0];
const DIST_BASE = [1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025, 1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577];
const MIN_MATCH = 4;
const MAX_MATCH = 258;
const WINDOW = 32768;
const HASH_BITS = 15;

function reverseBits(value: number, count: number): number {
  let out = 0;
  for (let i = 0; i < count; i++) out |= ((value >> i) & 1) << (count - 1 - i);
  return out;
}

const SYM_CODE = new Uint16Array(288);
const SYM_BITS = new Uint8Array(288);
for (let s = 0; s < 288; s++) {
  const [code, bits] =
    s < 144 ? [0x30 + s, 8] : s < 256 ? [0x190 + s - 144, 9] : s < 280 ? [s - 256, 7] : [0xc0 + s - 280, 8];
  SYM_CODE[s] = reverseBits(code, bits);
  SYM_BITS[s] = bits;
}
const LEN_SYM = new Uint8Array(MAX_MATCH + 1);
for (let len = 3, i = 0; len <= MAX_MATCH; len++) {
  while (i + 1 < LEN_BASE.length && len >= LEN_BASE[i + 1]!) i++;
  LEN_SYM[len] = i;
}

export function deflateRaw(src: Uint8Array): Uint8Array {
  const out = new Uint8Array(src.length + (src.length >> 3) + 32);
  let op = 0;
  let acc = 0;
  let nbits = 0;
  const put = (value: number, count: number) => {
    acc |= value << nbits;
    nbits += count;
    while (nbits >= 8) {
      out[op++] = acc & 255;
      acc >>>= 8;
      nbits -= 8;
    }
  };
  const head = new Int32Array(1 << HASH_BITS).fill(-1);
  const n = src.length;
  put(1, 1); // final block
  put(1, 2); // fixed Huffman
  let i = 0;
  while (i < n) {
    let len = 0;
    let dist = 0;
    if (i + MIN_MATCH <= n) {
      const word = src[i]! | (src[i + 1]! << 8) | (src[i + 2]! << 16) | (src[i + 3]! << 24);
      const slot = Math.imul(word, 0x9e3779b1) >>> (32 - HASH_BITS);
      const prev = head[slot]!;
      head[slot] = i;
      if (prev >= 0 && i - prev <= WINDOW) {
        const max = Math.min(MAX_MATCH, n - i);
        while (len < max && src[prev + len] === src[i + len]) len++;
        dist = i - prev;
      }
    }
    if (len < MIN_MATCH) {
      const sym = src[i++]!;
      put(SYM_CODE[sym]!, SYM_BITS[sym]!);
      continue;
    }
    const li = LEN_SYM[len]!;
    put(SYM_CODE[257 + li]!, SYM_BITS[257 + li]!);
    put(len - LEN_BASE[li]!, LEN_EXTRA[li]!);
    let di = DIST_BASE.length - 1;
    while (DIST_BASE[di]! > dist) di--;
    put(reverseBits(di, 5), 5);
    put(dist - DIST_BASE[di]!, di < 4 ? 0 : (di >> 1) - 1);
    i += len;
  }
  put(SYM_CODE[256]!, SYM_BITS[256]!);
  if (nbits > 0) put(0, 8 - nbits);
  return out.subarray(0, op);
}

export function deflateZlib(src: Uint8Array): Uint8Array {
  let a = 1;
  let b = 0;
  for (let i = 0; i < src.length; ) {
    const end = Math.min(i + 3800, src.length);
    for (; i < end; i++) {
      a += src[i]!;
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  const raw = deflateRaw(src);
  const out = new Uint8Array(raw.length + 6);
  out[0] = 0x78;
  out[1] = 0x01;
  out.set(raw, 2);
  new DataView(out.buffer).setUint32(raw.length + 2, ((b << 16) | a) >>> 0);
  return out;
}
