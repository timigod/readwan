import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { crc32, deflateRawSync } from 'node:zlib';
import { buildIsolatedEpubCsp } from '../../core/bake-contract.ts';
import { validatePublicationManifest } from '../../core/capabilities-contract.ts';
import { bake } from '../bake.ts';

function setup(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'bake-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const input = join(root, 'input');
  const output = join(root, 'output');
  mkdirSync(input);
  return { root, input, output };
}

// Real local records, checksums, central directory and a comment with a signature.
function zip(entries: [string, Buffer][], deflate = false) {
  const local = [], directory = [];
  let offset = 0;
  for (const [name, bytes] of entries) {
    const filename = Buffer.from(name);
    const compressed = deflate ? deflateRawSync(bytes) : bytes;
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(0x800, 6);
    header.writeUInt16LE(deflate ? 8 : 0, 8);
    header.writeUInt32LE(crc32(bytes), 14);
    header.writeUInt32LE(compressed.length, 18);
    header.writeUInt32LE(bytes.length, 22);
    header.writeUInt16LE(filename.length, 26);
    const record = Buffer.alloc(46);
    record.writeUInt32LE(0x02014b50);
    header.copy(record, 6, 4);
    record.writeUInt32LE(offset, 42);
    local.push(header, filename, compressed);
    directory.push(record, filename);
    offset += header.length + filename.length + compressed.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(Buffer.concat(directory).length, 12);
  end.writeUInt32LE(offset, 16);
  const comment = Buffer.from('PK\x05\x06 and a comment');
  end.writeUInt16LE(comment.length, 20);
  return Buffer.concat([...local, ...directory, end, comment]);
}

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const pages: [string, Buffer][] = [
  ['strip/10.png', png], ['strip/2.PNG', png], ['.hidden.png', png],
  ['__MACOSX/cover.jpg', png], ['ComicInfo.xml', Buffer.from('<ComicInfo/>')],
];
const pdf = Buffer.from('%PDF-1.7\n%%EOF');
const cli = join(import.meta.dirname, '..', 'readwan-bake.mjs');

function snapshot(root: string) {
  return readdirSync(root, { recursive: true, encoding: 'utf8', withFileTypes: true })
    .filter(file => file.isFile()).map(file => {
      const path = join(file.parentPath, file.name);
      return [path.slice(root.length), readFileSync(path)];
    }).sort(([a], [b]) => String(a).localeCompare(String(b)));
}

test('executable bakes a reproducible site with exact assets and validated manifests', t => {
  const { input, output } = setup(t);
  mkdirSync(join(input, 'Webtoons'));
  writeFileSync(join(input, 'Webtoons', 'Sky.cbz'), zip(pages, true));
  writeFileSync(join(input, 'Sky.zip'), zip(pages));
  writeFileSync(join(input, 'Book.epub'), zip([['mimetype', Buffer.from('application/epub+zip')]]));
  writeFileSync(join(input, 'Read_me.PDF'), pdf);
  writeFileSync(join(input, 'zz.pdf'), pdf);
  const run = () => {
    const result = spawnSync(process.execPath, [cli, 'bake', input, output, '--title', '<My Library>', '--base-url', '/shelf']);
    assert.equal(result.status, 0, result.stderr.toString());
  };
  run();
  const first = snapshot(output);
  run();
  assert.deepEqual(snapshot(output), first);
  const index = JSON.parse(readFileSync(join(output, 'library.json'), 'utf8'));
  assert.equal(index.title, '<My Library>');
  assert.equal(index.baseUrl, '/shelf/');
  assert.deepEqual(index.publications.map((p: {format: string}) => p.format).sort(), ['comic', 'epub', 'pdf', 'webtoon']);
  const html = readFileSync(join(output, 'index.html'), 'utf8');
  assert.match(html, /&lt;My Library&gt;/);
  assert.match(html, /href="\/shelf\/books\//);
  for (const entry of index.publications) {
    const manifest = JSON.parse(readFileSync(join(output, entry.manifestPath), 'utf8'));
    assert.deepEqual(validatePublicationManifest(manifest), { valid: true, errors: [] });
    const bytes = readFileSync(join(input, entry.sourceRelativePath));
    assert.deepEqual(readFileSync(join(output, manifest.assetPath)), bytes);
    assert.equal(entry.byteLength, bytes.length);
    assert.equal(entry.contentHash, createHash('sha256').update(bytes).digest('hex'));
    assert.ok(manifest.assetPath.startsWith(entry.assetPrefix + entry.contentHash));
    const images = manifest.chapters[0].pages;
    if (['webtoon', 'comic'].includes(entry.format)) {
      assert.deepEqual(images.map((p: {filename: string}) => p.filename), ['strip/2.PNG', 'strip/10.png']);
      assert.equal(images[0].dimensionsKnown, true);
      assert.equal(images[0].method, entry.format === 'webtoon' ? 8 : 0);
    } else assert.deepEqual(images, []);
  }
  const headers = readFileSync(join(output, '_headers'), 'utf8');
  assert.ok(headers.includes("/shelf/render-epub/*\n  Content-Security-Policy: " + buildIsolatedEpubCsp({ rendererOrigin: "'self'" })));
  assert.match(headers, /\/shelf\/books\/:edition\/assets\/\*\n  Cache-Control: public, max-age=31536000, immutable/);
});

test('skips hidden files, unsupported types, links and cycles', async t => {
  const { input, output, root } = setup(t);
  mkdirSync(join(input, '.secret'));
  writeFileSync(join(input, '.secret/hidden.pdf'), pdf);
  writeFileSync(join(input, 'outside.txt'), pdf);
  writeFileSync(join(root, 'outside.pdf'), pdf);
  symlinkSync(root, join(input, 'loop'));
  symlinkSync(join(root, 'outside.pdf'), join(input, 'link.pdf'));
  writeFileSync(join(input, 'volume.cbz'), zip(pages));
  const index = await bake(input, output);
  assert.deepEqual(index.publications.map(p => [p.format, p.defaultDirection]), [['manga', 'rtl']]);
  const pagesBefore = snapshot(output);
  writeFileSync(join(input, 'bad.cbz'), Buffer.from('truncated'));
  await assert.rejects(bake(input, output), /central directory/);
  assert.deepEqual(snapshot(output), pagesBefore);
});

test('unsafe archive paths, empty archives and mismatched headers are refused', async t => {
  const { input, output } = setup(t);
  const path = join(input, 'unsafe.zip');
  for (const name of ['../leak.png', '/leak.png', 'x\\..\\leak.png', 'C:/leak.png', 'x\0.png']) {
    writeFileSync(path, zip([[name, png]]));
    await assert.rejects(bake(input, output), /Unsafe/);
    assert.equal(existsSync(output), false);
  }
  writeFileSync(path, zip([]));
  await assert.rejects(bake(input, output), /no image pages/);
  const corrupt = zip(pages);
  corrupt[30] = 0;
  writeFileSync(path, corrupt);
  await assert.rejects(bake(input, output), /Invalid/);
});

test('rejects output escapes, overlapping trees, unowned files and header injection', async t => {
  const { root, input, output } = setup(t);
  await assert.rejects(bake(input, join(input, 'nested')), /separate/);
  await assert.rejects(bake(input, root), /separate/);
  for (const baseUrl of ['/../', '//host/', '/x\nHeader', '/%2e%2e/']) {
    await assert.rejects(bake(input, output, { baseUrl }), /base-url/);
  }
  symlinkSync(input, join(root, 'link'));
  await assert.rejects(bake(input, join(root, 'link', 'out')), /symbolic link/);
  await bake(input, output);
  symlinkSync(input, join(output, 'books'));
  await assert.rejects(bake(input, output), /symbolic link/);
  assert.deepEqual(readdirSync(input), []);
  assert.equal(spawnSync(process.execPath, [cli, 'bake', input, output, '--bad']).status, 1);
});

test('replacing a bake removes withdrawn files and preserves unexpected content', async t => {
  const { input, output } = setup(t);
  writeFileSync(join(input, 'first.pdf'), pdf);
  const first = await bake(input, output);
  const manifest = join(output, first.publications[0]!.manifestPath);
  assert.ok(existsSync(manifest));
  rmSync(join(input, 'first.pdf'));
  await bake(input, output);
  assert.equal(existsSync(manifest), false);
  writeFileSync(join(output, 'notes.txt'), 'keep');
  await assert.rejects(bake(input, output), /Unexpected/);
  assert.equal(readFileSync(join(output, 'notes.txt'), 'utf8'), 'keep');
});

test('a stored ZIP exposes the exact byte range and real image dimensions', async t => {
  const { input, output } = setup(t);
  const image = readFileSync(join(import.meta.dirname, '../../../web/design-system/art/covers/low-orbit.jpg'));
  const archive = zip([['第一話/1.jpg', image]]);
  writeFileSync(join(input, 'sample.zip'), archive);
  const { publications } = await bake(input, output);
  const manifest = JSON.parse(readFileSync(join(output, publications[0]!.manifestPath), 'utf8'));
  const [page] = manifest.chapters[0].pages;
  assert.equal(page.filename, '第一話/1.jpg');
  assert.deepEqual([page.width, page.height], [500, 765]);
  assert.deepEqual(archive.subarray(page.dataOffset, page.dataOffset + page.compressedLength), image);
});

test('stored and deflated pages need real image headers with nonzero dimensions', async t => {
  const { input, output } = setup(t);
  const empty = Buffer.from(png);
  empty.writeUInt32BE(0, 16);
  for (const deflated of [false, true]) {
    for (const bytes of [Buffer.from('not an image'), png.subarray(0, 12), empty]) {
      writeFileSync(join(input, 'broken.cbz'), zip([['001.jpg', bytes]], deflated));
      await assert.rejects(bake(input, output), /Invalid image header/);
      assert.equal(existsSync(output), false);
    }
  }
});
