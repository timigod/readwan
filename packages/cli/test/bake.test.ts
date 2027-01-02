import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { crc32, deflateRawSync, deflateSync } from 'node:zlib';
import { buildIsolatedEpubCsp } from '../../core/bake-contract.ts';
import { validatePublicationManifest } from '../../core/capabilities-contract.ts';
import { paintedPdf, jpegScans, admittedPaint, rejectedPaint, noInk, realInk, blankLeaves, invalidLeaves, damagedPages, indirectPdf, lostContent } from '../../../web/app/test/pdf-fixtures.mjs';
import { bake } from '../bake.ts';
import { structuralPdf } from '../pdf.ts';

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
// A real page tree with a classic cross-reference table, independent of the web build.
function makePdf(contents = '7 0 R', damaged = false, wrapped = false, leaves?: string[]) {
  const filter = wrapped ? '/ASCII85Decode /FlateDecode' : '/FlateDecode';
  const bytes = wrapped ? Buffer.from('GapQd0MjG,US:_A1]S2>!se~>') : deflateSync('0 0 50 50 re f');
  if (damaged) bytes.fill(0);
  const page = '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 400] /Resources << >>';
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R 4 0 R 5 0 R 6 0 R] /Count 4 >>',
    ...(leaves ?? ['', contents, '', '']).map(ref => page + (ref ? ' /Contents ' + ref : '') + ' >>'),
    `<< /Filter [${filter}] /Length ${bytes.length} >>\nstream\n${bytes.toString('latin1')}\nendstream`,
    '[9 0 R 7 0 R]',
    '<< /Length 14 >>\nstream\n0 0 50 50 re f\nendstream',
  ];
  let data = '%PDF-1.7\n';
  const offsets = objects.map((body, i) => {
    const offset = data.length;
    data += `${i+1} 0 obj\n${body}\nendobj\n`;
    return String(offset).padStart(10, '0') + ' 00000 n \n';
  });
  const start = data.length;
  data += 'xref\n0 10\n0000000000 65535 f \n' + offsets.join('');
  return Buffer.from(data + `trailer\n<< /Size 10 /Root 1 0 R >>\nstartxref\n${start}\n%%EOF`, 'latin1');
}
const pdf = makePdf();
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

test('EPUB bytes under three names bake as one prose download after every addition', async t => {
  const built = join(import.meta.dirname, '../../../web/app/dist/assets/demo/moby-dick.epub');
  const epub = existsSync(built) ? readFileSync(built) : zip([
    ['mimetype', Buffer.from('application/epub+zip')], ['art.png', png],
    ['META-INF/container.xml', Buffer.from('<container><rootfiles><rootfile full-path="book.opf"/></rootfiles></container>')],
    ['book.opf', Buffer.from('<package><manifest><item id="c" href="chapter.xhtml"/></manifest><spine><itemref idref="c"/></spine></package>')],
    ['chapter.xhtml', Buffer.from('<html><body>Cetology</body></html>')],
  ]);
  for (const order of ['zce', 'zec', 'cze', 'cez', 'ezc', 'ecz']) {
    const { input, output } = setup(t);
    let correct = '';
    for (const [i, code] of [...order].entries()) {
      const ext = { z: 'zip', c: 'cbz', e: 'epub' }[code];
      const name = String.fromCharCode(65 + i) + '.' + ext;
      if (ext === 'epub') correct = name;
      writeFileSync(join(input, name), epub);
      const { publications } = await bake(input, output);
      assert.equal(publications.length, 1, order);
      const entry = publications[0]!;
      if (correct) assert.equal(entry.sourceRelativePath, correct);
      assert.deepEqual([entry.format, entry.defaultDirection], ['epub', 'ltr']);
      const manifest = JSON.parse(readFileSync(join(output, entry.manifestPath), 'utf8'));
      assert.equal(manifest.format, 'epub');
      assert.deepEqual(manifest.chapters[0].pages, []);
      assert.match(manifest.assetPath, /\.epub$/);
      assert.deepEqual(readFileSync(join(output, manifest.assetPath)), epub);
      assert.ok(readFileSync(join(output, 'index.html'), 'utf8').includes('/' + manifest.assetPath + '" download'));
    }
  }
});

