export interface ArchiveEntry {
  name: string;
  size: number;
  compressedSize: number;
}

export const MAX_ENTRIES = 20_000;
export const MAX_ENTRY_BYTES = 256 * 1024 * 1024;
export const MAX_TOTAL_BYTES = 2 * 1024 * 1024 * 1024;
/** Text compresses well, so only large files with an absurd ratio are refused. */
export const MAX_RATIO = 200;
export const RATIO_CHECK_BYTES = 8 * 1024 * 1024;

/** Why this archive should not be opened, or null if it is fine. */
export function findArchiveProblem(entries: readonly ArchiveEntry[]): string | null {
  if (entries.length > MAX_ENTRIES) return 'The book has too many files';
  const names = new Set<string>();
  let total = 0;
  for (const { name, size, compressedSize } of entries) {
    if (names.has(name)) return 'The book has two files with the same name';
    names.add(name);
    if (size > MAX_ENTRY_BYTES) return 'The book has a file that is too large';
    if (size > RATIO_CHECK_BYTES && size > compressedSize * MAX_RATIO) return 'The book expands to a suspicious size';
    total += size;
  }
  return total > MAX_TOTAL_BYTES ? 'The book is too large' : null;
}
