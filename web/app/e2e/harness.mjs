// What the browser suites share: the tools on this machine, a small library and a real server.
import { execFileSync, spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { once } from 'node:events';
import { delimiter, join, resolve } from 'node:path';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { unzipSync, zipSync } from 'fflate';

process.chdir(resolve(import.meta.dirname, '..'));
/** The environment decides. Otherwise look in the home folder, also when $HOME points elsewhere. */
const find = (name, ...path) =>
  process.env[name] ??
  [homedir(), userInfo().homedir].map((home) => join(home, ...path)).find((folder) => existsSync(folder));

const browsers = find('PLAYWRIGHT_BROWSERS_PATH', '.cache', 'ms-playwright');
// Without a folder here Playwright uses its own default for this system.
if (browsers) process.env.PLAYWRIGHT_BROWSERS_PATH = browsers;

const rustup = find('RUSTUP_HOME', '.rustup'),
  cargo = find('CARGO_HOME', '.cargo');
export const env = {
  ...process.env,
  ...(rustup && { RUSTUP_HOME: rustup }),
  ...(cargo && { CARGO_HOME: cargo, PATH: join(cargo, 'bin') + delimiter + process.env.PATH }),
  CARGO_BUILD_JOBS: process.env.CARGO_BUILD_JOBS ?? '4',
};
export const dist = resolve('dist'),
  // Cargo reads a relative folder from where `build` starts it.
  bin = resolve('../..', env.CARGO_TARGET_DIR || 'target', 'debug/readwan');
export function build() {
  if (process.env.READWAN_BUILT && existsSync(bin)) return;
  execFileSync('cargo', ['build', '-p', 'readwan-server'], { cwd: '../..', env, stdio: 'inherit' });
}

export const books = ['Harbour Cat', 'Moonlit Laundry', 'Low Orbit', 'Moby-Dick', 'Field Notes'];
const files = ['harbour-cat.cbz', 'moonlit-laundry.cbz', 'low-orbit.cbz', 'moby-dick.epub', 'walden.pdf'];
const folders = ['Manga', 'Webtoons', 'Comics', 'Books', 'Books'];
export const bookPath = (library, i) => join(library, folders[i], books[i] + '.' + files[i].split('.').pop());

/** Put the five samples in `library` and import them into `data`. */
export async function fill(library, data) {
  for (const [i, file] of files.entries()) {
    const target = bookPath(library, i),
      src = join(dist, 'assets/demo', file);
    mkdirSync(resolve(target, '..'), { recursive: true });
    if (i < 3) {
      const pages = {};
      for (const [key, bytes] of Object.entries(unzipSync(readFileSync(src))))
        pages[key.replace('webp', 'jpg')] = await sharp(bytes).resize(520).jpeg().toBuffer();
      writeFileSync(target, zipSync(pages, { level: 0 }));
    } else copyFileSync(src, target);
  }
  execFileSync(bin, ['import', library, '--library-dir', library, '--data-dir', data], { stdio: 'inherit' });
}

export async function serve(args, extra = {}) {
  const child = spawn(bin, ['serve', '--web-dir', dist, ...args], {
    env: { ...env, ...extra },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const line = await Promise.race([
    once(child.stdout, 'data').then(([buf]) => String(buf)),
    once(child, 'exit').then(() => {
      throw Error('Server stopped');
    }),
  ]);
  return { child, url: line.match(/http:\/\/127.0.0.1:\d+/)[0] };
}
export async function stop(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const command = execFileSync('ps', ['-o', 'pid=', '-o', 'ppid=', '-o', 'args=', '-p', String(child.pid)], {
    encoding: 'utf8',
  });
  assert(command.includes(bin));
  child.kill('SIGTERM');
  await once(child, 'exit');
}

/** The whole library has a tab of its own. This goes there from wherever the app stands. */
export async function toLibrary(p) {
  // Pressed again, the tab would draw the shelf a second time under whatever comes next.
  if (!(await p.locator('nav a[href="#library"][aria-current=page]').count()))
    await p.locator('nav').getByText('Library', { exact: true }).click();
  await p.locator('nav a[href="#library"][aria-current=page]').waitFor();
  await p.locator('.shelf').first().waitFor();
}
