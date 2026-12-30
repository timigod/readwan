import type { ReadingDirection, ReadingFormat } from './interaction-contract.ts';

export interface BakeInputFile {
  relativePath: string;
  byteLength: number;
  sha256: string;
}

export interface BakedPublicationEntry {
  slug: string;
  title: string;
  format: ReadingFormat;
  defaultDirection: ReadingDirection;
  contentHash: string;
  sourceRelativePath: string;
  manifestPath: string;
  assetPrefix: string;
  byteLength: number;
}

export interface BakedLibraryIndex {
  schemaVersion: 1;
  generatedAt: string;
  publications: BakedPublicationEntry[];
}

export interface IsolatedRendererCspOptions {
  rendererOrigin: string;
  allowInlineStyles?: boolean;
}

const EXTENSION_FORMAT_MAP: Readonly<Record<string, { format: ReadingFormat; direction: ReadingDirection }>> = {
  '.epub': { format: 'epub', direction: 'ltr' },
  '.pdf': { format: 'pdf', direction: 'ltr' },
  '.cbz': { format: 'manga', direction: 'rtl' },
  '.zip': { format: 'comic', direction: 'ltr' },
};

export function normalizeSafeRelativePath(rawPath: string): string | null {
  const replaced = rawPath.replace(/\\/g, '/').trim();
  if (replaced.startsWith('/') || replaced.includes('\0')) {
    return null;
  }
  const segments = replaced.split('/');
  const normalized: string[] = [];
  for (const seg of segments) {
    if (seg === '' || seg === '.') {
      continue;
    }
    if (seg === '..') {
      return null;
    }
    normalized.push(seg);
  }
  if (normalized.length === 0) {
    return null;
  }
  return normalized.join('/');
}

/** Inspect regular ZIP entries before treating any artwork as comic pages. */
export function isEpubContainer(filenames: string[], mimetype: string) {
  const paths = filenames.map(name => name.toLowerCase());
  return mimetype.trim() === 'application/epub+zip' ||
    (paths.includes('meta-inf/container.xml') && paths.some(path => path.endsWith('.opf')));
}

export function inferFormatFromPath(relativePath: string): { format: ReadingFormat; direction: ReadingDirection } | null {
  const safe = normalizeSafeRelativePath(relativePath);
  if (safe === null) {
    return null;
  }
  const lower = safe.toLowerCase();
  const leaf = lower.slice(lower.lastIndexOf('/') + 1);
  const dot = leaf.lastIndexOf('.');
  if (dot <= 0) {
    return null;
  }
  const ext = leaf.slice(dot);
  const base = EXTENSION_FORMAT_MAP[ext];
  if (!base) {
    return null;
  }
  if (ext === '.cbz' && /(^|\/)(webtoon|webtoons|manhwa|strip)\//i.test(lower)) {
    return { format: 'webtoon', direction: 'ltr' };
  }
  if (ext === '.cbz' && /(^|\/)(comic|comics|western|gn)\//i.test(lower)) {
    return { format: 'comic', direction: 'ltr' };
  }
  return base;
}

export function slugifyPublicationTitle(rawName: string): string {
  const cleaned = rawName
    .toLowerCase()
    .replace(/\.[a-z0-9]{1,8}$/i, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
  return cleaned.length > 0 ? cleaned.slice(0, 64) : 'untitled';
}

export function humanTitleFromPath(relativePath: string): string {
  const safe = normalizeSafeRelativePath(relativePath);
  if (safe === null) {
    return 'Untitled';
  }
  const leaf = safe.slice(safe.lastIndexOf('/') + 1);
  const withoutExt = leaf.replace(/\.[a-z0-9]{1,8}$/i, '');
  const spaced = withoutExt.replace(/[_\s-]+/g, ' ').trim();
  return spaced.length > 0 ? spaced : 'Untitled';
}

export function buildBakedLibraryIndex(
  files: ReadonlyArray<BakeInputFile>,
  generatedAt: string,
): BakedLibraryIndex {
  const entries: BakedPublicationEntry[] = [];
  const usedSlugs = new Set<string>();

  const sorted = [...files].sort((a, b) => a.relativePath.localeCompare(b.relativePath));

  for (const file of sorted) {
    const safePath = normalizeSafeRelativePath(file.relativePath);
    if (safePath === null || file.byteLength <= 0 || !/^[a-f0-9]{16,128}$/i.test(file.sha256)) {
      continue;
    }
    const inferred = inferFormatFromPath(safePath);
    if (inferred === null) {
      continue;
    }

    const shortHash = file.sha256.toLowerCase().slice(0, 12);
    const baseSlug = slugifyPublicationTitle(safePath.slice(safePath.lastIndexOf('/') + 1));
    let slug = baseSlug;
    if (usedSlugs.has(slug)) {
      slug = `${baseSlug}-${shortHash.slice(0, 6)}`;
    }
    usedSlugs.add(slug);

    entries.push({
      slug,
      title: humanTitleFromPath(safePath),
      format: inferred.format,
      defaultDirection: inferred.direction,
      contentHash: file.sha256.toLowerCase(),
      sourceRelativePath: safePath,
      manifestPath: `books/${slug}-${shortHash}/manifest.json`,
      assetPrefix: `books/${slug}-${shortHash}/assets/`,
      byteLength: file.byteLength,
    });
  }

  return {
    schemaVersion: 1,
    generatedAt,
    publications: entries,
  };
}

/**
 * Generates the strict Content-Security-Policy header for the isolated EPUB renderer origin.
 * Never permits external network fetches, untrusted scripts, forms, plugins, or top-level navigation.
 */
export function buildIsolatedEpubCsp(options: IsolatedRendererCspOptions): string {
  const origin = options.rendererOrigin.trim().replace(/\/+$/, '');
  const styleSrc = options.allowInlineStyles === false
    ? `style-src 'self' ${origin} blob:`
    : `style-src 'self' 'unsafe-inline' ${origin} blob:`;

  return [
    "default-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
    "object-src 'none'",
    "script-src 'none'",
    "connect-src 'none'",
    "media-src 'none'",
    `img-src 'self' ${origin} blob: data:`,
    `font-src 'self' ${origin} blob: data:`,
    styleSrc,
  ].join('; ');
}