test('ZIP inspection checks deflated MIME data and the package even without a MIME file', async t => {
  const { input, output } = setup(t);
  writeFileSync(join(input, 'MIME.cbz'), zip([['mimetype', Buffer.from('application/epub+zip')], ...pages], true));
  writeFileSync(join(input, 'Container.zip'), zip([['META-INF/container.xml', Buffer.from('<container/>')],
    ['OPS/book.opf', Buffer.from('<package/>')], ...pages], true));
  for (const ext of ['cbz', 'zip'])
    writeFileSync(join(input, 'Pictures.' + ext), zip([['mimetype', Buffer.from('image/png')], ...pages], ext === 'zip'));
  const { publications } = await bake(input, output);
  assert.deepEqual(publications.map(b => b.format).sort(), ['comic', 'epub', 'epub', 'manga']);
  for (const item of publications.filter(b => b.format !== 'epub')) {
    const manifest = JSON.parse(readFileSync(join(output, item.manifestPath), 'utf8'));
    assert.equal(manifest.chapters[0].pages.length, 2);
  }
});

test('a PDF needs a readable page before any asset, manifest or link is published', async t => {
  const { input, output } = setup(t);
  const built = join(import.meta.dirname, '../../../web/app/dist/assets/demo/walden.pdf');
  const control = existsSync(built) ? readFileSync(built) : pdf;
  const damaged = Buffer.concat([control.subarray(0, 80), control.subarray(-38)]);
  assert.equal(damaged.length, 118);
  writeFileSync(join(input, 'Damaged.pdf'), damaged);
  if (existsSync(built)) writeFileSync(join(input, 'LostContent.pdf'), lostContent(control));
  writeFileSync(join(input, 'LostArray.pdf'), makePdf('8 0 R', true));
  writeFileSync(join(input, 'Markers.pdf'), '%PDF-1.7\n%%EOF');
  writeFileSync(join(input, 'Field Notes.pdf'), control);
  writeFileSync(join(input, 'Legacy.pdf'), pdf.toString('latin1').replace(/startxref\n\d+/, 'startxref\n000'), 'latin1');
  const calculus = process.env.READWAN_CALCULUS_PDF;
  if (calculus) writeFileSync(join(input, 'Calculus.pdf'), readFileSync(calculus));
  const { publications } = await bake(input, output);
  assert.deepEqual(publications.map(b => b.title), [...(calculus ? ['Calculus'] : []), 'Field Notes', 'Legacy']);
  const html = readFileSync(join(output, 'index.html'), 'utf8');
  assert.doesNotMatch(html, /Damaged|Markers/);
  assert.equal(html.match(/ download>/g)?.length, publications.length);
  assert.equal(snapshot(output).filter(([file]) => String(file).endsWith('.pdf')).length, publications.length);
});

// A real source-only checkout, even when the viewer dependencies are installed here.
function standalone(t: TestContext) {
  const { root, input, output } = setup(t);
  const packages = join(root, 'packages');
  for (const dir of ['cli', 'core']) mkdirSync(join(packages, dir), { recursive: true });
  for (const file of ['cli/readwan-bake.mjs', 'cli/bake.ts', 'cli/archive.ts', 'cli/pdf.ts', 'cli/jpeg.ts',
    'core/bake-contract.ts', 'core/capabilities-contract.ts'])
    copyFileSync(join(import.meta.dirname, '../..', file), join(packages, file));
  const invoke = (...options: string[]) => spawnSync(process.execPath,
    [...options, join(packages, 'cli/readwan-bake.mjs'), 'bake', input, output],
    { encoding: 'utf8', env: { ...process.env, PATH: root } });
  function run(...options: string[]) {
    const child = invoke(...options);
    assert.equal(child.status, 0, child.stderr);
    return JSON.parse(readFileSync(join(output, 'library.json'), 'utf8')).publications
      .map((item: { sourceRelativePath: string }) => item.sourceRelativePath).sort();
  }
  function install(tool: 'pdfinfo' | 'pdftoppm' | 'pdfjs-dist') {
    if (tool === 'pdfjs-dist') {
      const modules = join(root, 'web/app/node_modules');
      mkdirSync(modules, { recursive: true });
      symlinkSync(join(import.meta.dirname, '../../../web/app/node_modules/pdfjs-dist'), join(modules, tool), 'dir');
    } else {
      const result = spawnSync('which', [tool], { encoding: 'utf8' });
      assert.equal(result.status, 0, 'Install Poppler to test ' + tool);
      symlinkSync(result.stdout.trim(), join(root, tool));
    }
  }
  return { root, input, output, invoke, run, install };
}

