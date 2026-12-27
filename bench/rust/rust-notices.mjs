// Writes the licence texts of every crate that is linked into the server.
// Usage: node bench/rust/rust-notices.mjs <output file> [target triple]
// Without a triple, crates for every platform are listed.
import { execFileSync } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, join, relative, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const root = resolve(import.meta.dirname, '../..');
const LICENCE = /^(licen[cs]e|copying|copyright|notice|unlicense)/i;
const PROSE = new Set([
  '',
  '.md',
  '.txt',
  '.0',
  '.mit',
  '.apache',
  '.apache2',
  '.bsd',
  '.isc',
  '.mpl',
  '.zlib',
]);

/** Licence files anywhere in a crate, so C code that a crate carries along is covered too. */
function licences(folder) {
  return readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .filter((file) => {
      const inFolder = /^licen[cs]es$/i.test(basename(dirname(file)));
      return (
        (inFolder || LICENCE.test(basename(file))) && (inFolder || PROSE.has(extname(file).toLowerCase()))
      );
    })
    .sort();
}

/** For a crate that names its licence and leaves the text out. */
function standard({ name, version, license, authors }) {
  const offered = license?.split(/[^\w.-]+/) ?? [];
  if (offered.includes('Apache-2.0')) return readFileSync(join(root, 'LICENSE-APACHE'), 'utf8');
  if (offered.includes('MPL-2.0'))
    return readFileSync(join(root, 'server/crates/readwan-auth/LICENSE-MPL-2.0'), 'utf8');
  if (offered.includes('MIT')) {
    const terms = readFileSync(join(root, 'LICENSE-MIT'), 'utf8').split(/^Copyright.*\n/m)[1];
    return `MIT License\n\nCopyright (c) ${authors.join(', ') || `the ${name} contributors`}\n${terms}`;
  }
  if (offered.includes('BSD-3-Clause')) {
    const holder = authors.join(', ') || `the ${name} contributors`;
    return [
      'BSD 3-Clause License',
      '',
      `Copyright (c) ${holder}`,
      '',
      'Redistribution and use in source and binary forms, with or without modification, are permitted provided that the following conditions are met:',
      '',
      '1. Redistributions of source code must retain the above copyright notice, this list of conditions and the following disclaimer.',
      '2. Redistributions in binary form must reproduce the above copyright notice, this list of conditions and the following disclaimer in the documentation and/or other materials provided with the distribution.',
      '3. Neither the name of the copyright holder nor the names of its contributors may be used to endorse or promote products derived from this software without specific prior written permission.',
      '',
      'THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS "AS IS" AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT HOLDER OR CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT (INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.',
    ].join('\n');
  }
  throw Error(`${name} ${version} has no licence text, and there is none here for "${license}"`);
}

/** Every published crate the server links, with its licence texts. */
export function crates(target) {
  const args = ['metadata', '--format-version', '1', '--locked'];
  if (target) args.push('--filter-platform', target);
  const { packages, resolve: graph } = JSON.parse(
    execFileSync('cargo', args, { cwd: root, maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'inherit'] }),
  );
  const byId = new Map(packages.map((p) => [p.id, p]));
  const nodes = new Map(graph.nodes.map((node) => [node.id, node]));
  const found = new Set([packages.find((p) => p.name === 'readwan-server').id]);
  // A set visits what is added to it while it is being walked.
  for (const id of found)
    for (const { pkg, dep_kinds } of nodes.get(id).deps)
      if (dep_kinds.some(({ kind }) => kind === null)) found.add(pkg);
  return [...found]
    .map((id) => byId.get(id))
    .filter((p) => p.source)
    .map((p) => {
      const folder = dirname(p.manifest_path);
      const files = licences(folder);
      if (p.license_file && !files.includes(resolve(folder, p.license_file)))
        files.push(resolve(folder, p.license_file));
      const texts = files.map((file) => ({
        file: relative(folder, file),
        text: readFileSync(file, 'utf8').replaceAll('\r\n', '\n').trim(),
      }));
      // A notice, a bundled library's terms or a line naming two licences do not stand in for
      // the crate's own licence.
      const own = (file) =>
        file === (p.license_file ?? '') ||
        /^((licen[cs]e|copying|unlicense)[^/]*|licen[cs]es\/.+)$/i.test(file);
      if (!texts.some(({ file, text }) => own(file) && text.length > 400))
        texts.unshift({ file: 'standard text', text: standard(p).trim() });
      return {
        name: p.name,
        version: p.version,
        license: p.license ?? 'see text',
        source: p.source.startsWith('git+')
          ? p.source.slice(4).replace(/\?rev=[^#]+#/, '/tree/')
          : p.repository ?? `https://crates.io/crates/${p.name}/${p.version}`,
        texts: texts.filter(({ text }) => text),
      };
    })
    .sort((a, b) => (a.name + ' ' + a.version < b.name + ' ' + b.version ? -1 : 1));
}

/** One document. A text that many crates share is printed once and referred to by number. */
export function notices(list) {
  const numbers = new Map();
  const index = list.map(({ name, version, license, source, texts }) => {
    const refs = texts.map(({ text }) => {
      if (!numbers.has(text)) numbers.set(text, numbers.size + 1);
      return numbers.get(text);
    });
    return `${name} ${version}\n  Licence: ${license}\n  Source: ${source}\n  Texts: ${[...new Set(refs)].join(', ')}\n`;
  });
  const rule = '='.repeat(80);
  return [
    `The Readwan server contains these ${list.length} third-party Rust crates.`,
    'Each one names the licence texts that apply to it. The texts follow the list.\n',
    ...index,
    ...[...numbers].map(([text, number]) => `${rule}\nText ${number}\n${rule}\n\n${text}\n`),
  ].join('\n');
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const [, , output, target] = process.argv;
  if (!output) throw Error('Usage: rust-notices.mjs <output file> [target triple]');
  const list = crates(target);
  const text = notices(list);
  mkdirSync(dirname(resolve(output)), { recursive: true });
  writeFileSync(output, text);
  console.log(`${list.length} crates, ${text.length} bytes of notices in ${output}`);
}
