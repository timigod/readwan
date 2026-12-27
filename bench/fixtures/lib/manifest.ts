export const FORMATS = ['manga', 'webtoon', 'comic', 'epub', 'pdf'];
export const LICENSES = ['Synthetic', 'Public Domain', 'CC0-1.0', 'CC-BY-4.0', 'MIT'];
export const DIRECTIONS = ['ltr', 'rtl', 'ttb', 'vertical-rl'];
export const BUILDS = ['copy', 'cbz', 'standard-ebooks-source', 'aozora-epub'];

export interface Download {
  url: string;
  /** Digest of the downloaded bytes. Omitted only for a source archive pinned by `commit`. */
  sha256?: string;
  /** Git commit in the URL. Hosts may recompress archives, so the built fixture's digest is what is checked. */
  commit?: string;
}

export interface Fixture {
  id: string;
  title: string;
  format: string;
  license: string;
  attribution?: string;
  /** Page that states the license, and the words on it that do. Checked on every full fetch. */
  licenseEvidence?: { url: string; text: string };
  sourceUrl: string;
  /** Location under bench/fixtures/cache/. */
  path: string;
  bytes: number;
  sha256: string;
  traits: string[];
  golden: { direction: string; [expectation: string]: unknown };
  /** Per-page truth too long for the manifest, under bench/fixtures/golden/. */
  goldenFile?: string;
  build?: { kind: string; downloads: Download[] };
}

export interface Manifest {
  schemaVersion: number;
  fixtures: Fixture[];
}

const HEX64 = /^[0-9a-f]{64}$/;
const HEX40 = /^[0-9a-f]{40}$/;
const RELATIVE = /^[a-z0-9]+(?:[/.-][a-z0-9]+)*$/;

function downloadProblem(d: Download): string | undefined {
  if (!d.url.startsWith('https://')) return `download is not https: ${d.url}`;
  if (d.sha256 !== undefined) return HEX64.test(d.sha256) ? undefined : `bad download sha256: ${d.url}`;
  const commit = String(d.commit);
  if (!HEX40.test(commit) || !d.url.includes(commit)) return `download is not pinned: ${d.url}`;
  return undefined;
}

function realProblems(f: Fixture): (string | undefined)[] {
  return [
    f.sourceUrl.startsWith('https://') ? undefined : 'sourceUrl is not https',
    f.licenseEvidence?.url.startsWith('https://') && f.licenseEvidence.text ? undefined : 'missing licenseEvidence',
    f.license !== 'CC-BY-4.0' || f.attribution ? undefined : 'CC-BY needs attribution',
    f.build && BUILDS.includes(f.build.kind) ? undefined : 'unknown build kind',
    f.build?.downloads.length ? undefined : 'no downloads',
    ...(f.build?.downloads ?? []).map(downloadProblem),
  ];
}

/** Every rule a registry entry must satisfy before a benchmark may use it. Empty means valid. */
export function manifestProblems(manifest: Manifest): string[] {
  const problems: string[] = manifest.schemaVersion === 1 ? [] : ['unsupported schemaVersion'];
  const ids = new Set<string>();
  const paths = new Set<string>();
  for (const f of manifest.fixtures) {
    const synthetic = f.sourceUrl === 'synthetic';
    const found = [
      RELATIVE.test(f.id) ? undefined : 'bad id',
      ids.has(f.id) ? 'duplicate id' : undefined,
      RELATIVE.test(f.path) ? undefined : 'path must be plain and relative',
      paths.has(f.path) ? 'duplicate path' : undefined,
      FORMATS.includes(f.format) ? undefined : 'unknown format',
      LICENSES.includes(f.license) ? undefined : 'license is not on the open list',
      synthetic === (f.license === 'Synthetic') ? undefined : 'Synthetic license and source must go together',
      HEX64.test(f.sha256) ? undefined : 'bad sha256',
      f.bytes > 0 ? undefined : 'bad byte count',
      f.traits.length > 0 ? undefined : 'no traits',
      DIRECTIONS.includes(f.golden.direction) ? undefined : 'golden.direction missing',
      ...(synthetic ? [] : realProblems(f)),
    ];
    for (const problem of found) if (problem !== undefined) problems.push(`${f.id}: ${problem}`);
    ids.add(f.id);
    paths.add(f.path);
  }
  return problems;
}