test('bare Node bakes EPUB, CBZ and ZIP without a PDF renderer', t => {
  const { input, output, run, invoke } = standalone(t);
  writeFileSync(join(input, 'Book.epub'), zip([['mimetype', Buffer.from('application/epub+zip')]]));
  writeFileSync(join(input, 'Comic.cbz'), zip(pages));
  writeFileSync(join(input, 'Strip.zip'), zip(pages, true));
  assert.deepEqual(run(), ['Book.epub', 'Comic.cbz', 'Strip.zip']);
  const before = snapshot(output);
  mkdirSync(join(input, 'More'));
  writeFileSync(join(input, 'More', 'Empty.PDF'), '');
  const missing = invoke();
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /npm ci --prefix web\/app.*pdftoppm/);
  assert.deepEqual(snapshot(output), before);
});

test('pdftoppm reads classic and compressed page trees and recovers a broken startxref', t => {
  const { root, input, run, install } = standalone(t);
  install('pdftoppm');
  const built = join(import.meta.dirname, '../../../web/app/dist/assets/demo/walden.pdf');
  const walden = existsSync(built) ? readFileSync(built) : pdf;
  const broken = Buffer.from(walden.toString('latin1').replace(/startxref\s+\d+/, 'startxref\n0'), 'latin1');
  const damaged = Buffer.concat([walden.subarray(0, 80), walden.subarray(-38)]);
  assert.equal(damaged.length, 118);
  if (existsSync(built)) writeFileSync(join(input, 'LostContent.pdf'), lostContent(walden));
  writeFileSync(join(input, 'Walden.pdf'), walden);
  writeFileSync(join(input, 'Recovered.pdf'), broken);
  writeFileSync(join(input, 'Classic.pdf'), pdf.toString('latin1').replace('1.7', '1.4'), 'latin1');
  writeFileSync(join(input, 'Damaged.pdf'), damaged);
  writeFileSync(join(input, 'Header.pdf'), walden.subarray(0, 80));
  writeFileSync(join(input, 'Empty.pdf'), pdf.toString('latin1').replace('/Count 4', '/Count 0'), 'latin1');
  writeFileSync(join(input, 'Missing.pdf'), pdf.toString('latin1').replace('/Kids [3', '/Kids [9'), 'latin1');
  writeFileSync(join(input, 'Detached.pdf'), pdf.toString('latin1').replace('/Root 1', '/Root 2'), 'latin1');
  writeFileSync(join(input, 'Fake.pdf'), pdf.toString('latin1').replaceAll('/Type /Page ', '/Title (/Type /Page) '), 'latin1');
  writeFileSync(join(input, 'Garbage.pdf'), '%PDF-1.7\n/Type /Pages /Count 1 /Type /Page\nstartxref\n0\n%%EOF');
  assert.deepEqual(run(), ['Classic.pdf', 'Recovered.pdf', 'Walden.pdf']);
  // A system parser that cannot recover the index must not rule out a valid page tree.
  writeFileSync(join(root, 'pdfinfo'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  assert.deepEqual(run(), ['Recovered.pdf']);
});

test('blank opening, direct and indirect arrays require decodable page contents with or without pdfinfo', t => {
  const { root, input, run, install } = standalone(t);
  install('pdftoppm');
  writeFileSync(join(input, 'Blank first.pdf'), pdf);
  writeFileSync(join(input, 'Indirect.pdf'), makePdf('8 0 R'));
  writeFileSync(join(input, 'Wrapped.pdf'), makePdf('7 0 R', false, true));
  writeFileSync(join(input, 'LostWrapped.pdf'), makePdf('7 0 R', true, true));
  writeFileSync(join(input, 'Array.pdf'), makePdf('[9 0 R 7 0 R]'));
  writeFileSync(join(input, 'Lost.pdf'), makePdf('7 0 R', true));
  writeFileSync(join(input, 'LostArray.pdf'), makePdf('[9 0 R 7 0 R]', true));
  writeFileSync(join(input, 'LostIndirect.pdf'), makePdf('8 0 R', true));
  writeFileSync(join(input, 'Dangling.pdf'), makePdf('[9 0 R 99 0 R]'));
  writeFileSync(join(input, 'Empty.pdf'), makePdf('[]'));
  const expected = ['Array.pdf', 'Blank first.pdf', 'Indirect.pdf', 'Wrapped.pdf'];
  const calculus = process.env.READWAN_CALCULUS_PDF;
  if (calculus) {
    copyFileSync(calculus, join(input, 'Calculus.pdf'));
    expected.splice(2, 0, 'Calculus.pdf');
  }
  assert.deepEqual(run(), expected);
  writeFileSync(join(root, 'pdfinfo'), '#!/bin/sh\necho "Pages: 4"\necho "Page 1 size: 300 x 400"\n', { mode: 0o755 });
  assert.deepEqual(run(), expected);
});

test('pdfinfo timeout and output overflow skip that PDF and finish baking other books', t => {
  const { root, input, run, install } = standalone(t);
  install('pdftoppm');
  writeFileSync(join(input, 'Slow.pdf'), pdf);
  writeFileSync(join(input, 'Strips.cbz'), zip(pages));
  // Simulate the spawnSync result without waiting for the actual 30 second deadline.
  for (const code of ['ETIMEDOUT', 'ENOBUFS']) {
    const preload = join(root, 'spawn.mjs');
    writeFileSync(preload, `
      import child from 'node:child_process';
      import { syncBuiltinESMExports } from 'node:module';
      const spawn = child.spawnSync;
      child.spawnSync = (name, ...args) => name === 'pdfinfo'
        ? { error: Object.assign(new Error(), { code: '${code}' }) } : spawn(name, ...args);
      syncBuiltinESMExports();
    `);
    assert.deepEqual(run('--import', preload), ['Strips.cbz']);
  }
});

for (const mode of ['Node', 'pdfinfo', 'pdftoppm', 'Poppler', 'pdfjs-dist']) {
  test(mode + ': PDF admission, recovery and repeat bake with JPEG scans and blank composites', async t => {
    const { root, input, output, run, invoke, install } = standalone(t);
    if (mode === 'Poppler' || mode === 'pdfinfo') install('pdfinfo');
    if (mode === 'Poppler' || mode === 'pdftoppm') install('pdftoppm');
    if (mode === 'pdfjs-dist') install('pdfjs-dist');
    const scans = await jpegScans();
    const walden = readFileSync(join(import.meta.dirname, '../../../web/app/dist/assets/demo/walden.pdf'));
    const valid = [
      ...realInk, ...admittedPaint, ...blankLeaves, ...scans.valid,
      ['Walden.pdf', walden],
      ['Classic.pdf', Buffer.from(pdf.toString('latin1').replace('1.7', '1.4'), 'latin1')],
      ['Recovered.pdf', Buffer.from(walden.toString('latin1').replace(/startxref\s+\d+/, 'startxref\n0'), 'latin1')],
    ];
    if (process.env.READWAN_NULL_PDF) valid.push(['Original.pdf', readFileSync(process.env.READWAN_NULL_PDF)]);
    const expected = valid.map(([name]) => name).sort();
    for (const [name, bytes] of valid) writeFileSync(join(input, name), bytes);
    const missing = mode === 'Node' || mode === 'pdfinfo';
    if (missing) {
      const fresh = invoke();
      assert.equal(fresh.status, 1);
      assert.match(fresh.stderr, /pdfjs-dist.*npm ci --prefix web\/app.*pdftoppm.*PATH/);
      assert(!existsSync(output));
      // Seed a real site with the scans, then remove the only compositor.
      install('pdftoppm');
    }
    assert.deepEqual(run(), expected);
    const before = snapshot(output);
    const index = JSON.parse(readFileSync(join(output, 'library.json'), 'utf8'));
    for (const row of index.publications) {
      const manifest = JSON.parse(readFileSync(join(output, row.manifestPath), 'utf8'));
      assert.deepEqual(readFileSync(join(output, manifest.assetPath)), readFileSync(join(input, row.sourceRelativePath)));
    }
    for (const [name, bytes] of [...damagedPages(walden), ...noInk, ...rejectedPaint, ...invalidLeaves, ...scans.invalid])
      writeFileSync(join(input, name), bytes);
    writeFileSync(join(input, 'Array.pdf'), makePdf('[9 0 R 7 0 R]', true));
    writeFileSync(join(input, 'LostIndirect.pdf'), makePdf('8 0 R', true));
    writeFileSync(join(input, 'Missing.pdf'), makePdf('[9 0 R 99 0 R]'));
    if (missing) {
      rmSync(join(root, 'pdftoppm'));
      const child = invoke();
      assert.equal(child.status, 1);
      assert.match(child.stderr, /pdfjs-dist.*npm ci --prefix web\/app.*pdftoppm.*PATH/);
    } else {
      assert.deepEqual(run(), expected);
    }
    assert.deepEqual(snapshot(output), before);
  });
}

test('forward lengths preserve a final CR, with same-line objects and comments after obj', t => {
  const { input, run, install } = standalone(t);
  install('pdftoppm');
  writeFileSync(join(input, 'Indirect.pdf'), indirectPdf());
  writeFileSync(join(input, 'SameLine.pdf'), indirectPdf({ separator: ' ' }));
  writeFileSync(join(input, 'Comments.pdf'), indirectPdf({ comment: ' % comment\n' }));
  assert.deepEqual(run(), ['Comments.pdf', 'Indirect.pdf', 'SameLine.pdf']);
});

test('missing or corrupt stream lengths recover either delimiter without hiding broken data', t => {
  const { input, run, install } = standalone(t);
  install('pdftoppm');
  writeFileSync(join(input, 'Missing.pdf'), indirectPdf({ length: '' }));
  writeFileSync(join(input, 'Corrupt.pdf'), indirectPdf({ length: '/Length 99999', eol: '\r\n' }));
  const broken = indirectPdf({ length: '/Length 99 0 R' });
  broken[broken.indexOf('stream\n') + 7] ^= 1;
  writeFileSync(join(input, 'Broken.pdf'), broken);
  assert.deepEqual(run(), ['Corrupt.pdf', 'Missing.pdf']);
});

test('structure alone has no say in whether a composited page is visible', async () => {
  for (const [name, bytes] of rejectedPaint) {
    if (!['ClipTriangle.pdf', 'CoveredTwice.pdf', 'OffPageText.pdf'].includes(name)) continue;
    assert.equal(await structuralPdf({
      size: bytes.length,
      async read(start, end) { return new Uint8Array(bytes.subarray(start, end)).buffer; },
    }), 1, name);
  }
});

test('object streams resolve forward lengths, stream arrays and indirect null leaves', async () => {
  const ink = deflateSync('% endstream endobj\n0 0 50 50 re f', { level: 0 });
  const length = String(ink.length);
  const array = '[4 0 R]';
  const index = '5 0 6 ' + (length.length + 1) + ' 9 ' + (length.length + array.length + 2) + ' ';
  const packed = deflateSync(index + length + ' ' + array + ' null');
  // Extra whitespace before both markers makes delimiter guessing insufficient.
  const stream = (data: Buffer, length: string, fields = '') =>
    '<< ' + fields + ' /Filter /FlateDecode /Length ' + length + ' >>\nstream\n' +
    data.toString('latin1') + '\n\nendstream\nendobj\n';
  const bytes = Buffer.from('%PDF-1.7\n' +
    '1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj\n' +
    '2 0 obj << /Type /Pages /Kids [3 0 R 10 0 R] /Count 2 >> endobj\n' +
    '3 0 obj << /Type /Page /Parent 2 0 R /Contents 6 0 R >> endobj\n' +
    '10 0 obj << /Type /Page /Parent 2 0 R /Contents 9 0 R >> endobj\n' +
    '4 0 obj ' + stream(ink, '5 0 R') +
    '7 0 obj ' + stream(packed, '8 2 R', '/Type /ObjStm /N 3 /First ' + index.length) +
    '8 2 obj % length\n' + packed.length + ' endobj 8 0 obj 1 endobj\n' +
    'trailer << /Root 1 0 R >>\nstartxref\n0\n%%EOF', 'latin1');
  const reads: Buffer[] = [];
  assert.equal(await structuralPdf({
    size: bytes.length,
    async read(start, end) {
      const data = bytes.subarray(start, end);
      reads.push(data);
      return new Uint8Array(data).buffer;
    },
  }), 2);
  assert.ok(reads.some(data => data.equals(packed)));
  assert.ok(reads.some(data => data.equals(ink)));
});

test('inline and indirect image filters cannot hide a partial scan behind a valid page', async () => {
  const jpeg = readFileSync(new URL('../../../server/crates/readwan-acquire/src/verifier/progressive.jpg', import.meta.url));
  const check = (bytes: Buffer) => structuralPdf({
    size: bytes.length,
    async read(start, end) { return Uint8Array.from(bytes.subarray(start, end)).buffer; },
  });
  for (const filter of ['/DCT', '[/AHx /Fl /DCT]']) {
    const inline = (data: Buffer) => paintedPdf('0 0 20 20 re f BI /W 23 /H 32 /BPC 8 /CS /RGB /F ' + filter +
      ' ID ' + (filter === '/DCT' ? data.toString('latin1') : deflateSync(data).toString('hex') + '>') + ' EI');
    assert.equal(await check(inline(jpeg)), 1);
    await assert.rejects(check(inline(jpeg.subarray(0, -5))));
  }
});
