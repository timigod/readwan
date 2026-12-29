import {
  filterSafeHistory,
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
  | 'threadId'
  | 'editionId'
  | 'editionHash'
  | 'format'
  | 'direction'
  | 'task'
  | 'question'
  | 'bookTitle'
  | 'taskId'
  | 'selectionLocator'
> & {
  here: { fraction: number; label: string; page?: number; locator?: CompanionAskRequest['locator'] };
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
  const { scope, history, horizonFraction, before, after } = request;
  if (
    (scope === 'through_here' && request.later?.length) ||
    filterSafeHistory(history, scope, horizonFraction).length !== history.length
  )
    throw new RangeError('Evidence past reading limit.');
  if ([before, after].some((side) => side && new TextEncoder().encode(side.join('\n')).length > 2048))
    throw new RangeError('Excerpt too long.');
  const json = JSON.stringify(request);
  if (new TextEncoder().encode(json).length > 2 * 1024 * 1024) throw new RangeError('Question too large.');
  return json;
}

/** Only send fields in the wire contract. Do not serialize saved turns or crop plans. */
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
  const scope = input.scope ?? 'through_here';
  const currentPage = here.page === undefined ? undefined : pageNumber(here.page);
  const throughPage = (page: number) => pageNumber(page) <= (currentPage ?? 0);
  if (image && (!image.pages.length || !image.pages.every(throughPage)))
    throw new RangeError('Image past reading limit.');
  if (image && !['data:image/jpeg;base64', 'data:image/png;base64'].includes(image.dataUrl.split(',')[0]))
    throw new RangeError('Invalid picture format.');
  const earlier = input.earlier?.filter((e) => fraction(e.endFraction) <= horizonFraction).map((e) => e.text);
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
    taskId: input.taskId,
    locator: here.locator,
    selectionLocator: input.selectionLocator,
    after: selection?.after,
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
      return buildCompanionAskRequest({ ...input, scope });
    },
    close() {
      scope = 'through_here';
    },
  };
}
