import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { manifestProblems } from './manifest.ts';
import type { Fixture, Manifest } from './manifest.ts';

export const FIXTURES_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const CACHE_DIR = path.join(FIXTURES_DIR, 'cache');
export const MANIFEST_PATH = path.join(FIXTURES_DIR, 'manifest.json');

export const sha256 = (bytes: Uint8Array): string => crypto.createHash('sha256').update(bytes).digest('hex');
export const readJson = <T>(file: string): T => JSON.parse(fs.readFileSync(file, 'utf8')) as T;

export function loadManifest(): Manifest {
  const manifest = readJson<Manifest>(MANIFEST_PATH);
  const problems = manifestProblems(manifest);
  if (problems.length) throw new Error(`Invalid manifest.json:\n  ${problems.join('\n  ')}`);
  return manifest;
}

/** Throws unless the bytes are exactly the pinned fixture. */
export function assertPinned(fixture: Pick<Fixture, 'id' | 'sha256'>, bytes: Uint8Array): void {
  const actual = sha256(bytes);
  if (actual !== fixture.sha256) throw new Error(`${fixture.id}: sha256 mismatch\n  pinned ${fixture.sha256}\n  actual ${actual}`);
}

/** Writes through a temporary name so an interrupted run never leaves a half-written fixture behind. */
export function writeCache(relative: string, bytes: Uint8Array): void {
  const target = path.join(CACHE_DIR, relative);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const temporary = `${target}.${process.pid}.tmp`;
  fs.writeFileSync(temporary, bytes);
  fs.renameSync(temporary, target);
}

/** The cached file when it is present and still matches its pinned digest. */
export function readCached(fixture: Fixture): Buffer | undefined {
  const file = path.join(CACHE_DIR, fixture.path);
  if (!fs.existsSync(file)) return undefined;
  const bytes = fs.readFileSync(file);
  return sha256(bytes) === fixture.sha256 ? bytes : undefined;
}
