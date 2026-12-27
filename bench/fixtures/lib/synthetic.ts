import { buildAdversarial, buildManyChapters } from './epub.ts';
import { buildManga } from './manga.ts';
import { WEBTOON_CHAPTERS, buildWebtoonChapter, webtoonGolden } from './webtoon.ts';
import { buildWestern } from './western.ts';

export interface SyntheticOutput {
  /** Fixture id to file bytes. */
  files: Map<string, Uint8Array>;
  /** File name under bench/fixtures/golden/ to its exact content. */
  goldens: Map<string, unknown>;
}

const pad = (n: number) => String(n).padStart(2, '0');
export const webtoonId = (chapter: number): string => `synthetic-webtoon-ch${pad(chapter)}`;

export function generateSynthetic(): SyntheticOutput {
  const files = new Map<string, Uint8Array>();
  const goldens = new Map<string, unknown>();
  const add = (id: string, built: { bytes: Uint8Array; golden: unknown }) => {
    files.set(id, built.bytes);
    goldens.set(`${id}.json`, built.golden);
  };
  add('synthetic-manga-200', buildManga());
  add('synthetic-western', buildWestern());
  add('synthetic-epub-120-chapters', buildManyChapters());
  add('synthetic-epub-adversarial', buildAdversarial());
  const chapters = Array.from({ length: WEBTOON_CHAPTERS }, (_, i) => buildWebtoonChapter(i + 1));
  chapters.forEach((chapter, i) => files.set(webtoonId(i + 1), chapter.bytes));
  goldens.set('synthetic-webtoon.json', webtoonGolden(chapters.map((c) => c.golden)));
  return { files, goldens };
}
