import { FAMILIES, SOUGHT, lookupFailed, type Family, type Work } from './catalogue.ts';

export type SearchStatus = {
  partial?: boolean;
  queriedFamilies?: Family[];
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

/** Only name formats that the server actually searched. Older servers searched all four. */
export function emptySearch(reply: SearchStatus & { works: Pick<Work, 'formatFamily'>[] }, filter: Family | '') {
  const gaps = searchNotice(reply, filter);
  if (!gaps) return { title: 'Nothing found', detail: 'Check the spelling, or try the author’s name.', retry: false };
  const asked = reply.queriedFamilies ?? (Object.keys(FAMILIES) as Family[]);
  const affected = new Set([...(reply.failedFamilies ?? []), ...(reply.partialFamilies ?? [])]);
  if (!affected.size) return { title: 'Search incomplete', detail: gaps, retry: true };
  const answered = asked.filter((family) => !affected.has(family));
  if (!filter && answered.length) {
    const names = new Intl.ListFormat('en', { type: 'disjunction' }).format(answered.map((family) => SOUGHT[family]));
    return { title: `Nothing found in ${names}.`, detail: gaps, retry: true };
  }
  return { title: lookupFailed(filter).replace(/\.$/, ''), detail: gaps, retry: true };
}
