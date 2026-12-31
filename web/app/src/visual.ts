import { imageSize } from 'image-size';
import type { VisualPage } from '../../../packages/reader-visual/manifest.ts';
import { WHOLE_PAGE } from '../../../packages/reader-visual/rules/views.ts';
import type { Book } from './storage';
import { visualPage } from './rules';
import { pageFiles, readPage } from './archive';

// The unqualified URL is always the original, including for crops and zoom.
export function displayPage(page: VisualPage, width?: number) {
  return width && width < page.w && page.file.startsWith(location.origin + '/api/editions/')
    ? page.file + '?w=' + width
    : page.file;
}

const archives = new Map<string, Blob>();
export const archiveFor = (url: string) => archives.get(url.split('#')[0]);
export const releaseArchive = (url: string) => archives.delete(url);

export async function geometry(blob: Blob) {
  const out = [];
  for (const entry of await pageFiles(blob)) {
    const { width, height } = imageSize(await readPage(entry, 256 * 1024));
    if (!width || !height || width * height > 100_000_000) throw Error();
    out.push({ width, height });
  }
  return out;
}

export async function source(b: Book, blob: Blob | undefined, urls: string[]): Promise<VisualPage[]> {
  const pages = b.manifest?.chapters.flatMap((c) => c.pages);
  if (!blob && pages?.length)
    return pages.map((p, i) =>
      visualPage(
        p,
        location.origin + '/api/editions/' + b.editionId + '/pages/' + p.index,
        pages[i - 1]?.pairedWithNext,
      ),
    );
  if (!blob) throw Error();
  const url = URL.createObjectURL(blob);
  archives.set(url, blob);
  urls.push(url);
  if (pages?.length) return pages.map((p, i) => visualPage(p, url + '#' + i, pages[i - 1]?.pairedWithNext));
  const sizes: NonNullable<Book['geometry']> = b.geometry ?? (await geometry(blob));
  return sizes.map(({ width, height, boxes }, i) => ({
    file: url + '#' + i,
    w: width,
    h: height,
    crop: WHOLE_PAGE,
    split: null,
    chapter: 0,
    chapterTop: 0,
    isGreyscale: !!b.file && b.format === 'manga',
    wide: width > height,
    panels: boxes
      ? { orderConfidence: 1, confidence: 1, boxes: boxes.map(([x, y, w, h]) => ({ x, y, w, h })) }
      : null,
  }));
}
