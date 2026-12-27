import {
  filterSafeHistory,
  resolveTurnScope,
  type CompanionAskRequest,
  type CompanionHistoryPair,
  type SpoilerScope,
} from '../../../../packages/core/companion-contract.ts';
import type { TextSlice } from './slice.ts';
import type { CroppedImage } from './crop.ts';

/** A stretch of the book, and where it ends. */
export type Excerpt = { text: string; endFraction: number; page?: number };

export type AskInput = Pick<
  CompanionAskRequest,
  'threadId' | 'editionId' | 'editionHash' | 'format' | 'direction' | 'task' | 'question' | 'bookTitle'
> & {
  here: { fraction: number; label: string; page?: number };
  kind: CompanionAskRequest['focus']['kind'];
  selection?: TextSlice;
  image?: CroppedImage;
  earlier?: Excerpt[];
  later?: string[];
  history?: CompanionHistoryPair[];
  scope?: SpoilerScope;
};

function fraction(n: number) {
  if (!(n >= 0 && n <= 1)) throw new RangeError('Invalid reading position.');
  return n;
}

function pageNumber(n: number) {
  if (!Number.isInteger(n) || n < 1 || n > 0xffffffff) throw new RangeError('Invalid page.');
  return n;
}

export function encodeAsk(request: CompanionAskRequest): string {
  const { scope, question, history, horizonFraction, before } = request;
  if (
    resolveTurnScope(scope, question).scope !== scope ||
    (scope === 'through_here' && request.later?.length) ||
    filterSafeHistory(history, scope, horizonFraction).length !== history.length
  )
    throw new RangeError('Evidence past reading limit.');
  if (new TextEncoder().encode(before.join('\n')).length > 2048) throw new RangeError('Excerpt too long.');
  const json = JSON.stringify(request);
  if (new TextEncoder().encode(json).length > 2 * 1024 * 1024) throw new RangeError('Question too large.');
  return json;
}

/** Only send fields in the wire contract. Never serialize a locator, a complete saved turn or a crop plan. */
export function buildCompanionAskRequest(input: AskInput): CompanionAskRequest {
  const {
    threadId,
    editionId,
    editionHash,
    format,
    direction,
    task,
    question,
    bookTitle,
    kind,
    here,
    selection,
    image,
  } = input;
  if (!threadId || !editionId || !editionHash) throw new RangeError('Missing book or thread.');
  const horizonFraction = fraction(here.fraction);
  const { scope } = resolveTurnScope(input.scope ?? 'through_here', question);
  const currentPage = here.page === undefined ? undefined : pageNumber(here.page);
  const throughPage = (page: number) => pageNumber(page) <= (currentPage ?? 0);
  if (selection?.page !== undefined && !throughPage(selection.page))
    throw new RangeError('Selection past reading limit.');
  if (image && (!image.pages.length || !image.pages.every(throughPage)))
    throw new RangeError('Image past reading limit.');
  if (image && !['data:image/jpeg;base64', 'data:image/png;base64'].includes(image.dataUrl.split(',')[0]))
    throw new RangeError('Invalid picture format.');
  const earlier = input.earlier
    ?.filter(
      (e) => fraction(e.endFraction) <= horizonFraction && (e.page === undefined || throughPage(e.page)),
    )
    .map((e) => e.text);
  const history = filterSafeHistory(input.history ?? [], scope, horizonFraction).map(
    ({ question, answer, pastLimit, evidenceFraction }) => ({
      question,
      answer,
      pastLimit,
      evidenceFraction: fraction(evidenceFraction),
    }),
  );
  const request: CompanionAskRequest = {
    threadId,
    editionId,
    editionHash,
    format,
    direction,
    task,
    scope,
    horizonFraction,
    horizonLabel: here.label,
    currentPage,
    bookTitle,
    question,
    history,
    focus: { kind, text: selection?.text, imageDataUrl: image?.dataUrl },
    before: selection?.before ?? [],
    earlier,
    later: scope === 'spoilers_allowed' ? input.later : undefined,
  };
  encodeAsk(request);
  return request;
}

/** One instance per open slip. A page-link round trip keeps it, dismissal resets it. */
export function createCompanionSlip() {
  let scope: SpoilerScope = 'through_here';
  return {
    setScope(value: SpoilerScope) {
      scope = value;
    },
    ask(input: Omit<AskInput, 'scope'>) {
      const request = buildCompanionAskRequest({ ...input, scope });
      scope = request.scope;
      return request;
    },
    close() {
      scope = 'through_here';
    },
  };
}

/**
 * Cuts the text of a chapter where its pages begin, so that an answer can name the page it is about.
 * `from` and `span` are where the chapter lies in the book. Text before the first page has no number.
 */
export function pagesOf(
  text: string,
  pages: readonly { page: number; at: number }[],
  { from, span, length }: { from: number; span: number; length: number },
): Excerpt[] {
  const cuts = [0, ...pages.map(({ at }) => at), text.length];
  return cuts.slice(1).flatMap((next, i) => {
    const page = pages[i - 1]?.page;
    const end = Math.min(text.length, next);
    const words = text.slice(cuts[i], end).replace(/\s+/g, ' ').trim();
    if (!words) return [];
    const endFraction = Math.min(1, from + (span * end) / length);
    return [{ text: page ? `Page ${page}. ${words}` : words, endFraction, page }];
  });
}

/**
 * What there is room to send of a long book. Half goes to what lies next to the reader, whole. The
 * other half is spread evenly over the rest, and always has its far end: the opening or the ending.
 */
export function fitExcerpts(all: readonly Excerpt[], room: number, near: 'first' | 'last'): Excerpt[] {
  const list = near === 'last' ? [...all].reverse() : [...all];
  const size = (excerpts: Excerpt[]) => excerpts.reduce((sum, { text }) => sum + text.length, 0);
  let kept = list;
  if (size(list) > room) {
    let used = 0;
    const next = list.findIndex(({ text }) => (used += text.length) > room / 2);
    const far = list.slice(next).reverse();
    const every = Math.ceil(size(far) / (room / 2));
    kept = [...list.slice(0, next), ...far.filter((_, i) => i % every === 0).reverse()];
  }
  return near === 'last' ? kept.reverse() : kept;
}
