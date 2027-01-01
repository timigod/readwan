import assert from 'node:assert/strict';
import test from 'node:test';
import { previewSection } from '../../../packages/reader-literary/pdf-preview.ts';

const size = 10_000_000;
const header = '%PDF-1.6\n%binary\n1 0 obj\n<< /Linearized 1 /L 10000000 /O 3 /N 12 /E 500 >>\nendobj\n';
const trailer = 'xref\n1 1\n0000000017 00000 n \ntrailer << /Size 42 /Prev 9999000 /Root 2 0 R >>\n';
const prefix = (s: string) => new TextEncoder().encode(s.padEnd(512, ' '));

test('a temporary catalog points at the first page without modifying the remote bytes', () => {
  for (const table of [trailer, '4 0 obj\n<< /Type /XRef /Size 42 /Prev 9999000 >>\nstream\n']) {
    const original = prefix(header + table);
    const section = previewSection(original, size)!;
    assert.equal(section.end, 500);
    const text = new TextDecoder().decode(section.document(original));
    assert.deepEqual(original, prefix(header + table));
    assert(!text.includes('/Prev 9999000'));
    assert(text.includes('/Kids [3 0 R]'));
    assert(text.includes('/Prev ' + header.length + ' >>'));
    assert(text.includes('startxref\n' + text.indexOf('xref\n42 2') + '\n'));
  }
});

test('skip preview for complete, non-linearized, unsafe or unsupported opening sections', () => {
  assert.equal(previewSection(prefix(header + trailer), 512), undefined);
  for (const invalid of [
    header, header.replace('/Linearized 1', '/Other 1') + trailer,
    header.replace('/E 500', '/E 9000000') + trailer, header.replace('/O 3', '/O 42') + trailer,
    header.replace('/N 12', '/N 1') + trailer, header.replace('/L 10000000', '/L 99') + trailer,
    header.replace('/O 3', '/O 3 /P 1') + trailer, header + trailer.replace('/Prev', '/Other'),
    header + trailer.replace('/Root', '/Encrypt'), '1 0 obj <<>> endobj\n' + header + trailer,
  ]) assert.equal(previewSection(prefix(invalid), size), undefined);
});
