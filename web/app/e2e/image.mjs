// Builds the web app from exactly the files the image build would see: what .dockerignore lets
// through, copied by the web stage of the Dockerfile into an empty folder.
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join, matchesGlob, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';

const root = resolve(import.meta.dirname, '../../..');
const read = (file) => readFileSync(join(root, file), 'utf8');
const rules = read('.dockerignore')
  .split('\n')
  .map((line) => line.trim())
  .filter((line) => line && !line.startsWith('#'))
  .map((line) => ({ keep: line.startsWith('!'), pattern: line.replace(/^!/, '').replace(/^\/|\/$/g, '') }));
/** The last matching rule wins, and a rule for a folder covers everything in it. */
function sent(path) {
  const parts = path.split('/'),
    folders = parts.map((_, i) => parts.slice(0, i + 1).join('/'));
  return rules.reduce(
    (kept, { keep, pattern }) => (folders.some((folder) => matchesGlob(folder, pattern)) ? keep : kept),
    true,
  );
}
const context = execFileSync('git', ['ls-files', '-co', '--exclude-standard'], {
  cwd: root,
  encoding: 'utf8',
})
  .split('\n')
  .filter((file) => file && existsSync(join(root, file)) && sent(file));
const stage = read('Dockerfile').match(/^FROM \S+ AS web$(.*?)^FROM /ms)[1];
const copies = [...stage.matchAll(/^COPY[ \t]+(?!-)(.+)$/gm)].flatMap(([, line]) => {
  const sources = line.trim().split(/\s+/);
  const destination = sources.pop();
  assert(sources.length && (sources.length === 1 || destination.endsWith('/')), line);
  return sources.map(from => [from, destination.endsWith('/') ? join(destination, from.split('/').at(-1)) : destination]);
});
for (const engine of ['reader-visual','reader-literary'])
  assert(copies.some(([from,to]) => from === 'packages/'+engine && to === from), 'Missing ' + engine);

const folder = mkdtempSync(join(tmpdir(), 'rw-image-'));
try {
  for (const [from, to] of copies) {
    const files = context.filter((file) => file === from || file.startsWith(from + '/'));
    assert(files.length, `The image build cannot see ${from}`);
    for (const file of files) {
      const target = join(folder, to + file.slice(from.length));
      mkdirSync(dirname(target), { recursive: true });
      copyFileSync(join(root, file), target);
    }
  }
  for (const args of [
    ['ci', '--prefix', 'web/app'],
    ['run', 'build', '--prefix', 'web/app'],
  ])
    execFileSync('npm', args, { cwd: folder, stdio: ['ignore', 'ignore', 'inherit'] });
  const notices = readFileSync(join(folder, 'web/app/dist/assets/THIRD-PARTY-NOTICES.txt'), 'utf8');
  for (const text of ['END OF TERMS AND CONDITIONS', 'SIL OPEN FONT LICENSE', 'Permission is hereby granted'])
    assert(notices.toLowerCase().includes(text.toLowerCase()), text);
  assert.match(read('Dockerfile'), /dist\/assets\/THIRD-PARTY-NOTICES\.txt \/usr\/share\/doc\/readwan\//);
  console.log(
    `Image PASS: npm ci and build from ${copies.length} copied paths, ${notices.length} bytes of notices`,
  );
} finally {
  rmSync(folder, { recursive: true, force: true });
}
