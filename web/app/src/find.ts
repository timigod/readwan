import { FAMILIES, type Family, type Work } from './catalogue.ts';

export type SearchStatus = {
  partial?: boolean;
  failedFamilies?: string[];
  partialFamilies?: string[];
};

/** Older servers report all interruptions in failedFamilies. The rows on
 * screen decide whether "did not answer" would contradict the results. */
export function searchNotice(
  reply: SearchStatus & { works: Pick<Work, 'formatFamily'>[] },
  filter: Family | '',
): string {
  const affected = new Set([...(reply.failedFamilies ?? []), ...(reply.partialFamilies ?? [])]);
  if (!affected.size) return reply.partial ? 'Some results could not be loaded.' : '';
  const missing: string[] = [];
  const interrupted: string[] = [];
  for (const family of Object.keys(FAMILIES) as Family[]) {
    if (!affected.has(family) || (filter && filter !== family)) continue;
    const name = FAMILIES[family].toLowerCase();
    if (reply.works.some((work) => work.formatFamily === family)) interrupted.push(name);
    else missing.push(name);
  }
  const list = new Intl.ListFormat('en');
  const sentences: string[] = [];
  if (missing.length) {
    const names = list.format(missing);
    sentences.push(names[0].toUpperCase() + names.slice(1) + ' catalogues did not answer.');
  }
  if (interrupted.length) sentences.push(`Some ${list.format(interrupted)} results could not be loaded.`);
  return sentences.join(' ');
}
