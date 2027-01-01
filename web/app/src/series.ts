import {bare, unitName, COUNTED, type Family, type Span, type Work} from './catalogue.ts';
/** One part of a series that can be asked for. A catalogue that only counts gives no `editionId`. */
export type Unit = {
  unitKind?: Span['kind'];
  unitStart?: number;
  unitEnd?: number;
  qualityTier?: string | null;
  stageCode?: string | null;
  editionId?: string;
  span: Span;
  title?: string | null;
  releaseDate?: string | null;
  alreadyOwned: boolean;
  onTheWay: boolean;
  /** The work this part belongs to, where volumes and issues are kept as two. */
  workId?: string | null;
  /** The book on the shelf that is this part, or holds it. */
  ownedEditionId?: string | null;
  containedIn?: { label: string; editionId: string; unitKind?:Span['kind']; unitStart?:number; unitEnd?:number } | null;
  activeRequestId?: string | null;
};
/** Whether a part is here or coming, however the server says it. */
export const unitState = ({ alreadyOwned, ownedEditionId, containedIn, onTheWay, activeRequestId }: Unit) =>
  alreadyOwned || ownedEditionId || containedIn
    ? 'owned'
    : onTheWay || activeRequestId
      ? 'coming'
      : 'missing';
/** What a part is inside of, in the words used for parts everywhere else. */
export function holderName({label,unitKind,unitStart,unitEnd}: NonNullable<Unit['containedIn']>) {
  return unitKind && unitStart != null && unitEnd != null
    ? unitName({kind:unitKind,start:unitStart,end:unitEnd}) : label;
}
const KINDS = { book: 'Books', volume: 'Volumes', issue: 'Issues', chapter: 'Chapters' };
/** One choice for each way a series is cut up, the usual one first, with how many there are. */
export function unitTabs(groups: Unit[][], first?: Span['kind'] | null, counts: Work['counts'] = {}) {
  const tabs = groups.map((units) => {
    const { kind } = units[0].span;
    const count = counts[(kind + 's') as keyof typeof counts] ?? units.length;
    return { kind, units, name: `${KINDS[kind]} (${count})` };
  });
  return [...tabs.filter(({ kind }) => kind === first), ...tabs.filter(({ kind }) => kind !== first)];
}
const ORDER = ['volume', 'issue', 'chapter', 'book'];
/** Number books within a run while keeping the standalone catalogue label unchanged. */
export function seriesUnit(span: Span) {
  if (span.kind !== 'book') return unitName(span);
  return span.start === span.end ? 'Book ' + span.start : `Books ${span.start} to ${span.end}`;
}
/**
 * The parts of a series in the order they are read, each once: the shelf can add a part that the
 * catalogue lists too. A collection comes before the parts it holds. Volumes, issues and chapters
 * stay apart. A part bound in two ways is one part: the one with a title is asked for, and whichever of
 * them is here or coming says so for both.
 */
export function partsOf(units: Unit[]) {
  const found = new Map<string, Unit>();
  for (const unit of units) {
    const name = seriesUnit(unit.span);
    const prior = found.get(name);
    if (!prior) {
      found.set(name, unit);
      continue;
    }
    const [kept, other] = !prior.title && unit.title ? [unit, prior] : [prior, unit];
    found.set(name, {
      ...kept,
      alreadyOwned: kept.alreadyOwned || other.alreadyOwned,
      onTheWay: kept.onTheWay || other.onTheWay,
      ownedEditionId: kept.ownedEditionId ?? other.ownedEditionId,
      containedIn: kept.containedIn ?? other.containedIn,
      activeRequestId: kept.activeRequestId ?? other.activeRequestId,
    });
  }
  const all = [...found.values()].sort(({ span: a }, { span: b }) => a.start - b.start || b.end - a.end);
  return ORDER.map((kind) => all.filter(({ span }) => span.kind === kind)).filter((part) => part.length);
}
/** A long run is shown a stretch at a time, opening where the first missing part is. */
export function stretches(units: Unit[], size = 25, whole = 30) {
  if (units.length <= whole) return { names: [''], parts: [units], opening: 0 };
  const parts = Array.from({ length: Math.ceil(units.length / size) }, (_, i) =>
    units.slice(i * size, (i + 1) * size),
  );
  return {
    names: parts.map((part) => {
      const from = part[0].span.start,
        to = part.at(-1)!.span.end;
      return from === to ? `${from}` : `${from} to ${to}`;
    }),
    parts,
    opening: Math.max(
      0,
      parts.findIndex((part) => part.some((unit) => unitState(unit) === 'missing')),
    ),
  };
}
/** The title of one part, unless it only repeats the name of the series and the number. */
export function ownTitle({ title }: { title?: string | null }, series: string) {
  const left = bare(title ?? '')
    .replace(bare(series), '')
    .replace(/\d|\b(?:vol|volume|issue|chapter)\b/g, '');
  return left.trim() ? title! : '';
}
/** Whether what is on its way brings this part too: volumes 1 to 3 bring volume 2. */
export const brings = (span: Span, part: Span) =>
  span.kind === part.kind && span.start <= part.start && part.end <= span.end;

export type FollowPolicy = 'pilot_rolling' | 'all_released' | 'ongoing_only';
/** Each way to follow a series: its name where there is little room, and its name in a list. */
export const POLICIES: [FollowPolicy, string, string][] = [
  ['pilot_rolling', 'As you read', 'One ahead as you read'],
  ['all_released', 'All released', 'Every release'],
  ['ongoing_only', 'New only', 'New releases only'],
];
/** Nothing new comes out of a series that is complete. */
export const policiesFor = (status?: string | null, now?: FollowPolicy) =>
  POLICIES.filter(([key]) => key !== 'ongoing_only' || status !== 'completed' || now === key);
/** What following does. Someone whose requests are answered by another person asks. */
export function followWords(
  policy: FollowPolicy,
  family: Family,
  asks: boolean,
  unitKind?: Work['unitKind'],
) {
  const verb = asks ? 'Asks for' : 'Gets',
    unit = unitKind ?? COUNTED[family];
  if (policy === 'all_released') return `${verb} every ${unit} that is out.`;
  if (policy === 'ongoing_only') return `${verb} only the ${unit}s that come out from now on.`;
  return `${verb} the first ${unit}, then the next one when you are past halfway.`;
}

/** Only request individually listed parts. A collection may already cover a gap. */
export function missingSingles(track: Unit[]) {
  const held = track.filter(item => unitState(item) !== 'missing');
  return track.filter(({ span }) => span.start === span.end &&
    !held.some(item => brings(item.span, span)));
}
