// Finding what is not on the shelf yet, and the sheet about one title. Only loaded where the server
// can look for books.
import {
  LANGUAGE,
  answers,
  arrivals,
  everything,
  follow,
  look,
  picture,
  progress,
  watch,
  withLegacy,
  type Follow,
  type Host,
} from './arrivals';
import { Refused, api } from './network';
import { emptySearch, mergeResults, searchNotice, visibleCards, type SearchReply, type SearchStatus } from './find';
import {
  FAMILIES,
  bare,
  brings,
  cardLine,
  creditsOf,
  followWords,
  hasArt,
  holderName,
  keyOf,
  lookupFailed,
  needsAttention,
  onShelf,
  ownTitle,
  paragraphs,
  partsOf,
  policiesFor,
  readState,
  standsAlone,
  stretches,
  seriesUnit,
  unitState,
  unitTabs,
  missingSingles,
  upNext,
  workFacts,
  type Arrival,
  type Family,
  type FollowPolicy,
  type Source,
  type Span,
  type Unit,
  type Work,
} from './rules';
import { get, put, type Book } from './storage';
import {
  $,
  bind,
  busy,
  button,
  chooser,
  esc,
  icon,
  label,
  searchField,
  searching,
  sheetDialog,
} from './ui';

type Details = Work & {
  partial?: boolean;
  description?: string | null;
  editions: Unit[];
  follow: Follow | null;
  defaultUnit?: Span['kind'] | null;
};
const FILTERS: [Family | '', string][] = [
  ['', 'All'],
  ['book', 'Books'],
  ['manga', 'Manga'],
  ['webtoon', 'Webtoons'],
  ['comic', 'Comics'],
];
const SCREENFUL = 24;
/** How long someone stops typing before the catalogues are asked. */
const PAUSE = 420;
const RECENT = 5;

const COMING = 'On the way';
const ATTENTION = 'Needs attention';
const forWork = (work: Work) => (r: Arrival) =>
  r.workId === work.workId || (!!r.workKey && r.workKey === work.workKey);
/** A series that is partly here says first that more of it is coming. */
function standing(work: Work) {
  if (!work.onTheWay) return work.alreadyOwned ? 'In library' : '';
  const match = forWork(work);
  return arrivals.some((r) => match(r) && needsAttention(r)) ? ATTENTION : COMING;
}
const tag = (words: string) =>
  words ? `<b class="tag"${words === COMING ? ' data-tone="coming"' : ''}>${words}</b>` : '';
/** The catalogues ask to be named wherever their records are shown. Once is enough. */
const credits = (sources: Source[], before: string) => {
  const unique = new Map<string, Source>();
  for (const source of sources) {
    const key = bare(source.name);
    if (!unique.has(key) || (!unique.get(key)?.url && source.url)) unique.set(key, source);
  }
  const names = [...unique.values()].map(({ name, url, license }) => {
    const text = label(name) + (license ? ` (${label(license)})` : '');
    return url
      ? `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${text}</a>`
      : `<span>${text}</span>`;
  });
  return names.length ? `<p class="credits"><span>${before}</span> ${names.join(',&nbsp;')}</p>` : '';
};
/** Covers that did not arrive, or were only a dot. They are not asked for again in this visit. */
const broken = new Set<string>();
const byOf = (work: Work) => work.creators[0] ?? work.publisher?.split(' · ')[0];
/** What stands on this shelf, set by whoever opens these screens. */
let shelf: Host['books'] = () => [];
const ownedCover = (work: Work) =>
  onShelf(work, shelf())?.cover;
/** The picture of a part already here, or else what the catalogue has. */
const pictureOf = (work: Work) =>
  [ownedCover(work), hasArt(work) ? work.coverUrl : undefined].find((src) => src && !broken.has(src));
const art = (work: Work) => {
  const src = pictureOf(work);
  const by = byOf(work);
  const image = src ? `<img src="${esc(src)}" alt="" referrerpolicy="no-referrer" decoding="async">` : '';
  return `<span class="cover plain" aria-hidden="true"><span class="plate" data-format="${esc(work.formatFamily)}"><strong>${label(work.title)}</strong>${by ? `<small>${label(by)}</small>` : ''}</span>${image}</span>`;
};
/** Keep the printed jacket in place until real pixels arrive, including cached images. */
function mend(root: HTMLElement) {
  const check = (img: HTMLImageElement, failed = false) => {
    if (!img.matches('.cover.plain > img') || (!failed && !img.complete)) return;
    if (!failed && img.naturalWidth > 16) {
      img.classList.add('ready');
      return;
    }
    const src = img.getAttribute('src');
    if (src) broken.add(src);
    img.remove();
  };
  const settle = (event: Event) => {
    if (event.target instanceof HTMLImageElement) check(event.target, event.type === 'error');
  };
  root.addEventListener('error', settle, true);
  root.addEventListener('load', settle, true);
  root.querySelectorAll<HTMLImageElement>('.cover.plain > img').forEach((img) => check(img));
}

