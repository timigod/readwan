import { FAMILIES, SOUGHT, SOURCES, bare, creditsOf, lookupFailed, rankedWorks, type Family, type Source, type Work } from './catalogue.ts';

export type SearchStatus = {
  partial?: boolean;
  queriedFamilies?: Family[];
  failedFamilies?: string[];
  partialFamilies?: string[];
};

export type SearchReply = SearchStatus & { works: Work[]; providers?: Source[] };

const affected = (status: SearchStatus) => [...(status.failedFamilies ?? []), ...(status.partialFamilies ?? [])];

/** Bind legacy page credits to their own records before another format replaces the page. */
export function mergeResults(reply: SearchReply, previous?: SearchReply, only?: Family): SearchReply {
  const keep = only && previous;
  const retained = keep ? keep.works.filter((work) => work.formatFamily !== only) : [];
  const incoming = reply.works.map((work) => {
    if (work.sources?.length) return work;
    const source = reply.providers?.find((item) =>
      item.provider ? item.provider === work.provider : item.name === SOURCES[work.provider] ||
        (!!work.attributionUrl && item.url === work.attributionUrl),
    );
    return source ? { ...work, sources: [source] } : work;
  });
  const gaps = affected(reply);
  if (only && reply.partial && !gaps.length) gaps.push(only);
  if (keep) gaps.push(...affected(keep).filter((family) => family !== only));
  const unnamed = keep && keep.partial && !affected(keep).length;
  return {
    works: rankedWorks([...retained, ...incoming]),
    queriedFamilies: keep ? keep.queriedFamilies : reply.queriedFamilies,
    failedFamilies: [...new Set(gaps)],
    partial: !!(gaps.length || reply.partial || unnamed),
  };
}

/** Only cards currently drawn contribute to the footer and title collisions. */
export function visibleCards(works: Work[]) {
  const counts = new Map<string, number>();
  for (const { title } of works) {
    const key = bare(title);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const sources = works.flatMap<Source>((work) => work.sources?.length ? work.sources : creditsOf(work));
  const cards = works.map((work) => {
    const { title, firstYear } = work;
    const subtitle = work.subtitle?.trim();
    const repeated = counts.get(bare(title))! > 1;
    if (repeated && subtitle && bare(subtitle) !== bare(title)) return { work, title: `${title}: ${subtitle}` };
    if (repeated && firstYear) return { work, title: `${title} (${firstYear})`, yearInTitle: true };
    return { work, title };
  });
  return { cards, sources };
}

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

const day = new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium', timeZone: 'UTC' });
/** Keep the catalogue's calendar day even when it also gives a time and offset. */
export function released(value: string) {
  const date = /^(\d{4}-\d{2}-\d{2})(?:T|$)/.exec(value)?.[1];
  if (!date) return value;
  const parsed = new Date(date);
  return Number.isFinite(parsed.getTime()) && parsed.toISOString().startsWith(date)
    ? day.format(parsed) : date.slice(0, 4);
}
