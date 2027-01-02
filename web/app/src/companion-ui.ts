// The margin of a book: the slip of paper a conversation is written on, and the list of all of them.
import {
  type CompanionAnchor,
  type BookLocator,
  type TaskId,
  type CompanionAskEvent,
  type CompanionThreadRecord as Thread,
  type CompanionTurnRecord as Turn,
  type SpoilerScope,
} from '../../../packages/core/companion-contract.ts';
import type { ReadingDirection } from '../../../packages/core/interaction-contract.ts';
import { askProse } from './ask-prose';
import { streamCompanionAsk } from './companion/api.ts';
import { createCompanionSlip } from './companion/request.ts';
import { newId } from './companion/sync-client.ts';
import type { Evidence } from './evidence';
import {
  asks,
  canAsk as answers,
  connected,
  known,
  notesIn,
  offered,
  refreshAsking,
  writeNote,
} from './asking';
import { SAMPLE, sampleAnswer, sampled } from './sample';
import { store, type Book } from './storage';
import { check, locked, send } from './network';
import { inkButtons } from './popover';
import {
  comparePlaces,
  givesAway,
  isNote,
  HAPPENS,
  SAYS,
  MEANT,
  openers,
  SO_FAR,
  subjectOf,
  writingLine,
} from './rules';
import { $, busy, edge, esc, icon, notice } from './ui';

type Highlight = Awaited<ReturnType<typeof store.listHighlights>>[number];
export type Reading = {
  currentPage?: number;
  page?: number;
  /** The pages in view there, counted from nought. */
  near: number[];
  fraction: number;
  /** How much of the book has been on the screen, to the end of that page. */
  seen: number;
  label: string;
};
/** The book the slip lies in. */
export interface Pages {
  /** Where reading is, which is where an answer stops. */
  reading(): Reading;
  direction(): ReadingDirection;
  evidence(about: {
    anchor: CompanionAnchor;
    question: string;
    scope: SpoilerScope;
    citation?: BookLocator;
  }): Promise<Evidence>;
  /** Where something is on the screen, if it is there. */
  where(anchor: CompanionAnchor): DOMRect | undefined;
  /** Brings it there, and says when it has. */
  go(anchor: CompanionAnchor): Promise<void>;
  /** Follows a link to a page. The way back reopens the slip. */
  cite(page: number): void;
  /** What a panel or a page looks like. */
  picture(anchor: CompanionAnchor): Promise<string>;
  inverted(anchor: CompanionAnchor): boolean;
  /** Which panel of its page it is, in the order they are read. */
  panelOf(anchor: CompanionAnchor): number | undefined;
  /** Highlights the words for good, and names the highlight. */
  mark(anchor: CompanionAnchor, color: string): Promise<string | undefined>;
  draw(anchor: CompanionAnchor, id: string, color: string): void;
  erase(id: string): void;
  /** Frames the panel it is about, or nothing. */
  frame(anchor?: CompanionAnchor): void;
  /** What a highlight was made with. */
  anchorOf(highlight: Highlight): CompanionAnchor;
  edit(highlight: Highlight): void;
  /** Something about the slip changed: whether it is open, or what is written in the book. */
  changed(): void;
  connect(): Promise<void>;
}
type Offer = { label: string; taskId: TaskId; who?: boolean };
function starters(anchor: CompanionAnchor, pictures: boolean): Offer[] {
  const subject = subjectOf(anchor);
  const ids: TaskId[] =
    subject === 'book'
      ? ['story_so_far', 'ask']
      : pictures
        ? ['read_text', 'explain_panel']
        : subject === 'word'
          ? ['define_here']
          : subject === 'page'
            ? ['explain_panel']
            : ['ask', 'ask'];
  return openers(subject, pictures).map((label, i) => ({
    label,
    taskId: ids[i],
    who: subject === 'book' && i === 1,
  }));
}
// The reader toolbar still supplies a label. Typed questions never go through this adapter.
const toolbar = new Map<string, TaskId>([
  [MEANT, 'define_here'],
  [HAPPENS, 'explain_panel'],
  [SAYS, 'read_text'],
]);
type Live = { taskId: TaskId; question: string; text: string; stop: AbortController; again: boolean };
type Open = {
  thread: Thread;
  /** Whether it is kept already, or is only here until the slip is closed. */
  kept: boolean;
  highlight?: Highlight;
  live?: Live;
  failed?: { taskId: TaskId; question: string; allow: boolean; words: string };
  offers: Offer[];
  /** The answer that the book so far does not settle. */
  unsettled?: string;
};

export const BRACE =
  'M7.500 .5C3.500 .5 4.500 6 4.500 11S4.500 19 .8 20C4.500 21 4.500 24 4.500 29S3.500 39.500 7.500 39.500';
export const brace = (look = '') =>
  `<svg class="brace ${look}" viewBox="0 0 8 40" preserveAspectRatio="none" aria-hidden="true"><path d="${BRACE}"/></svg>`;
/** What is kept free at the edge of the screen, and between the slip and what it is about. */
const EDGE = 24,
  BESIDE = 18;