/** The last answer stays while someone looks at a title, reads something or changes the tab. */
let held:
  | (SearchStatus & {
      query: string;
      works: Work[];
      /** Formats already requested separately from the ranked page. */
      alone: Set<Family>;
    })
  | undefined;
let filter: Family | '' = '';
let shown = SCREENFUL;
let generation = 0;
let asking: AbortController | undefined;
/** What was looked for and led somewhere, latest first. It stays on this device. */
let recent: string[] = [];
const remembered = get<string[]>('recent')
  .then((kept) => (recent = kept ?? []))
  .catch(() => {});
function remember(query = held?.query) {
  if (!query) return;
  const same = query.toLowerCase();
  recent = [query, ...recent.filter((other) => other.toLowerCase() !== same)].slice(0, RECENT);
  void put('recent', recent).catch(() => {});
}
addEventListener('locked', () => {
  generation++;
  asking?.abort();
  held = undefined;
  recent = [];
});
addEventListener('library-changed', () => {
  held = undefined;
});

export function find(root: HTMLElement, host: Host, query?: string) {
  shelf = host.books;
  const asks = host.ui.showAcquire;
  if (query !== undefined) filter = '';
  root.innerHTML = `<div class="finder" role="search">${searchField('Title, series, or author', 'Find books', 'name="q" maxlength="100" enterkeyhint="search"')}</div>
<div class="filters" role="group" aria-label="Show">${FILTERS.map(([value, name]) => `<button type="button" value="${value}" aria-pressed="${value === filter}">${name}<b class="num"></b></button>`).join('')}</div><div id="found"></div>`;
  const box = $('#found', root);
  const works = (family = filter) => held?.works.filter((w) => !family || w.formatFamily === family) ?? [];
  /** All is a ranked sample. An absent format can still have its own results. */
  function count() {
    root.querySelectorAll<HTMLButtonElement>('.filters button').forEach((el) => {
      const many = held?.works.length ? works(el.value as Family | '').length : undefined;
      $('b', el).textContent = many ? ` ${many}` : '';
    });
  }
  mend(box);
  let pause = 0;
  let narrowing = false;
  function rest() {
    clearTimeout(pause);
    generation++;
    asking?.abort();
    narrowing = false;
    box.ariaBusy = 'false';
    box.classList.remove('stale');
  }

  function idle() {
    rest();
    held = undefined;
    count();
    const hasActivity = arrivals.length > 0;
    box.innerHTML = `${recent.length ? `<section class="recent"><header><h2 class="heading">Recent</h2>${button('forget', 'Clear', 'text-button')}</header><div class="pills">${recent.map((words) => `<button type="button" value="${esc(words)}">${label(words)}</button>`).join('')}</div></section>` : `<section class="empty"><div class="gaps" aria-hidden="true"><i></i><i></i><i></i><i></i></div><h2 class="heading">What would you like to read?</h2></section>`}${asks && hasActivity ? button('requests', 'On the way &amp; tracked series', 'button line') : ''}`;
    if (asks && !hasActivity) {
      void api<{ follows: Follow[] }>('acquire/follows')
        .then(({ follows }) => {
          if (!box.isConnected || held || (!follows.length && !arrivals.length)) return;
          if (!box.querySelector('[data-key=requests]')) {
            box.insertAdjacentHTML('beforeend', button('requests', 'On the way &amp; tracked series', 'button line'));
            bind(box, 'requests', host.requests);
          }
        })
        .catch(() => {});
    }
    bind(box, 'requests', host.requests);
    bind(box, 'forget', () => {
      recent = [];
      void put('recent', recent).catch(() => {});
      idle();
    });
    box.querySelectorAll<HTMLButtonElement>('.pills button').forEach((el) => {
      el.onclick = () => {
        field.set(el.value);
        void search(el.value);
      };
    });
  }
  // A correction can depend on a different catalogue's spelling. Repeat
  // the original search even when the reader switched tabs after an outage.
  const tryAgain = () => search(held!.query, filter && held!.alone.has(filter) ? filter : undefined, true);

  function said(title: string, words: string, again = false) {
    box.ariaBusy = 'false';
    box.classList.remove('stale');
    box.innerHTML = `<section class="empty" role="status"><h2 class="heading">${title}</h2><p>${esc(words)}</p>${again ? button('again', 'Try again', 'button line') : ''}</section>`;
    bind(box, 'again', tryAgain);
  }
  /** Nothing came back, because nobody answered. It is said about the format that was asked for. */
  const failed = (words = 'The catalogues did not answer. Try again in a moment.') =>
    said(lookupFailed(filter).replace(/\.$/, ''), words, true);
  /** One cover, made once. What changes about it later is written on the same one. */
  function card(li: HTMLElement, { work, title, yearInTitle }: ReturnType<typeof visibleCards>['cards'][number]) {
    if (!li.firstChild) {
      li.dataset.workKey = keyOf(work);
      li.innerHTML = `<div class="framed"></div><div class="words"><h3><button type="button"><span></span></button></h3><p class="by num"></p></div>`;
      $('h3 button', li).onclick = () => {
        const { workKey } = li.dataset;
        const now = held?.works.find((one) => keyOf(one) === workKey);
        if (!now) return;
        remember();
        details(now, host, () => {
          // What was asked for in the sheet shows on its cover, and the cover keeps its place.
          if (box.isConnected && held) fill();
          if (li.isConnected) $('h3 button', li).focus({ preventScroll: true });
        });
      };
    }
    const frame = $('.framed', li),
      picture = pictureOf(work) ?? '';
    if (li.dataset.art !== picture || !frame.firstChild) {
      li.dataset.art = picture;
      frame.innerHTML = art(work);
    }
    const words = standing(work);
    if ((frame.querySelector('.tag')?.textContent ?? '') !== words) {
      frame.querySelector('.tag')?.remove();
      frame.insertAdjacentHTML('beforeend', tag(words));
    }
    $('h3 span', li).textContent = title;
    $('.by', li).innerHTML = cardLine(yearInTitle ? { ...work, firstYear: null } : work)
      .map(({ text, spare }) => `<span${spare ? ' class="spare"' : ''}>${label(text)}</span>`)
      .join('<i> · </i>');
  }
  function fill() {
    const list = works();
    box.ariaBusy = 'false';
    box.classList.remove('stale');
    count();
    if (!list.length) {
      const { title, detail, retry } = emptySearch(held!, filter);
      return said(title, detail, retry);
    }
    const gaps = searchNotice(held!, filter);
    const most = Math.min(shown, list.length);
    let grid = box.querySelector<HTMLElement>('.catalog-grid:not(.waiting)');
    if (!grid) {
      box.innerHTML =
        '<p class="sr" role="status"></p><div class="partial" role="status" hidden></div><ul class="catalog-grid"></ul><div class="closing"></div>';
      grid = $('.catalog-grid', box);
    }
    const total = `${list.length} found`;
    if ($('[role=status]', box).textContent !== total) $('[role=status]', box).textContent = total;
    const missed = $('.partial', box);
    missed.hidden = !gaps;
    if (gaps) {
      missed.innerHTML = `<span>${esc(gaps)}</span>${button('again', 'Try again', 'text-button')}`;
      bind(missed, 'again', tryAgain);
    } else missed.replaceChildren();
    const drawn = new Map(
      [...grid.children].map((li) => [(li as HTMLElement).dataset.workKey, li as HTMLElement]),
    );
    const { cards, sources } = visibleCards(list.slice(0, most));
    cards.forEach((entry, i) => {
      const { work } = entry;
      const li = drawn.get(keyOf(work)) ?? document.createElement('li');
      drawn.delete(keyOf(work));
      card(li, entry);
      // A cover that is already in its place is not lifted out and put back.
      if (grid.children[i] !== li) grid.insertBefore(li, grid.children[i] ?? null);
    });
    drawn.forEach((li) => li.remove());
    const after = $('.closing', box);
    after.innerHTML =
      (list.length > most ? button('more', 'Show more', 'button line more') : '') +
      credits(sources, 'Catalogue records from');
    bind(after, 'more', () => {
      shown += SCREENFUL;
      fill();
      grid.children[most]?.querySelector('button')?.focus();
    });
  }
  /**
   * The combined page is a sample. A format query fills out that tab while
   * the matches already found stay visible.
   */
  async function search(words: string, only?: Family, retry = false) {
    rest();
    const token = generation,
      { signal } = (asking = new AbortController());
    const fresh = !works().length;
    const before = held;
    narrowing = !!only;
    held = { alone: new Set(), works: [], ...(before ?? {}), query: words };
    shown = SCREENFUL;
    box.ariaBusy = 'true';
    // The last answer stays in sight, a little faded, until there is a better one.
    if (fresh)
      box.innerHTML = `<p class="sr" role="status">Searching</p><ul class="catalog-grid waiting" aria-hidden="true">${'<li><div class="framed"><i></i></div><i></i><i></i></li>'.repeat(9)}</ul>`;
    else box.classList.add('stale');
    try {
      const reply = await api<SearchReply>(
        'discover?' + new URLSearchParams({ q: words, ...(only && { format: only }), lang: LANGUAGE, ...(retry && { fresh: '1' }) }),
        undefined,
        'GET',
        signal,
      );
      if (token !== generation) return;
      narrowing = false;
      // A correction supported by a different catalogue may only appear in All.
      if (only && !reply.works.length) reply.works = works(only);
      held = {
        query: words,
        ...mergeResults(reply, held, only),
        alone: new Set(only ? [...held.alone, only] : []),
      };
      if (!box.isConnected) return;
      if (!only && filter) return showFormat();
      fill();
    } catch (e) {
      if (token !== generation) return;
      narrowing = false;
      if (!box.isConnected) held = undefined;
      else if (only && works(only).length) {
        held.failedFamilies = [...new Set([...(held.failedFamilies ?? []), only])];
        held.alone.add(only);
        fill();
      } else {
        if (!only) held.works = [];
        count();
        if (e instanceof Refused) failed();
        else failed('Check your connection and try again.');
      }
    }
  }
  function showFormat() {
    if (!held) return;
    if (works().length || !filter || held.alone.has(filter)) fill();
    if (filter && !held.alone.has(filter)) void search(held.query, filter);
  }
  /** The same question twice asks the catalogues for nothing new. */
  const already = (words: string) => held?.query === words && (box.ariaBusy === 'true' || works().length > 0);
  const field = searching(
    root,
    (text) => {
      const words = text.trim();
      clearTimeout(pause);
      if (!words) return idle();
      // One letter finds everything and nothing. Enter still asks for it.
      if (words.length < 2 || already(words)) return;
      pause = setTimeout(search, PAUSE, words) as unknown as number;
    },
    () => {
      const words = field.input.value.trim();
      clearTimeout(pause);
      if (!words) return;
      remember(words);
      if (!already(words)) void search(words);
    },
  );
  $('.filters', root).onclick = (e) => {
    const control = (e.target as Element).closest('button');
    if (!control) return;
    filter = control.value as typeof filter;
    root.querySelectorAll('.filters button').forEach((el) => (el.ariaPressed = String(el === control)));
    shown = SCREENFUL;
    if (box.ariaBusy === 'true' && !narrowing) return;
    if (narrowing) rest();
    showFormat();
  };
  /** What came in meanwhile is marked on its cover. */
  const heard = () => {
    if (!box.isConnected) return removeEventListener('arrivals', heard);
    if (!held || box.ariaBusy === 'true' || !box.querySelector('.catalog-grid')) return;
    for (const work of held.works) {
      const about = arrivals.filter(forWork(work));
      if (about.some((r) => r.editionId && host.book(r.editionId))) work.alreadyOwned = true;
      work.onTheWay ||= about.some((r) => !r.editionId && (r.stageCode ?? r.phase) !== 'cancelled');
    }
    fill();
  };
  addEventListener('arrivals', heard);
  if (query) {
    field.set(query);
    held = undefined;
    void search(query);
  } else if (held) {
    field.set(held.query);
    if (held.works.length) fill();
    else void search(held.query);
  } else {
    idle();
    void remembered.then(() => !held && !field.input.value && recent.length && box.isConnected && idle());
    if (matchMedia('(hover: hover)').matches) field.input.focus();
  }
}

