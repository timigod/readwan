import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const cargo = (...args: string[]) => spawnSync('cargo', args, { encoding: 'utf8', maxBuffer: 1 << 28 });
const skip = cargo('--version').status === 0 ? false : 'cargo is not installed';

/** What cargo itself says is linked, as "name version". */
function linked(...platform: string[]) {
  const args = ['tree', '--locked', '-p', 'readwan-server', '-e', 'normal', '--prefix', 'none', '-f', '{p}'];
  const { status, stdout, stderr } = cargo(...args, ...platform);
  assert.equal(status, 0, stderr);
  const lines = stdout.split('\n').filter((line) => line && !line.includes(' (/'));
  return new Set(lines.map((line) => line.split(' ').slice(0, 2).join(' ').replace(' v', ' ')));
}

for (const [where, platform, target] of [
  ['every platform', ['--target', 'all'], []],
  ['one platform', ['--target', 'x86_64-unknown-linux-gnu'], ['x86_64-unknown-linux-gnu']],
] as const)
  test(`every crate in the server ships with its licence text, for ${where}`, { skip }, () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'readwan-notices-'));
    try {
      const file = path.join(dir, 'doc/RUST-THIRD-PARTY-NOTICES.txt');
      const run = spawnSync(process.execPath, ['bench/rust/rust-notices.mjs', file, ...target], {
        encoding: 'utf8',
      });
      assert.equal(run.status, 0, run.stderr);
      const text = fs.readFileSync(file, 'utf8');
      const listed = new Map(
        [
          ...text.matchAll(/^(\S+ \S+)\n {2}Licence: (.+)\n {2}Source: https?:.+\n {2}Texts: ([\d, ]+)$/gm),
        ].map(([, name, , texts]) => [name!, { texts: texts!.split(', ') }] as const),
      );
      const texts = new Map(
        text
          .split(/^={80}\nText (?=\d+\n={80}\n)/m)
          .slice(1)
          .map((part) => [part.split('\n', 1)[0]!, part.slice(part.indexOf('='.repeat(80)) + 81)]),
      );
      const wanted = linked(...platform);
      assert(wanted.size > 100, `cargo listed only ${wanted.size} crates`);
      for (const name of wanted) assert(listed.has(name), `${name} is missing`);
      for (const [name, { texts: refs }] of listed)
        assert(
          refs.some((ref) => (texts.get(ref) ?? '').trim().length > 400),
          `${name} has no full licence text`,
        );
      // These publish no licence file, so they get the standard text of what they declare.
      for (const [name, words] of [
        ['webauthn-rs-core', 'Mozilla Public License Version 2.0'],
        ['web-push-native', 'Apache License'],
      ] as const) {
        const [, { texts: refs }] = [...listed].find(([crate]) => crate.startsWith(name + ' '))!;
        assert(
          refs.some((ref) => texts.get(ref)!.includes(words)),
          name,
        );
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

test('the image ships the notices for its own platform', () => {
  const dockerfile = fs.readFileSync('Dockerfile', 'utf8');
  assert.match(
    dockerfile,
    /node bench\/rust\/rust-notices\.mjs \/out\/usr\/share\/doc\/readwan\/RUST-THIRD-PARTY-NOTICES\.txt "\$\(rustc --print host-tuple\)"/,
  );
  assert.match(fs.readFileSync('.dockerignore', 'utf8'), /^!bench\/rust\/rust-notices\.mjs$/m);
});