export function markdown(text: string) {
  const emphasis = (text: string) =>
    esc(text).replace(/`([^`]+)`|\*\*([^*]+)\*\*|\*([^*]+)\*/g, (_, code, bold, italic) =>
      code ? `<code>${code}</code>` : bold ? `<strong>${bold}</strong>` : `<em>${italic}</em>`,
    );
  // A search reference can have a long URL. Show its actual host, never a supplied label.
  const inline = (line: string) => {
    let html = '';
    let start = 0;
    for (const match of line.matchAll(/\(\[[^\]]+\]\((https:\/\/[^\s)]+)\)\)/g)) {
      let url: URL;
      try {
        url = new URL(match[1]);
      } catch {
        continue;
      }
      if (url.username || url.password) continue;
      html += emphasis(line.slice(start, match.index));
      html += `<a class="cite" href="${esc(url.href)}" target="_blank" rel="noopener noreferrer">${esc(url.host)}</a>`;
      start = match.index + match[0].length;
    }
    return html + emphasis(line.slice(start));
  };
  const blocks: string[] = [];
  let list = false;
  for (const raw of askProse(text).split('\n')) {
    const line = raw.trim();
    const item = /^[-*]\s+(.+)$/.exec(line);
    if (!!item !== list) blocks.push(item ? '<ul>' : '</ul>');
    list = !!item;
    const heading = /^(#{1,4})(?:[ \t]+(.*)|$)/.exec(line);
    if (heading) {
      const level = heading[1].length;
      const title = (heading[2] ?? '').replace(/(?:^|[ \t]+)#+$/, '');
      blocks.push(`<h${level}>${inline(title)}</h${level}>`);
    } else if (item) blocks.push(`<li>${inline(item[1])}</li>`);
    else if (line.startsWith('>')) blocks.push(`<blockquote>${inline(line.slice(1).trim())}</blockquote>`);
    else if (line) blocks.push(`<p>${inline(line)}</p>`);
  }
  if (list) blocks.push('</ul>');
  return blocks.join('');
}
const plain = ({ normRect, quote, locator, pageIndex }: CompanionAnchor) =>
  JSON.stringify([normRect, quote, locator, pageIndex]);

export async function margin(book: Book, host: HTMLElement, pages: Pages, signal: AbortSignal) {
  const slip = document.createElement('section');
  slip.className = 'sheet slip';
  slip.role = 'dialog';
  slip.tabIndex = -1;
  slip.hidden = true;
  slip.innerHTML = `<header></header><div class="talk"></div><form class="write"><div class="over"></div><textarea rows="1"></textarea><div class="send" hidden><button type="button" class="button line small" data-do="jot">Note</button><button class="button small">Ask</button></div></form>`;
  document.body.append(slip);
  const head = $('header', slip),
    talk = $('.talk', slip),
    over = $('.over', slip),
    line = $<HTMLTextAreaElement>('textarea', slip),
    sending = $('.send', slip);
  const pictures = !['epub', 'pdf'].includes(book.format);
  const limits = createCompanionSlip();
  let threads: Thread[] = [],
    highlights: Highlight[] = [];
  let now: Open | undefined;
  let allowed = false;
  /** Put aside while a link to a page is followed. */
  let aside: { open: Open; allowed: boolean } | undefined;
  let lift = 0;
  let placedHeight = 0;
  const drafts = new Map<string, string>();
  /** Answers that go further than the page, and were asked for or opened since this book was. */
  const revealed = new Set<string>();

  const highlightOf = (id: string) => highlights.find((one) => one.id === id);
  const written = ({ thread, highlight }: Open) => thread.turns.length > 0 || !!highlight?.body;
  const sample = sampled(book);
  const canAsk = () => answers(book);
  const scope = (): SpoilerScope => (allowed ? 'spoilers_allowed' : 'through_here');
  async function read() {
    [threads, highlights] = await Promise.all([notesIn(book), store.listHighlights(book.editionId)]);
  }

  /* ---------- drawing ---------- */

  const night = (anchor: CompanionAnchor) => (pages.inverted(anchor) ? 'night-ink' : '');
  const thumb = (anchor: CompanionAnchor) =>
    `<span class="crop ${night(anchor)}" role="img" aria-label="${anchor.normRect ? 'The part you chose' : 'The page'}"></span>`;
  /** A picture that cannot be shown leaves no hole. */
  async function fill(box: HTMLElement | null, anchor: CompanionAnchor) {
    if (!box) return;
    const image = new Image();
    try {
      image.src = await pages.picture(anchor);
      await image.decode();
    } catch {
      if (box.parentElement === head) head.className = 'about-page';
      return box.remove();
    }
    box.style.setProperty('--ar', String(image.naturalWidth / image.naturalHeight));
    box.style.backgroundImage = `url(${image.src})`;
  }
  const pageName = ({ pageIndex, placeLabel }: CompanionAnchor) =>
    book.format === 'webtoon' ? `Part ${pageIndex! + 1}` : (placeLabel?.replace(/^p\. /, 'Page ') ?? '');
  /** The line that states the limit has the way past it beside it, for this slip and only until it is closed. */
  function cue() {
    const { anchor } = now!.thread;
    const { page, label } = pages.reading();
    const place = anchor.quote ? pageName(anchor) : '';
    if (!asks(book)) return esc(place);
    const limit = 'No spoilers past ' + (page === undefined ? esc(label) : 'page ' + page);
    // A sample never gives anything away, so there is nothing to allow.
    if (sample || !canAsk()) return limit;
    const change = (words: string) => `<button type="button" class="limit" data-do="limit">${words}</button>`;
    return allowed ? `<span>Spoilers allowed</span>${change('Hide spoilers')}` : `<span>${limit}</span>${change('Allow spoilers')}`;
  }
  // Keep the stored locator intact. Reflow changes the displayed page, and
  // the furthest page read can be ahead of the one currently in view.
  let shownCue = '', shownPage: number | undefined;
  function drawHead() {
    const { thread, highlight } = now!;
    const { anchor } = thread,
      subject = subjectOf(anchor);
    const shut = `<button type="button" class="icon-button" data-do="close" aria-label="Close">${icon('close')}</button>`;
    shownCue = cue();
    shownPage = pages.reading().currentPage;
    const heading = book.format === 'epub' && subject === 'page' && shownPage
      ? 'Page ' + shownPage : pageName(anchor);
    const under = `<p class="quiet num">${shownCue}</p>`;
    slip.ariaLabel = anchor.quote ?? (subject === 'book' ? book.title : heading);
    if (subject === 'book') {
      head.className = 'about-book';
      const { fraction, label } = pages.reading();
      head.innerHTML = `<div><h2 class="heading">${esc(book.title)}</h2></div>${shut}${under}${edge(fraction, pages.direction() === 'rtl').replace('<span', `<span role="img" aria-label="${esc(label)}"`)}`;
    } else if (anchor.quote) {
      head.className = '';
      const color = highlight?.color ?? thread.color ?? 'straw';
      head.innerHTML = `${brace()}<div><h2 class="quote ${subject}"><mark data-hl="${esc(color)}">${esc(anchor.quote)}</mark></h2></div>${shut}${under}`;
    } else {
      const shown = pictures || anchor.normRect;
      head.className = shown ? 'about-panel' : 'about-page';
      head.innerHTML = `${shown ? thumb(anchor) : ''}<div><h2 class="heading num">${esc(heading)}</h2></div>${shut}${under}`;
      if (shown) void fill(head.querySelector('.crop'), anchor);
    }
  }
  const answer = ({
    answer,
    pastLimit,
    limitLabel,
    citedPages,
    citations,
    partial,
    finishReason,
    turnId,
  }: Turn) => {
    const refs: BookLocator[] = citations ?? citedPages.map((page) => ({ pageIndex: page - 1 }));
    const links = refs
      .map((loc, i) =>
        'pageIndex' in loc
          ? `<button type="button" class="cite" data-cite="${esc(String(loc.pageIndex + 1))}">p. ${esc(String(loc.pageIndex + 1))}</button>`
          : `<button type="button" class="cite" data-ref="${esc(turnId)}" data-index="${i}" disabled>Section ${esc(String(loc.sectionIndex + 1))}</button>`,
      )
      .join(' ');
    const interrupted = partial
      ? `<p class="past action-row">${finishReason === 'cancelled' ? 'Stopped' : 'Cut short'} <button type="button" class="text-button" data-retry="${esc(turnId)}">Try again</button></p>`
      : '';
    return `<div class="a">${pastLimit && limitLabel ? `<p class="past num">Spoilers past ${esc(limitLabel)}</p>` : ''}${markdown(answer)}${links && `<div class="sources">${links}</div>`}${interrupted}${sample ? `<p class="past sampled">${SAMPLE}</p>` : ''}</div>`;
  };
  function drawTalk(scroll = false) {
    const open = now!;
    const { thread, highlight, live, failed } = open;
    const { turns } = thread;
    const { seen } = pages.reading();
    const own = highlight?.body
      ? `<article class="turn own">${icon('note')}<p>${esc(highlight.body)}</p><button type="button" class="text-button" data-do="edit">${highlight.conflictBodies.length ? 'Review' : 'Edit'}</button></article>`
      : '';
    const said = turns.map((turn, i) => {
      if (isNote(turn))
        return `<article class="turn own">${icon('note')}<p>${esc(turn.question)}</p></article>`;
      const more =
        turn.pastLimit && i > 0 && !isNote(turns[i - 1]) && turns[i - 1].question === turn.question;
      const offer = turn.turnId === open.unsettled && !live && !failed && canAsk();
      if (givesAway(turn.evidenceFraction, seen) && !revealed.has(turn.turnId))
        return `<article class="turn"><p class="q">${esc(turn.question)}</p><button type="button" class="text-button hidden-reply" data-reveal="${esc(turn.turnId)}">Spoiler reply · Reveal</button></article>`;
      return `<article class="turn ${more ? 'more' : ''}">${more ? '' : `<p class="q">${esc(turn.question)}</p>`}${answer(turn)}${offer ? `<div class="action-row"><button type="button" class="text-button num" data-do="past">Allow spoilers</button></div>` : ''}</article>`;
    });
    const question = (words: string, again: boolean) => (again ? '' : `<p class="q">${esc(words)}</p>`);
    const doing = live
      ? `<article class="turn ${live.again ? 'more' : ''}">${question(live.question, live.again)}<div class="live"><div class="a" hidden></div><div class="action-row"><span class="looking" role="status">Thinking…</span><button type="button" class="text-button" data-do="stop">Stop</button></div></div></article>`
      : failed
        ? `<article class="turn"><p class="q">${esc(failed.question)}</p><div class="action-row"><p role="alert">${esc(failed.words)}</p><button type="button" class="text-button" data-do="again">Try again</button></div></article>`
        : '';
    const asked = new Set(turns.filter((t) => !t.partial).map((turn) => turn.question));
    const offers =
      live || failed || !canAsk() ? [] : open.offers.filter(({ label }) => !asked.has(label)).slice(0, 3);
    const top = talk.scrollTop;
    talk.ariaBusy = String(!!live);
    talk.innerHTML =
      own +
      said.join('') +
      doing +
      (offers.length
        ? `<div class="suggests">${offers.map((offer) => `<button type="button" class="suggest" data-ask="${open.offers.indexOf(offer)}">${esc(offer.label)}${icon('forward')}</button>`).join('')}</div>`
        : '');
    // Two different offsets can resolve to the same displayed page. Keep the
    // original reference indices and the first working link for each label.
    const uniqueLabels = (answer: Element) => {
      const seen = new Set<string>();
      for (const link of answer.querySelectorAll<HTMLElement>('.cite')) {
        const key = link.getAttribute('href') ?? link.textContent;
        link.hidden = seen.has(key);
        seen.add(key);
      }
    };
    talk.querySelectorAll('.a').forEach(uniqueLabels);
    for (const button of talk.querySelectorAll<HTMLButtonElement>('[data-ref]')) {
      const citation = turns.find((t) => t.turnId === button.dataset.ref)?.citations?.[
        Number(button.dataset.index)
      ];
      if (!citation || book.format !== 'epub') continue;
      void pages
        .evidence({ anchor: thread.anchor, scope: scope(), question: '', citation })
        .then(({ reference }) => {
          if (!reference || !button.isConnected) return;
          if (reference.page) button.textContent = 'p. ' + reference.page;
          button.dataset.cfi = reference.cfi;
          button.disabled = false;
          uniqueLabels(button.closest('.a')!);
        })
        .catch(() => {});
    }
    if (live) drawLive();
    const last = [...talk.querySelectorAll<HTMLElement>('.turn')].at(-1);
    talk.scrollTop = scroll && last ? last.offsetTop - talk.offsetTop - 8 : top;
  }
  function drawLive() {
    const box = talk.querySelector('.live'),
      live = now?.live;
    if (!box || !live) return;
    const prose = $('.a', box);
    prose.hidden = !live.text;
    prose.innerHTML = markdown(live.text);
    $('.looking', box).hidden = !!live.text;
  }
  function drawForm() {
    const { thread, highlight, live } = now!;
    const able = canAsk() && !sample;
    const inks = thread.anchor.quote ? inkButtons(highlight?.color ?? thread.color) : '';
    const keep =
      written(now!) && !live
        ? `<div class="keep">${inks}<button type="button" class="text-button" data-do="remove">Remove</button></div>`
        : '';
    const away =
      offered(book) && known.status
        ? !connected()
          ? `<p class="away-line">${icon('offline')}You can ask again when you are back online.</p>`
          : known.status.canAsk
            ? ''
            : '<p class="away-line">Asking needs a connection. <button type="button" class="text-button" data-do="connect">Connect</button></p>'
        : '';
    over.innerHTML =
      keep + (sample ? '<p class="away-line">Choose a sample question or write a note.</p>' : away);
    const subject = subjectOf(thread.anchor);
    line.placeholder = writingLine(subject === 'panel' && book.format === 'pdf' ? 'part' : subject, able);
    line.ariaLabel = line.placeholder;
    line.enterKeyHint = able ? 'send' : 'done';
    const [note, ask] = sending.querySelectorAll('button');
    note.disabled = !!live;
    ask.disabled = !!live;
    ask.hidden = !able;
    grow();
  }
  function grow() {
    line.style.height = 'auto';
    line.style.height = Math.min(132, line.scrollHeight + 2) + 'px';
    sending.hidden = !line.value.trim();
  }
  function draw(scroll = false) {
    if (!now) return;
    drawHead();
    drawTalk(scroll);
    drawForm();
    layout();
  }
  /**
   * Over the facing page when there is one, or in the room beside what was chosen. Otherwise along
   * the bottom, or under it, and then the page moves up so that what was chosen stays in sight.
   */
  function layout() {
    slip.style.cssText = '';
    // The reader is fixed to the layout viewport. Safari can pan the visible part
    // as well as shrink it, including while the keyboard stays up across rotation.
    const view = window.visualViewport;
    const seen = view?.height ?? innerHeight;
    const reader = document.body.getBoundingClientRect();
    const keys = Math.max(0, reader.bottom - (view?.offsetTop ?? 0) - seen);
    slip.style.setProperty('--keys', keys + 'px');
    slip.style.setProperty('--seen', seen + 'px');
    slip.classList.toggle('compact', seen < 460);
    slip.classList.toggle('typing', seen < 210 && seen < reader.height);
    const beside = innerWidth >= 1000 && seen >= 460 && seen >= reader.height - 1;
    slip.classList.toggle('beside', beside);
    const found = now && pages.where(now.thread.anchor);
    const rect = found && found.right > 0 && found.left < innerWidth ? found : undefined;
    // The page may still be on its way up.
    const lifted = new DOMMatrix(getComputedStyle(host).transform).m42;
    const top = rect && rect.top - lifted,
      bottom = rect && rect.bottom - lifted;
    let next = 0,
      over = !!rect && !beside;
    if (now && beside) {
      const at = Math.max(56, Math.min((top ?? 84) - 20, innerHeight * 0.24));
      slip.classList.toggle('on-left', !!rect && (rect.left + rect.right) / 2 > innerWidth / 2);
      Object.assign(slip.style, { top: at + 'px', maxHeight: innerHeight - at - 40 + 'px' });
      if (rect && rect.left < slip.offsetLeft + slip.offsetWidth && rect.right > slip.offsetLeft) {
        const before = rect.left - EDGE - BESIDE,
          after = innerWidth - rect.right - EDGE - BESIDE,
          room = Math.max(before, after);
        if (room >= 300)
          Object.assign(slip.style, {
            width: Math.min(440, room) + 'px',
            left: before > after ? EDGE + 'px' : 'auto',
            right: before > after ? 'auto' : EDGE + 'px',
          });
        else if (rect.height < innerHeight / 2) {
          over = true;
          slip.style.maxHeight = innerHeight * 0.6 + 'px';
          slip.style.top = Math.min(bottom! + BESIDE, innerHeight - EDGE - slip.offsetHeight) + 'px';
        } else {
          // It fills the screen, and what is said in it is mostly at the top.
          slip.classList.remove('on-left');
          Object.assign(slip.style, { top: 'auto', bottom: EDGE + 'px', maxHeight: '60%' });
        }
      }
    }
    if (over) next = Math.max(0, Math.min(bottom! + BESIDE - slip.offsetTop, top! - EDGE));
    placedHeight = slip.offsetHeight;
    if (next === lift) return;
    lift = next;
    host.style.transform = lift ? `translateY(${-lift}px)` : '';
  }

  /* ---------- opening and closing ---------- */

  function fresh(anchor: CompanionAnchor): Thread {
    const { editionId } = book;
    const color = anchor.quote ? 'straw' : null;
    return {
      id: newId(),
      editionId,
      color,
      anchor,
      generation: 0,
      head: 0,
      deleted: false,
      updatedAt: Date.now(),
      turns: [],
    };
  }
  function show(open: Open, spoilers = false) {
    close();
    aside = undefined;
    now = open;
    allowed = spoilers;
    if (spoilers) limits.setScope('spoilers_allowed');
    const { thread } = open;
    line.value = drafts.get(plain(thread.anchor)) ?? '';
    if (thread.anchor.quote && !open.kept && !open.highlight)
      pages.draw(thread.anchor, thread.id, thread.color ?? 'straw');
    pages.frame(thread.anchor);
    slip.hidden = false;
    document.body.classList.add('has-slip');
    document.body.classList.remove('controls');
    talk.scrollTop = 0;
    draw();
    // Out of the page, so its keys no longer turn it.
    slip.focus({ preventScroll: true });
    pages.changed();
  }
  /** Opens what is kept about something, or an empty slip. */
  function about(anchor: CompanionAnchor, id?: string) {
    const highlight = id ? highlightOf(id) : undefined;
    const kept = threads.find((thread) => (id ? thread.id === id : plain(thread.anchor) === plain(anchor)));
    const thread = kept ?? fresh(anchor);
    if (!kept && highlight) Object.assign(thread, { id: highlight.id, color: highlight.color });
    const offers = starters(thread.anchor, pictures);
    const page = pages.reading().currentPage;
    if ((book.seriesOrdinal ?? 0) >= 2 && (!book.unitKind || book.unitKind === 'volume') &&
        page && page <= 5 && !anchor.quote)
      offers.unshift({ label: 'Recap earlier volumes', taskId: 'story_so_far' });
    show({ thread, kept: !!kept, highlight, offers });
  }
  function close() {
    const open = now;
    if (!open) return false;
    const { thread, live } = open;
    line.blur();
    const words = line.value.trim();
    if (words && written(open)) drafts.set(plain(thread.anchor), line.value);
    else drafts.delete(plain(thread.anchor));
    live?.stop.abort();
    now = undefined;
    allowed = false;
    limits.close();
    slip.hidden = true;
    document.body.classList.remove('has-slip');
    restoreReader();
    if (live?.text) void finish(open, live).catch(() => notice());
    else if (!open.kept && !open.highlight) pages.erase(thread.id);
    pages.frame();
    layout();
    pages.changed();
    return true;
  }

  /* ---------- writing ---------- */

  async function keep(open: Open, turn: Omit<Turn, 'turnId' | 'seq' | 'createdAt'>) {
    const { thread } = open;
    if (thread.anchor.quote && !open.kept && !open.highlight) {
      const id = await pages.mark(thread.anchor, thread.color ?? 'straw');
      if (!id) throw Error();
      pages.erase(thread.id);
      thread.id = id;
    }
    const seq = (thread.turns.at(-1)?.seq ?? -1) + 1;
    const added: Turn = { ...turn, turnId: newId(), seq, createdAt: Date.now() };
    revealed.add(added.turnId);
    open.thread = { ...thread, turns: [...thread.turns, added] };
    threads = await writeNote(
      book,
      open.kept
        ? { kind: 'append', threadId: thread.id, turn: added }
        : { kind: 'upsert', thread: open.thread },
    );
    open.kept = true;
    highlights = await store.listHighlights(book.editionId);
    open.highlight = highlightOf(thread.id);
    pages.changed();
    return added;
  }
  const note = { answer: '', pastLimit: false, citedPages: [] };
  async function jot() {
    const words = line.value.trim();
    if (!words || !now || now.live) return;
    const open = now;
    await keep(open, { ...note, question: words, evidenceFraction: pages.reading().fraction });
    line.value = '';
    if (now === open) draw(true);
  }
  type Limits = { pastLimit: boolean; limitLabel?: string; evidenceFraction: number };
  const limitOf = new WeakMap<Live, Limits>();
  /** Keeps an answer, or as much of one as came. */
  const finish = (open: Open, live: Live, event?: Extract<CompanionAskEvent, { type: 'complete' }>) =>
    keep(open, {
      question: live.question,
      taskId: live.taskId,
      answer: askProse(event?.answer ?? live.text),
      citedPages: event?.citedPages ?? [],
      citations: event?.citations,
      partial: event?.partial ?? !event,
      finishReason: event?.finishReason ?? (event ? 'completed' : 'cancelled'),
      ...limitOf.get(live)!,
    });

  async function ask(
    question: string,
    {
      again = false,
      allow = false,
      taskId = 'ask',
      who = false,
    }: { again?: boolean; allow?: boolean; taskId?: TaskId; who?: boolean } = {},
  ) {
    const open = now;
    if (!open || open.live) return;
    if (!canAsk()) return void draw();
    const { thread } = open;
    const live: Live = { taskId, question, text: '', stop: new AbortController(), again };
    open.failed = undefined;
    open.unsettled = undefined;
    open.live = live;
    if (allow) allowed = true;
    draw(true);
    if (sample) {
      // Long enough to see that a question was asked.
      await new Promise((resolve) => setTimeout(resolve, 450));
      if (live.stop.signal.aborted) return;
      open.live = undefined;
      const { fraction } = pages.reading();
      const answer = sampleAnswer(
        book,
        thread.anchor,
        question,
        pages.panelOf(thread.anchor),
        who ? 'who' : taskId,
      );
      await keep(open, {
        taskId,
        question,
        answer,
        citedPages: [],
        pastLimit: false,
        evidenceFraction: fraction,
      });
      if (now === open) draw(true);
      return;
    }
    const fail = (code: string, message?: string) => {
      if (now !== open || open.live !== live) return;
      open.live = undefined;
      open.failed = {
        taskId,
        question,
        allow: allowed,
        words:
          (
            {
              vision_unavailable:
                'This connection cannot see pictures. Try a text question or connect a model with picture support.',
              not_connected: 'Connect a model in Account before asking.',
              sign_in: 'Your model sign-in ended. Reconnect it in Account.',
              rate_limit: 'The model is busy. Try again in a moment.',
              context_length: 'This question includes too much book text. Select a shorter passage.',
              timeout: 'The model took too long. Try again.',
              '401': 'Your sign-in expired. Sign in again.',
              '429': 'Too many questions. Try again in a moment.',
              '413': 'Select a shorter passage and try again.',
              stream: 'The connection ended. Try again.',
              network: 'Could not reach the server. Check your connection and try again.',
              offline: 'You are offline. Reconnect and try again.',
            } as Record<string, string>
          )[code] ??
          message ??
          'The model could not answer. Try again.',
      };
      // It may have been taken away since.
      if (Number(code)) void check(Number(code)).catch(() => {});
      void refreshAsking()
        .catch(() => {})
        .then(() => now === open && draw(true));
      draw(true);
    };
    try {
      const wanted = scope();
      const evidence = await pages.evidence({ anchor: thread.anchor, question, scope: wanted });
      if (live.stop.signal.aborted) return;
      limits.setScope(scope());
      const request = limits.ask({
        ...evidence,
        threadId: thread.id,
        editionId: book.editionId,
        editionHash: book.contentHash,
        format: book.format,
        direction: pages.direction(),
        taskId,
        question,
        bookTitle: book.title,
        history: [
          ...(pictures
            ? threads
                .filter(
                  (t) => t.id !== thread.id && (t.anchor.pageIndex ?? -1) < (thread.anchor.pageIndex ?? 0),
                )
                .flatMap((t) => t.turns)
                .filter(
                  (t) =>
                    !isNote(t) && !t.partial && !t.pastLimit && t.evidenceFraction <= evidence.here.fraction,
                )
                .sort((a, b) => a.evidenceFraction - b.evidenceFraction)
                .slice(-3)
            : []),
          ...thread.turns.filter((t) => !isNote(t) && !t.partial).slice(-16),
        ],
      });
      const free = request.scope === 'spoilers_allowed';
      allowed = free;
      limitOf.set(live, {
        pastLimit: allowed,
        limitLabel: allowed ? evidence.here.label : undefined,
        evidenceFraction: free ? 1 : request.horizonFraction,
      });
      drawHead();
      drawLive();
      await streamCompanionAsk(request, {
        signal: live.stop.signal,
        onScope(event) {
          allowed = event.scope === 'spoilers_allowed';
          drawHead();
        },
        onDelta(text) {
          live.text += text;
          drawLive();
        },
        onDone(event) {
          open.live = undefined;
          allowed = event.nextScope ? event.nextScope === 'spoilers_allowed' : event.pastLimit;
          limitOf.set(live, {
            pastLimit: event.pastLimit,
            limitLabel: event.pastLimit ? evidence.here.label : undefined,
            evidenceFraction: event.pastLimit ? 1 : request.horizonFraction,
          });
          finish(open, live, event).then(
            ({ turnId }) => {
              open.offers = event.suggestions.length
                ? event.suggestions.map((label) => ({ label, taskId: 'ask' }))
                : starters(thread.anchor, pictures);
              if (!event.partial && event.notSettledSoFar && !allowed) open.unsettled = turnId;
              if (now === open) draw(true);
            },
            () => {
              notice();
              if (now === open) draw(true);
            },
          );
        },
        onError: ({ code, message }) => {
          if (live.text) {
            open.live = undefined;
            void finish(open, live, {
              type: 'complete',
              answer: live.text,
              partial: true,
              finishReason: code,
              pastLimit: allowed,
              notSettledSoFar: null,
              citedPages: [],
              suggestions: [],
            })
              .then(() => now === open && draw(true))
              .catch(() => notice());
          } else fail(code, message);
        },
      });
    } catch {
      if (!live.stop.signal.aborted)
        fail('evidence', 'Could not read this selection. Bring it into view and try again.');
    }
  }
  async function stop() {
    const open = now,
      live = open?.live;
    if (!open || !live) return;
    live.stop.abort();
    open.live = undefined;
    if (live.text) await finish(open, live);
    else line.value ||= live.question;
    draw(true);
  }
  async function remove() {
    const open = now;
    if (!open) return;
    const { thread, highlight } = open;
    if (highlight) {
      await store.deleteHighlight(highlight.id);
      send();
    }
    if (open.kept) threads = await writeNote(book, { kind: 'delete', threadId: thread.id });
    highlights = highlights.filter((one) => one !== highlight);
    line.value = '';
    pages.erase(thread.id);
    close();
  }
  async function ink(color: string) {
    const open = now;
    if (!open) return;
    const { thread, highlight } = open;
    open.thread = { ...thread, color };
    if (highlight) {
      await store.editHighlight(highlight.id, { color });
      open.highlight = { ...highlight, color };
      send();
    }
    if (open.kept) threads = await writeNote(book, { kind: 'upsert', thread: { ...open.thread, turns: [] } });
    pages.draw(thread.anchor, thread.id, color);
    draw();
  }

  /* ---------- the list ---------- */

  type Kept = { anchor: CompanionAnchor; id: string; color: string | null; first: string };
  /** In the order of the book, and what is about all of it last. */
  function list(): Kept[] {
    const own = highlights.filter((one) => one.body && !threads.some((thread) => thread.id === one.id));
    const rows: Kept[] = [
      ...threads
        .filter((thread) => thread.turns.length)
        .map(({ anchor, id, color, turns }) => {
          const highlight = highlightOf(id);
          return {
            anchor,
            id,
            color: highlight?.color ?? color,
            first: highlight?.body || turns[0].question,
          };
        }),
      ...own.map((one) => ({ anchor: pages.anchorOf(one), id: one.id, color: one.color, first: one.body })),
    ];
    const rank = ({ anchor }: Kept) => (subjectOf(anchor) === 'book' ? Infinity : (anchor.pageIndex ?? 0));
    return rows.sort((a, b) => {
      const [x, y] = [a, b].map(
        ({ anchor }) =>
          (anchor.locator?.startsWith('{') ? JSON.parse(anchor.locator).cfiRange : anchor.locator) ?? '',
      );
      if (book.format === 'epub' && x && y) return comparePlaces(x, y);
      const [p, q] = [rank(a), rank(b)];
      return p === q ? (a.anchor.normRect?.y ?? 0) - (b.anchor.normRect?.y ?? 0) : p < q ? -1 : 1;
    });
  }
  /** Everything in the margin, inside the sheet it shares with the contents. */
  function fillList(root: HTMLElement) {
    const kept = list();
    root.insertAdjacentHTML(
      'beforeend',
      kept.length
        ? `<ul class="kept-list">${kept
            .map(({ anchor, color, first }, i) => {
              const place = subjectOf(anchor) === 'book' ? '' : (anchor.placeLabel ?? '');
              return `<li><button type="button" value="${i}">${anchor.normRect || (pictures && !anchor.quote) ? thumb(anchor) : ''}<span class="said">${anchor.quote ? `<span class="quote"><mark data-hl="${esc(color ?? 'straw')}">${esc(anchor.quote)}</mark></span>` : ''}<span class="first">${esc(first)}</span></span><span class="quiet num">${esc(place)}</span></button></li>`;
            })
            .join('')}</ul>`
        : `<div class="nothing">${brace()}<div><h3>Notes you write stand in the margin</h3><p>${pictures ? 'Press and hold a panel' : 'Select a few words'} to ${asks(book) ? `ask about ${pictures ? 'it' : 'them'} or ` : ''}write a note. It is kept here, with its place.</p></div></div>`,
    );
    root.querySelectorAll<HTMLButtonElement>('.kept-list button').forEach((button) => {
      const { anchor, id } = kept[Number(button.value)];
      void fill(button.querySelector('.crop'), anchor);
      button.onclick = () =>
        busy(button, async () => {
          if (subjectOf(anchor) !== 'book') await pages.go(anchor);
          about(anchor, id);
        });
    });
  }

  /* ---------- input ---------- */

  const run: Record<string, () => unknown> = {
    close,
    jot,
    stop,
    remove,
    limit() {
      allowed = !allowed;
      drawHead();
      $('.limit', head).focus({ preventScroll: true });
    },
    past() {
      const turn = now?.thread.turns.find(({ turnId }) => turnId === now?.unsettled);
      if (turn) void ask(turn.question, { taskId: turn.taskId, again: true, allow: true });
    },
    again() {
      const failed = now?.failed;
      if (failed) void ask(failed.question, { taskId: failed.taskId, allow: failed.allow });
    },
    edit() {
      const highlight = now?.highlight;
      close();
      if (highlight) pages.edit(highlight);
    },
    connect: () => pages.connect(),
  };
  // A long press can put the slip under the still-held finger. Its lift
  // belongs to the page. A new press or a keyboard activation is deliberate.
  let openingLift = -Infinity;
  host.addEventListener('pointerup', (e) => {
    if (now && e.pointerType === 'touch') openingLift = performance.now();
  }, { capture: true, signal });
  slip.addEventListener('pointerdown', () => { openingLift = -Infinity; }, true);
  slip.addEventListener('click', (e) => {
    const el = (e.target as Element).closest<HTMLButtonElement>('button');
    if (el && e.detail && performance.now() - openingLift < 450) {
      e.preventDefault();
      return;
    }
    if (!el || el.type === 'submit') return;
    e.preventDefault();
    if ('ask' in el.dataset) {
      const offer = now!.offers[Number(el.dataset.ask)];
      void ask(offer.label, offer);
    } else if (el.dataset.retry) {
      const turn = now?.thread.turns.find((t) => t.turnId === el.dataset.retry);
      if (turn) void ask(turn.question, { taskId: turn.taskId });
    } else if (el.dataset.reveal) {
      revealed.add(el.dataset.reveal);
      drawTalk();
    } else if (el.dataset.cite || el.dataset.cfi) {
      aside = { open: now!, allowed };
      const kept = aside;
      close();
      aside = kept;
      if (el.dataset.cfi)
        void pages.go({ editionHash: book.contentHash, format: book.format, locator: el.dataset.cfi });
      else pages.cite(Number(el.dataset.cite));
    } else if (el.classList.contains('ink')) void busy(el, () => ink(el.value));
    else if (el.dataset.do) void busy(el, run[el.dataset.do]);
  });
  $('form', slip).onsubmit = (e) => {
    e.preventDefault();
    const words = line.value.trim();
    if (!words || now?.live) return;
    line.blur();
    if (sample || !canAsk()) return void busy(line, jot);
    line.value = '';
    void ask(words);
  };
  line.oninput = grow;
  line.onkeydown = (e) => {
    if (e.key !== 'Enter' || e.shiftKey || e.isComposing) return;
    e.preventDefault();
    $<HTMLFormElement>('form', slip).requestSubmit();
  };
  // A streamed answer can resize the slip twice in one WebKit delivery pass.
  // Watch its contents instead, excluding the placement styles written on the slip itself.
  function contentChanged() {
    if (now) scheduleLayout();
  }
  const content = new MutationObserver(contentChanged);
  for (const child of slip.children)
    content.observe(child, {
      subtree: true,
      childList: true,
      characterData: true,
      attributeFilter: ['class', 'hidden', 'style'],
    });
  document.fonts.addEventListener('loadingdone', contentChanged, { signal });
  line.addEventListener('focus', contentChanged, { signal });
  const on = (name: string, fn: () => unknown) => addEventListener(name, fn, { signal });
  // Safari may scroll the window again after blur. Only the stage inside the
  // reader scrolls normally. Leave zooming and other text fields alone.
  function restoreReader() {
    if (
      !document.body.classList.contains('reader') ||
      document.activeElement?.matches('input, textarea, [contenteditable]') ||
      (window.visualViewport?.scale ?? 1) !== 1
    )
      return;
    window.scrollTo(0, 0);
  }
  let frame = 0;
  let viewportPending = false;
  function viewportChanged() {
    viewportPending = true;
    scheduleLayout();
  }
  function scheduleLayout() {
    if (frame || signal.aborted) return;
    frame = requestAnimationFrame(() => {
      frame = 0;
      const moved = viewportPending;
      viewportPending = false;
      if (moved && (window.scrollY || window.visualViewport?.offsetTop)) restoreReader();
      if (now && (moved || slip.offsetHeight !== placedHeight)) layout();
    });
  }
  for (const name of ['resize', 'scroll'])
    window.visualViewport?.addEventListener(name, viewportChanged, { signal });
  on('orientationchange', viewportChanged);
  on('scroll', viewportChanged);
  line.addEventListener('blur', viewportChanged, { signal });
  signal.addEventListener('abort', () => {
    content.disconnect();
    cancelAnimationFrame(frame);
  });
  /** Something was written on another device, or in another window. */
  const renew = async () => {
    await read();
    if (now && !now.live) {
      const { thread, kept } = now;
      const latest = threads.find((one) => one.id === thread.id);
      if (kept && !latest) return void close();
      if (latest) now.thread = latest;
      now.highlight = highlightOf(thread.id);
      if (latest && latest.turns.length !== thread.turns.length) drawTalk();
    }
    pages.changed();
  };
  const quietly = () => void renew().catch(() => {});
  on('noted', quietly);
  on('synced', quietly);
  for (const name of ['asking', 'online', 'offline']) on(name, () => now && draw());
  on('locked', () => now?.live?.stop.abort());
  await read();

  return {
    about,
    readingChanged() {
      if (now && (shownCue !== cue() || shownPage !== pages.reading().currentPage)) drawHead();
    },
    /** Asks at once. */
    ask(anchor: CompanionAnchor, id: string | undefined, question: string) {
      about(anchor, id);
      void ask(question, { taskId: toolbar.get(question) });
    },
    /** What happened up to here. What was already told up to this page is not asked again. */
    soFar(anchor: CompanionAnchor) {
      about(anchor);
      const { fraction } = pages.reading();
      if (
        !now!.thread.turns.some(
          (turn) => !turn.partial && turn.taskId === 'story_so_far' && turn.evidenceFraction >= fraction,
        )
      )
        void ask(SO_FAR, { taskId: 'story_so_far' });
    },
    write: () => line.focus(),
    close,
    /** A tap beside the slip. It never throws away something half written. */
    away: () => (line.value.trim() ? false : close()),
    get open() {
      return !!now;
    },
    get anchor() {
      return now?.thread.anchor;
    },
    get threads() {
      return threads;
    },
    get highlights() {
      return highlights;
    },
    has: (id: string) => threads.some((thread) => thread.id === id && thread.turns.length > 0),
    /** Back from a page that an answer named. */
    resume() {
      const kept = aside;
      if (!kept) return;
      const { open } = kept;
      const thread = threads.find((one) => one.id === open.thread.id) ?? open.thread;
      show({ ...open, thread }, kept.allowed);
    },
    /** Reading went on from there instead. */
    forget: () => void (aside = undefined),
    fillList,
    layout,
    /** Whether a key belongs to the slip. */
    key(e: KeyboardEvent) {
      if (!now) return false;
      if (e.key === 'Escape') {
        e.preventDefault();
        return close();
      }
      return !(e.target instanceof Element && e.target.closest('input, textarea, button, a'));
    },
  };
}
export type Margin = Awaited<ReturnType<typeof margin>>;