const day = new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium', timeZone: 'UTC' });
/** A date the way a person writes it. Some catalogues know no more than the year. */
const released = (date: string) => (/^\d{4}-\d\d-\d\d$/.test(date) ? day.format(new Date(date)) : date);
/** The words of a description. It was written for a page of its own, so its markup is only read. */
function words(text: string) {
  const page = new DOMParser().parseFromString(
    text.replace(/<br\s*\/?>|<\/(?:p|div|li|h\d)>/gi, '\n'),
    'text/html',
  );
  return paragraphs(page.body.textContent ?? '');
}

/** Everything about one title, and what can be done about it. `summary` is on screen at once. */
function details(summary: Work, host: Host, closed: () => void) {
  const manager = answers(host.account);
  const dialog = sheetDialog(
    summary.title,
    `<div class="bookplate">${art(summary)}<div class="facts"></div></div><div id="about"></div><section id="follow"></section><div id="parts"></div><footer></footer>`,
    () => {
      removeEventListener('arrivals', heard);
      closed();
    },
  );
  dialog.classList.add('work');
  let work: Work & Partial<Details> = summary;
  mend(dialog);
  /** One thing to read has one button. A series has parts, and can be followed. */
  const alone = () => standsAlone({ ...summary, ...work }) && (group()?.units.length ?? 0) <= 1;
  /** Which stretch of a long series is open, for each kind of part. */
  const at = new Map<string, number>();
  /** Which kind of part is shown, once someone chose. */
  let shownKind: Span['kind'] | undefined;
  const facts = $('.facts', dialog),
    about = $('#about', dialog),
    parts = $('#parts', dialog),
    following = $('#follow', dialog);
  const groups = () =>
    unitTabs(
      partsOf(work.editions ?? []),
      work.defaultUnit ?? work.unitKind ?? undefined,
      work.counts ?? summary.counts,
    );
  const group = () => {
    const all = groups();
    return all.find(({ kind }) => kind === shownKind) ?? all[0];
  };
  /** The one part of something that has no more. */
  const only = () => {
    const [first, ...more] = groups();
    return first && !more.length && first.units.length === 1 ? first.units[0] : undefined;
  };
  /** The request for a part that is under way, or the one that brought it. */
  const requestFor = (span: Span, unit?: Unit) =>
    arrivals.find((r) => r.id === unit?.activeRequestId) ??
    arrivals.find(
      (r) =>
        (r.workId === (unit?.workId ?? work.workId) || (!!r.workKey && r.workKey === work.workKey)) &&
        (r.stageCode ?? r.phase) !== 'cancelled' &&
        brings(r.span, span),
    );
  /** The book on this shelf that is a part, or holds it. */
  const ready = (span: Span, unit?: Unit): Book | undefined => {
    for (const id of [unit?.ownedEditionId, unit?.containedIn?.editionId, requestFor(span, unit)?.editionId])
      if (id && host.book(id)) return host.book(id);
  };
  /**
   * The part of a series to ask for next: the one after everything that is here or coming. A single
   * part goes before a collection that holds it.
   */
  const nextPart = () => {
    const units = group()?.units ?? [];
    const singles = units.filter(({ span }) => span.start === span.end);
    const list = singles.length ? singles : units;
    const gone = (unit: Unit) => unitState(unit) !== 'missing';
    const after = list.slice(list.findLastIndex(gone) + 1);
    return after[0] ?? list.find((unit) => !gone(unit));
  };
  /** The parts of a series that are on this shelf, in order. */
  const shelved = () => {
    const units = group()?.units ?? [];
    return [...new Set(units.map((unit) => ready(unit.span, unit)).filter((book) => !!book))];
  };
  const read = (book: Book) => {
    dialog.close();
    void host.open(book);
  };
  const body = (unit?: Unit) =>
    unit ? (unit.editionId ? { editionId: unit.editionId } : { span: unit.span }) : {};

  function range(missing: Unit[]) {
    const kind = missing[0].span.kind;
    const verb = manager ? 'Add' : 'Request';
    const options = missing.map(({ span }, i) => [String(i), String(span.start)]);
    const presets = [5, 10, 15].filter(n => n < missing.length);
    const cap = Math.min(50, missing.length);
    const picker = sheetDialog(`${verb} ${kind}s`,
      `<div class="range-picker"><p class="quiet">Only missing ${kind}s are included.</p>
      <div class="pills">${[...presets, cap].map(n =>
        `<button type="button" value="${n}">${n === missing.length ? 'All missing' : 'Next ' + n}</button>`).join('')}</div>
      <div class="limits"><label>From${chooser(options, '0', 'From', 'range-from')}</label>
      <label>To${chooser(options, String(cap - 1), 'To', 'range-to')}</label></div>
      ${button('submit-range', verb, 'button')}<p role="status"></p></div>`);
    const from = $<HTMLSelectElement>('#range-from', picker);
    const to = $<HTMLSelectElement>('#range-to', picker);
    const submit = $<HTMLButtonElement>('[data-key=submit-range]', picker);
    function update() {
      const count = +to.value - +from.value + 1;
      submit.disabled = count < 1 || count > 50;
      submit.textContent = submit.disabled ? 'Choose 1 to 50 ' + kind + 's' :
        `${verb} ${count} ${kind}${count === 1 ? '' : 's'}`;
    }
    from.onchange = to.onchange = update;
    picker.querySelectorAll<HTMLButtonElement>('.pills button').forEach(preset => {
      preset.onclick = () => {
        from.value = '0';
        to.value = String(+preset.value - 1);
        update();
      };
    });
    update();
    submit.onclick = () => busy(submit, async () => {
      const selected = missing.slice(+from.value, +to.value + 1);
      const message = $('[role=status]', picker);
      let skipped = 0;
      try {
        for (const [workId, list] of Map.groupBy(selected, u => u.workId ?? work.workId)) {
          const target = workId ? { workId } : { workKey: work.workKey };
          const units = list.map(({ span }) => ({ kind, number: span.start }));
          await withLegacy(async () => {
            const result = await api<{ skipped: number | unknown[] }>('acquire/intents/batch', { ...target, units, language: LANGUAGE });
            skipped += Array.isArray(result.skipped) ? result.skipped.length : result.skipped;
          }, async () => {
            for (const unit of list) {
              try {
                await withLegacy(
                  () => api('acquire/intents', { ...target, kind, number: unit.span.start, language: LANGUAGE }),
                  () => api('acquire/requests', { ...target, span: unit.span, language: LANGUAGE }),
                );
              } catch (error) {
                if (!(error instanceof Refused)) throw error;
                skipped++;
              }
            }
          });
          picture(workId, work.coverUrl);
        }
        await Promise.all([look(), load()]);
        if (!skipped) picker.close();
        else message.textContent = `${skipped} of ${selected.length} could not be added. Check the list for details.`;
      } catch (error) {
        message.textContent = error instanceof Refused ? error.message : 'Check On the way before trying again.';
      } finally {
        void watch();
      }
    });
  }

  function head() {
    const single = alone(),
      unit = only();
    const span = unit?.span ?? { kind: 'book', start: 1, end: 1 };
    const own = single ? (ready(span, unit) ?? onShelf(work, host.books())) : undefined;
    const next = single ? undefined : upNext(shelved());
    const track = group()?.units ?? [];
    const nextUnit = next && track.find(unit => ready(unit.span, unit) === next);
    const nextLabel = next?.unitLabel || (nextUnit && seriesUnit(nextUnit.span));
    const missing = missingSingles(track);
    const under = single ? undefined : (group()?.units ?? []).find((part) => unitState(part) === 'coming');
    const coming = single && !own ? requestFor(span, unit) : under && !next && requestFor(under.span, under);
    // One thing to press for a series: go on reading, or have the part that is next.
    const part = !single && !next && !under && !work.onTheWay && host.ui.showAcquire ? nextPart() : undefined;
    const wanted = single && host.ui.showAcquire && !work.alreadyOwned && !work.onTheWay && !own;
    const state = own ? 'In library' : standing(work);
    const also = (work.secondaryFormats ?? summary.secondaryFormats ?? []).map(
      (kind) => FAMILIES[kind as Family]?.toLowerCase() ?? kind,
    );
    facts.innerHTML = `${work.creators.length ? `<p class="by">${label(work.creators.join(', '))}</p>` : ''}<p class="quiet num">${workFacts(work).map(label).join('<br>')}</p>${state ? `<p class="tags">${tag(state)}</p>` : ''}${coming ? progress(coming) : ''}<div class="act">${
      own || next
        ? button(
            'open',
            `${readState((own ?? next)!) === 'reading' ? 'Continue' : 'Read'}${nextLabel ? ' ' + label(nextLabel) : ''}`,
            'button',
          )
        : wanted
          ? button('ask', manager ? 'Add to library' : 'Request book', 'button')
          : part
            ? button(
                'part',
                `${manager ? 'Add' : 'Request'} ${seriesUnit(part.span).replace(/^Chapters? /, 'Ch. ')}`,
                'button',
              )
            : single && work.onTheWay && host.ui.showAcquire
              ? button('status', 'See requests', 'text-button')
              : ''
    }${host.ui.showAcquire && track.length >= 3 && missing.length ? button('range', manager ? 'Add range…' : 'Request range…', 'button line small') : ''}</div>${also.length ? `<p class="quiet">Also as ${label(also.join(' and '))}</p>` : ''}<p class="refusal" role="status"></p>`;
    const first = facts.querySelector<HTMLElement>('[data-key=part]');
    if (first && part)
      first.onclick = () => request(first, $('.refusal', facts), async () => body(part), part);
    bind(facts, 'range', () => range(missing));
    bind(facts, 'open', () => read((own ?? next)!));
    bind(facts, 'status', () => {
      dialog.close();
      return host.requests();
    });
    const ask = facts.querySelector<HTMLElement>('[data-key=ask]');
    if (ask)
      ask.onclick = () =>
        request(ask, $('.refusal', facts), async () => {
          // The detail sheet resolves a search hit to a local ID even during an outage.
          if (!work.workId || work.formatFamily !== 'book') await loading.catch(() => {});
          return work.formatFamily === 'book' ? {} : body(only());
        });
    $('footer', dialog).innerHTML = credits(work.sources?.length ? work.sources : creditsOf(work), 'Source:');
    if (!host.ui.showAcquire) $('footer', dialog).insertAdjacentHTML('beforeend', '<p class="quiet">Connect a download source on the server to get books from Find.</p>');
  }
  /** Asks for a book or a part. What the server answers shows where it was asked. */
  function request(control: HTMLElement, refusal: HTMLElement, what: () => Promise<object>, unit?: Unit) {
    refusal.textContent = '';
    return busy(control, async () => {
      const wanted = await what();
      const workId = unit?.workId ?? work.workId;
      const target = workId ? { workId } : { provider: work.provider, externalId: work.externalId };
      try {
        const made = await api<Arrival>('acquire/requests', { ...target, ...wanted, language: LANGUAGE });
        picture(made.workId, work.coverUrl);
        summary.onTheWay = work.onTheWay = true;
        for (const e of work.editions ?? [])
          if ((!e.workId || e.workId === made.workId) && brings(made.span, e.span)) e.onTheWay = true;
        await look().catch(() => {});
        void watch();
      } catch (e) {
        if (!(e instanceof Refused)) throw e;
        // Someone else may have been first. Then the line says so itself.
        await load().catch(() => {});
        const now = unit ? same(unit) : undefined;
        const settled = now ? unitState(now) !== 'missing' : !unit && (work.alreadyOwned || work.onTheWay);
        const place = (refusal.isConnected ? refusal : undefined) ?? rowOf(unit)?.querySelector('.refusal');
        if (place && !settled) place.textContent = e.message;
        return;
      }
      head();
      units();
      settle(unit);
    });
  }
  const same = (unit: Unit) => work.editions?.find(({ span }) => seriesUnit(span) === seriesUnit(unit.span));
  const rowOf = (unit?: Unit) =>
    unit ? parts.querySelector<HTMLElement>(`[data-part="${seriesUnit(unit.span)}"]`) : facts;
  /** The button that was pressed is gone, so what it did is read out instead. */
  function settle(unit?: Unit) {
    const row = rowOf(unit);
    if (!row) return;
    row.tabIndex = -1;
    row.focus({ preventScroll: true });
  }

  function units() {
    const all = groups(),
      now = group();
    if (!work.editions || !now || (alone() && only())) return parts.replaceChildren();
    const { kind, name } = now;
    const { names, parts: runs, opening } = stretches(now.units);
    const latest = runs.length;
    const open = Math.min(at.get(kind) ?? opening, latest);
    at.set(kind, open);
    // The latest ones are what someone who reads along looks for. They come first, newest on top.
    const lines =
      open === latest && latest > 1 ? now.units.slice(-25).reverse() : runs[Math.min(open, latest - 1)];
    const top = parts.querySelector('.pills')?.scrollLeft ?? 0;
    parts.innerHTML = `<section data-kind="${kind}"><header>${
      all.length > 1
        ? `<div class="seg" role="group" aria-label="Show">${all.map((one) => `<button type="button" data-unit="${one.kind}" aria-pressed="${one.kind === kind}">${one.name}</button>`).join('')}</div>`
        : `<h3 class="heading">${name}</h3>`
    }</header>${
      runs.length > 1
        ? `<div class="pills rail" role="group" aria-label="Which ${kind}s to show">${[...names, 'Latest'].map((text, i) => `<button type="button" value="${i}" aria-pressed="${i === open}">${text}</button>`).join('')}</div>`
        : ''
    }<div class="card"><ul class="rows">${lines.map(line).join('')}</ul></div></section>`;
    const rail = parts.querySelector<HTMLElement>('.pills');
    if (rail) {
      rail.scrollLeft = top;
      const chosen = $('[aria-pressed=true]', rail);
      const over = chosen.offsetLeft - rail.offsetLeft;
      if (over < rail.scrollLeft || over + chosen.offsetWidth > rail.scrollLeft + rail.clientWidth)
        rail.scrollLeft = over - 24;
      rail.querySelectorAll('button').forEach((el) => {
        el.onclick = () => {
          at.set(kind, +el.value);
          units();
          parts.querySelector<HTMLElement>(`.pills [value="${el.value}"]`)?.focus({ preventScroll: true });
        };
      });
    }
    parts.querySelectorAll<HTMLButtonElement>('[data-unit]').forEach((el) => {
      el.onclick = () => {
        shownKind = el.dataset.unit as Span['kind'];
        head();
        units();
        followed();
        parts.querySelector<HTMLElement>(`[data-unit=${shownKind}]`)?.focus({ preventScroll: true });
      };
    });
    parts.querySelectorAll<HTMLButtonElement>('[data-ask]').forEach((control) => {
      const unit = now.units.find((u) => seriesUnit(u.span) === control.dataset.ask)!;
      control.onclick = () =>
        request(control, $('.refusal', control.closest('li')!), async () => body(unit), unit);
    });
    parts.querySelectorAll<HTMLButtonElement>('[data-open]').forEach((control) => {
      control.onclick = () => read(host.book(control.dataset.open!)!);
    });
  }
  function line(unit: Unit) {
    const name = seriesUnit(unit.span),
      state = unitState(unit),
      book = ready(unit.span, unit),
      coming = book ? undefined : state === 'coming' ? requestFor(unit.span, unit) : undefined;
    const small = [
      // A collection is listed too, and is not said to be inside itself.
      unit.containedIn &&
        holderName(unit.containedIn) !== name &&
        `In ${label(holderName(unit.containedIn))}`,
      label(ownTitle(unit, work.title)),
      unit.releaseDate && label(released(unit.releaseDate)),
    ]
      .filter(Boolean)
      .join(' · ');
    const pending = needsAttention(coming ?? unit) ? ATTENTION : COMING;
    const control = book
      ? `<button type="button" class="button line small" data-open="${esc(book.editionId)}">Open<span class="sr"> ${name}</span></button>`
      : state !== 'missing'
        ? tag(state === 'owned' ? 'In library' : pending)
        : host.ui.showAcquire
          ? `<button type="button" class="button line small" data-ask="${name}">${manager ? 'Add' : 'Request'}<span class="sr"> ${name}</span></button>`
          : '';
    return `<li class="setting" data-part="${name}"><span><strong>${name}</strong>${small && `<small>${small}</small>`}${coming ? progress(coming) : ''}<small class="refusal" role="status"></small></span>${control}</li>`;
  }

  function followed() {
    const now = work.follow;
    if (!host.ui.showAcquire || now === undefined || (alone() && !now)) return following.replaceChildren();
    const shows = group();
    const kind =
      (now?.unitKind ?? (shows?.kind === 'book' ? undefined : shows?.kind) ?? work.unitKind) || 'volume';
    const explained = (key = now?.policy ?? 'pilot_rolling') =>
      followWords(key, work.formatFamily, !manager, kind);
    following.innerHTML = `<div class="setting"><span><strong>Follow new releases</strong><small>${now?.paused ? 'Paused. Nothing new comes until you resume.' : explained()}</small></span><button type="button" class="switch" role="switch" aria-label="Follow new releases" aria-checked="${!!now}" data-key="${now ? 'stop' : 'follow'}"></button></div>${
      now
        ? `<div class="how">${chooser(
            policiesFor(work.status, now.policy).map(([key, , name]) => [key, name]),
            now.policy,
            'How to follow',
          )}${now.paused ? button('pause', 'Resume', 'text-button') : ''}</div>`
        : ''
    }<p class="refusal" role="status"></p>`;
    /** Each kind of part can be its own work in a catalogue. The one that is shown is followed. */
    const what = {
      workId: shows?.units.find(({ workId }) => workId)?.workId ?? work.workId ?? undefined,
      workKey: work.workKey ?? undefined,
      unitKind: kind as Follow['unitKind'],
    };
    const change = (control: HTMLElement, fn: () => Promise<unknown>) =>
      busy(control, async () => {
        try {
          await fn();
        } catch (e) {
          if (!(e instanceof Refused)) throw e;
          $('.refusal', following).textContent = e.message;
          return;
        }
        // Following can also ask for the first part, so the list below is read again.
        await Promise.all([load(), look()]).catch(() => {});
        void watch();
        following
          .querySelector<HTMLElement>(control.matches('select') ? 'select' : '.switch')
          ?.focus({ preventScroll: true });
      });
    const on = (key: string, fn: () => Promise<unknown>) => {
      const el = following.querySelector<HTMLElement>(`[data-key=${key}]`);
      if (el) el.onclick = () => change(el, fn);
    };
    on('follow', () => follow(what, 'pilot_rolling'));
    on('pause', () => api('acquire/follows/' + now!.id, { paused: !now!.paused }, 'PATCH'));
    on('stop', () => api('acquire/follows/' + now!.id, undefined, 'DELETE'));
    const how = following.querySelector('select');
    if (how)
      how.onchange = () => {
        const policy = how.value as FollowPolicy;
        // Until the server agrees, the list says what holds.
        how.value = now!.policy;
        void change(how, async () => {
          if (policy === 'all_released' && manager && !now!.paused && !(await everything())) return;
          await follow({}, policy, now!);
        });
      };
  }
  function described() {
    if (about.querySelector('.blurb')) return;
    const text = work.description ? words(work.description) : [];
    about.innerHTML = '';
    if (!text.length) return;
    about.innerHTML = `<div class="blurb short">${text.map((p) => `<p>${label(p)}</p>`).join('')}</div>${button('read', 'Read more', 'text-button')}`;
    const blurb = $('.blurb', about);
    const more = $('button', about);
    more.hidden = blurb.scrollHeight <= blurb.clientHeight + 2;
    if (more.hidden) blurb.classList.remove('short');
    more.onclick = () => {
      const short = blurb.classList.toggle('short');
      more.textContent = short ? 'Read more' : 'Read less';
    };
  }
  async function load() {
    const latest = await api<Details>('discover/work/' + encodeURIComponent(keyOf(summary)));
    if (latest.partial) {
      if (!latest.creators.length) latest.creators = work.creators;
      latest.firstYear ??= work.firstYear;
      latest.description ??= work.description;
      if (!latest.coverUrl) {
        latest.coverUrl = work.coverUrl;
        latest.coverPresent = work.coverPresent;
      }
    }
    const redrawn = latest.coverUrl && latest.coverUrl !== work.coverUrl;
    for (const unit of latest.editions ?? []) {
      const { unitKind, unitStart, unitEnd } = unit;
      if (unitKind && unitStart != null && unitEnd != null)
        unit.span = { kind: unitKind, start: unitStart, end: unitEnd };
    }
    work = latest;
    if (redrawn) $('.bookplate .cover', dialog).outerHTML = art(latest);
    // What is asked for or followed from here keeps this cover while it is on its way.
    if (latest.onTheWay || latest.follow) picture(latest.workId, latest.coverUrl);
    // The cover behind the sheet says the same as the sheet.
    Object.assign(summary, {
      workId: latest.workId,
      alreadyOwned: latest.alreadyOwned,
      onTheWay: latest.onTheWay,
      latestUnit: latest.latestUnit,
      unitCount: latest.unitCount,
    });
    if (!dialog.isConnected) return;
    head();
    described();
    dialog.querySelector('.partial')?.remove();
    if (latest.partial)
      about.insertAdjacentHTML('afterend', '<p class="partial" role="status">Some details could not be loaded.</p>');
    followed();
    units();
  }
  let loading: Promise<void>;
  async function start() {
    const lines = '<i></i>'.repeat(4);
    if (alone()) {
      parts.innerHTML = '';
      about.innerHTML = `<div class="lines waiting" aria-hidden="true">${lines}</div>`;
    } else
      parts.innerHTML = `<p class="sr" role="status">Loading</p><div class="card waiting" aria-hidden="true">${lines}</div>`;
    try {
      await (loading = load());
    } catch (e) {
      if (!dialog.isConnected) return;
      described();
      parts.innerHTML = `<div class="trouble" role="status"><p>${esc(e instanceof Refused ? e.message : 'Could not load everything about this.')}</p>${button('again', 'Try again', 'button line small')}</div>`;
      bind(parts, 'again', start);
    }
  }
  // Something arrived while the sheet is open. What someone is pressing stays as it is.
  function heard() {
    if (dialog.querySelector('[aria-busy=true], select:focus')) return;
    void load().catch(() => {});
  }
  addEventListener('arrivals', heard);
  head();
  void start();
}
