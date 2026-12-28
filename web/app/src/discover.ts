// Finding what is not on the shelf yet, and the sheet about one title. Only loaded where the server
// can look for books.
import {
  answers,
  arrivals,
  everything,
  follow,
  look,
  picture,
  watch,
  type Follow,
  type Host,
} from './arrivals';
import { Refused, api } from './network';
import {
  FAMILIES,
  POLICIES,
  brings,
  creditsOf,
  followWords,
  onShelf,
  ownTitle,
  paragraphs,
  partsOf,
  ranked,
  stretches,
  unitName,
  workFacts,
  type Arrival,
  type Family,
  type Span,
  type Unit,
  type Work,
} from './rules';
import { $, bind, busy, button, chooser, coverOf, esc, icon, label, sheetDialog } from './ui';

type Details = Work & {
  description?: string | null;
  editions: Unit[];
  follow: Follow | null;
};
const FILTERS: [Family | '', string][] = [
  ['', 'All'],
  ['book', 'Books'],
  ['manga', 'Manga'],
  ['webtoon', 'Webtoons'],
  ['comic', 'Comics'],
];
const COLLECTIVE = { volume: 'Volumes', issue: 'Issues', chapter: 'Chapters', book: 'Books' };
const SCREENFUL = 24;

const tags = (work: Pick<Work, 'alreadyOwned' | 'onTheWay'>) =>
  (work.alreadyOwned ? '<b class="tag">In library</b>' : '') +
  (work.onTheWay ? '<b class="tag">On the way</b>' : '');
/** The catalogues ask to be named wherever their records are shown. */
const credits = (work: Work, before: string) => {
  const links = creditsOf(work).map(
    ({ name, url }) => `<a href="${esc(url)}" target="_blank" rel="noopener noreferrer">${label(name)}</a>`,
  );
  return links.length ? `<p class="credits">${before} ${links.join('<i>,</i> ')}</p>` : '';
};
const art = (work: Work) =>
  coverOf(work.formatFamily, work.title, work.coverUrl, 'referrerpolicy="no-referrer" loading="lazy"');
/** A cover that does not arrive, or is only a dot in the place of one, becomes cloth. */
function mend(root: HTMLElement, titled: (el: Element) => Work | undefined) {
  const check = (e: Event) => {
    const img = e.target as HTMLImageElement;
    if (img.tagName !== 'IMG' || (e.type === 'load' && img.naturalWidth > 9)) return;
    const work = titled(img);
    if (work) img.closest('.cover')!.outerHTML = coverOf(work.formatFamily, work.title);
  };
  root.addEventListener('error', check, true);
  root.addEventListener('load', check, true);
}

/** The last answer stays while someone looks at a title, reads something or changes the tab. */
let held: { query: string; format: Family | ''; works: Work[] } | undefined;
let filter: Family | '' = '';
let shown = SCREENFUL;
let generation = 0;
addEventListener('locked', () => (held = undefined));

export function find(root: HTMLElement, host: Host, query?: string) {
  const asks = host.ui.showAcquire;
  if (query !== undefined) filter = '';
  root.innerHTML = `<form class="finder" role="search"><label class="search">${icon('search')}<input type="search" name="q" maxlength="100" autocomplete="off" enterkeyhint="search" placeholder="Title or author" aria-label="Find books"></label><button class="button">Search</button></form>
<div class="filters">${FILTERS.map(([value, name]) => `<button type="button" value="${value}" aria-pressed="${value === filter}">${name}</button>`).join('')}</div><div id="found"></div>`;
  const form = $<HTMLFormElement>('form', root),
    input = $<HTMLInputElement>('input', root),
    box = $('#found', root);
  const works = () => held?.works.filter((w) => !filter || w.formatFamily === filter) ?? [];
  mend(box, (el) => works()[Number(el.closest('li')?.dataset.i ?? -1)]);

  function idle() {
    box.ariaBusy = 'false';
    box.innerHTML = `<section class="empty"><div class="gaps" aria-hidden="true"><i></i><i></i><i></i></div><h2 class="heading">What would you like to read?</h2><p>${asks ? (answers(host.account) ? 'What you add arrives on your shelf.' : 'What you request arrives on your shelf.') : 'Search for a book, manga, webtoon or comic.'}</p>${asks ? button('requests', 'Requests &amp; following', 'button line') : ''}</section>`;
    bind(box, 'requests', host.requests);
  }
  function said(title: string, words: string, again = false) {
    box.ariaBusy = 'false';
    box.innerHTML = `<section class="empty" role="status"><h2 class="heading">${title}</h2><p>${esc(words)}</p>${again ? button('again', 'Try again', 'button line') : ''}</section>`;
    bind(box, 'again', () => search(held!.query, filter));
  }
  function fill() {
    const list = works();
    if (!list.length) return said('Nothing found', 'Check the spelling, or try the name of the author.');
    box.ariaBusy = 'false';
    box.innerHTML = `<p class="sr" role="status">${list.length} found</p><ul class="found">${list
      .slice(0, shown)
      .map(
        (work, i) =>
          `<li data-i="${i}">${art(work)}<div><h3><button type="button" value="${i}">${label(work.title)}</button></h3>${work.creators.length ? `<p class="quiet by">${label(work.creators.join(', '))}</p>` : ''}<p class="quiet num">${workFacts(work).map(label).join(' · ')}</p>${work.alreadyOwned || work.onTheWay ? `<p class="tags">${tags(work)}</p>` : ''}${credits(work, 'From')}</div></li>`,
      )
      .join('')}</ul>${list.length > shown ? button('more', 'Show more', 'button line more') : ''}`;
    box.querySelectorAll<HTMLButtonElement>('h3 button').forEach((el) => {
      el.onclick = () => {
        const work = list[+el.value];
        details(work, host, () => {
          // What was asked for in the sheet shows on its line, and the line keeps its place.
          if (el.isConnected) fill();
          box.querySelector<HTMLElement>(`h3 button[value="${el.value}"]`)?.focus({ preventScroll: true });
        });
      };
    });
    bind(box, 'more', () => {
      const next = shown;
      shown += SCREENFUL;
      fill();
      box.querySelector<HTMLElement>(`h3 button[value="${next}"]`)?.focus();
    });
  }
  async function search(query: string, format: Family | '') {
    const token = ++generation;
    held = { query, format, works: [] };
    shown = SCREENFUL;
    box.ariaBusy = 'true';
    box.innerHTML = `<p class="sr" role="status">Searching</p><ul class="found waiting" aria-hidden="true">${'<li><span class="cover"><i></i></span><div><i></i><i></i><i></i></div></li>'.repeat(6)}</ul>`;
    try {
      const reply = await api<{ works: Work[] }>(
        'discover?' + new URLSearchParams({ q: query, ...(format && { format }) }),
      );
      if (token !== generation) return;
      held.works = ranked(reply.works, query);
      if (box.isConnected) fill();
    } catch (e) {
      if (token !== generation) return;
      if (!box.isConnected) held = undefined;
      else if (e instanceof Refused) said('Could not search', e.message, true);
      else said('Could not search', 'Check your connection and try again.', true);
    }
  }
  form.onsubmit = (e) => {
    e.preventDefault();
    const words = input.value.trim();
    // The same question twice asks the catalogues for nothing new.
    if (!words || (box.ariaBusy === 'true' && held?.query === words)) return input.focus();
    if (matchMedia('(hover: none)').matches) input.blur();
    void search(words, filter);
  };
  input.oninput = () => {
    if (input.value.trim()) return;
    generation++;
    held = undefined;
    idle();
  };
  $('.filters', root).onclick = (e) => {
    const control = (e.target as Element).closest('button');
    if (!control) return;
    filter = control.value as typeof filter;
    root.querySelectorAll('.filters button').forEach((el) => (el.ariaPressed = String(el === control)));
    shown = SCREENFUL;
    if (!held) return;
    // An answer for every format holds this one's too. If it holds none, that format is asked alone.
    if ((!held.format && works().length) || held.format === filter) fill();
    else void search(held.query, filter);
  };
  if (query) {
    input.value = query;
    void search(query, filter);
  } else if (held) {
    input.value = held.query;
    if (held.works.length) fill();
    else void search(held.query, filter);
  } else {
    idle();
    if (matchMedia('(hover: hover)').matches) input.focus();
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
  const manager = answers(host.account),
    series = summary.formatFamily !== 'book',
    path = `discover/work/${summary.provider}/${encodeURIComponent(summary.externalId)}`;
  const dialog = sheetDialog(
    summary.title,
    `<div class="bookplate">${art(summary)}<div class="facts"></div></div><div id="about"></div><section id="follow"></section><div id="parts"></div><footer></footer>`,
    () => {
      removeEventListener('arrivals', heard);
      closed();
    },
  );
  dialog.classList.add('work');
  mend(dialog, () => work);
  let work: Work & Partial<Details> = summary;
  /** Which stretch of a long series is open, for each kind of part. */
  const at = new Map<string, number>();
  const facts = $('.facts', dialog),
    about = $('#about', dialog),
    parts = $('#parts', dialog),
    following = $('#follow', dialog);
  const ready = (span: Span) => {
    const found = arrivals.find(
      (r) => r.workId === work.workId && r.editionId && unitName(r.span) === unitName(span),
    );
    return found && host.book(found.editionId!);
  };
  const read = (id: string) => {
    dialog.close();
    void host.open(host.book(id)!);
  };

  function head() {
    const own = series
      ? undefined
      : (ready({ kind: 'book', start: 1, end: 1 }) ?? onShelf(work, host.books()));
    const wanted = !series && host.ui.showAcquire && !work.alreadyOwned && !work.onTheWay;
    facts.innerHTML = `${work.creators.length ? `<p class="by">${label(work.creators.join(', '))}</p>` : ''}<p class="quiet num">${workFacts(work).map(label).join('<br>')}</p>${work.alreadyOwned || work.onTheWay ? `<p class="tags">${tags(work)}</p>` : ''}<div class="act">${
      own && work.alreadyOwned
        ? button('open', 'Open', 'button')
        : wanted
          ? button('ask', manager ? 'Add to library' : 'Request book', 'button')
          : work.onTheWay && host.ui.showAcquire
            ? button('status', 'See requests', 'text-button')
            : ''
    }</div><p class="refusal" role="status"></p>`;
    bind(facts, 'open', () => read(own!.editionId));
    bind(facts, 'status', () => {
      dialog.close();
      return host.requests();
    });
    const ask = facts.querySelector<HTMLElement>('[data-key=ask]');
    if (ask) ask.onclick = () => request(ask, $('.refusal', facts), {});
    $('footer', dialog).innerHTML = credits(work, 'Source:');
  }
  /** Asks for a book or a part. What the server answers shows where it was asked. */
  function request(control: HTMLElement, refusal: HTMLElement, body: object, unit?: Unit) {
    refusal.textContent = '';
    return busy(control, async () => {
      const target = work.workId
        ? { workId: work.workId }
        : { provider: work.provider, externalId: work.externalId };
      try {
        const made = await api<Arrival>('acquire/requests', { ...target, ...body });
        picture(made.workId, work.coverUrl);
        summary.onTheWay = work.onTheWay = true;
        for (const e of work.editions ?? []) if (brings(made.span, e.span)) e.onTheWay = true;
        await look().catch(() => {});
        void watch();
      } catch (e) {
        if (!(e instanceof Refused)) throw e;
        // Someone else may have been first. Then the line says so itself.
        await load().catch(() => {});
        const now = unit ? same(unit) : work;
        const place = rowOf(unit)?.querySelector('.refusal');
        if (place && !now?.alreadyOwned && !now?.onTheWay) place.textContent = e.message;
        return;
      }
      head();
      units();
      settle(unit);
    });
  }
  const same = (unit: Unit) => work.editions?.find(({ span }) => unitName(span) === unitName(unit.span));
  const rowOf = (unit?: Unit) =>
    unit ? parts.querySelector<HTMLElement>(`[data-part="${unitName(unit.span)}"]`) : facts;
  /** The button that was pressed is gone, so what it did is read out instead. */
  function settle(unit?: Unit) {
    const row = rowOf(unit);
    if (!row) return;
    row.tabIndex = -1;
    row.focus({ preventScroll: true });
  }

  function units() {
    if (!series || !work.editions) return;
    const groups = partsOf(work.editions);
    parts.innerHTML = groups
      .map((group) => {
        const { kind } = group[0].span;
        const { names, parts, opening } = stretches(group);
        const open = at.get(kind) ?? opening;
        at.set(kind, open);
        return `<section data-kind="${kind}"><header><h3 class="heading">${COLLECTIVE[kind]}</h3>${
          parts.length > 1
            ? chooser(
                names.map((name, i) => [String(i), name]),
                String(open),
                `Which ${COLLECTIVE[kind].toLowerCase()} to show`,
              )
            : ''
        }</header><div class="card"><ul class="rows">${parts[open].map(line).join('')}</ul>${parts[open + 1] ? `<footer>${button('next', `Next: ${names[open + 1]}`)}</footer>` : ''}</div></section>`;
      })
      .join('');
    parts.querySelectorAll<HTMLElement>('section').forEach((el, i) => {
      const { kind } = groups[i][0].span;
      const turn = (to: number) => {
        at.set(kind, to);
        units();
        const now = $(`[data-kind=${kind}]`, parts);
        now.scrollIntoView({ block: 'start' });
        now.querySelector<HTMLElement>('select')?.focus({ preventScroll: true });
      };
      const select = el.querySelector('select');
      if (select) select.onchange = () => turn(+select.value);
      bind(el, 'next', () => turn(at.get(kind)! + 1));
      el.querySelectorAll<HTMLButtonElement>('[data-ask]').forEach((control) => {
        const unit = groups[i].find((u) => unitName(u.span) === control.dataset.ask)!;
        control.onclick = () =>
          request(
            control,
            $('.refusal', control.closest('li')!),
            unit.editionId ? { editionId: unit.editionId } : { span: unit.span },
            unit,
          );
      });
      el.querySelectorAll<HTMLButtonElement>('[data-open]').forEach((control) => {
        control.onclick = () => read(control.dataset.open!);
      });
    });
  }
  function line(unit: Unit) {
    const name = unitName(unit.span),
      book = unit.alreadyOwned && ready(unit.span);
    const small = [label(ownTitle(unit, work.title)), unit.releaseDate && label(released(unit.releaseDate))]
      .filter(Boolean)
      .join(' · ');
    const control = book
      ? `<button type="button" class="button line small" data-open="${esc(book.editionId)}">Open<span class="sr"> ${name}</span></button>`
      : unit.alreadyOwned || unit.onTheWay
        ? tags({ alreadyOwned: unit.alreadyOwned, onTheWay: !unit.alreadyOwned })
        : host.ui.showAcquire
          ? `<button type="button" class="button line small" data-ask="${name}">${manager ? 'Add' : 'Request'}<span class="sr"> ${name}</span></button>`
          : '';
    return `<li class="setting" data-part="${name}"><span><strong>${name}</strong>${small && `<small>${small}</small>`}<small class="refusal" role="status"></small></span>${control}</li>`;
  }

  function followed() {
    if (!series || !host.ui.showAcquire || work.follow === undefined) return;
    const now = work.follow;
    const kinds = new Set(work.editions?.map((edition) => edition.span.kind));
    const unit = work.unitKind ?? (kinds.size === 1 ? work.editions?.[0].span.kind : undefined);
    const explained = (key = now?.policy ?? 'pilot_rolling') => followWords(key, work.formatFamily, !manager, unit);
    following.innerHTML = now
      ? `<div class="kept"><p><strong>${now.paused ? 'Paused' : 'Following'}</strong></p>${button('pause', now.paused ? 'Resume' : 'Pause')}${button('stop', 'Unfollow')}</div><div class="seg" role="group" aria-label="How to follow">${POLICIES.map(([key, name]) => `<button type="button" value="${key}" aria-pressed="${key === now.policy}">${name}</button>`).join('')}</div><p class="quiet">${now.paused ? 'Nothing new comes until you resume.' : explained()}</p><p class="refusal" role="status"></p>`
      : `${button('follow', 'Follow series', 'button')}<p class="quiet">${explained()}</p><p class="refusal" role="status"></p>`;
    const change = (control: HTMLElement, fn: () => Promise<unknown>) =>
      busy(control, async () => {
        const { key } = control.dataset;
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
          .querySelector<HTMLElement>(
            key === 'pause' ? '[data-key=pause]' : '[aria-pressed=true], [data-key=follow]',
          )
          ?.focus({ preventScroll: true });
      });
    const on = (key: string, fn: () => Promise<unknown>) => {
      const el = following.querySelector<HTMLElement>(`[data-key=${key}]`);
      if (el) el.onclick = () => change(el, fn);
    };
    on('follow', () => follow(work.workId!, 'pilot_rolling'));
    on('pause', () => api('acquire/follows/' + now!.id, { paused: !now!.paused }, 'PATCH'));
    on('stop', () => api('acquire/follows/' + now!.id, undefined, 'DELETE'));
    following.querySelectorAll<HTMLButtonElement>('.seg button').forEach((el) => {
      const [policy] = POLICIES.find(([key]) => key === el.value)!;
      el.onclick = () =>
        policy !== now!.policy &&
        change(el, async () => {
          if (policy === 'all_released' && manager && !now!.paused && !(await everything())) return;
          await follow(work.workId!, policy, now!);
        });
    });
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
    const latest = await api<Details>(path);
    work = latest;
    // What is asked for or followed from here keeps this cover while it is on its way.
    if (latest.onTheWay || latest.follow) picture(latest.workId, latest.coverUrl);
    // The line behind the sheet says the same as the sheet.
    Object.assign(summary, {
      alreadyOwned: latest.alreadyOwned,
      onTheWay: latest.onTheWay,
      latestUnit: latest.latestUnit,
      unitCount: latest.unitCount,
    });
    if (!dialog.isConnected) return;
    head();
    described();
    followed();
    units();
  }
  async function start() {
    const lines = '<i></i>'.repeat(4);
    if (series)
      parts.innerHTML = `<p class="sr" role="status">Loading</p><div class="card waiting" aria-hidden="true">${lines}</div>`;
    else {
      parts.innerHTML = '';
      about.innerHTML = `<div class="lines waiting" aria-hidden="true">${lines}</div>`;
    }
    try {
      await load();
    } catch (e) {
      if (!dialog.isConnected) return;
      about.innerHTML = '';
      parts.innerHTML = `<div class="trouble" role="status"><p>${esc(e instanceof Refused ? e.message : 'Could not load everything about this.')}</p>${button('again', 'Try again', 'button line small')}</div>`;
      bind(parts, 'again', start);
    }
  }
  // Something arrived while the sheet is open. What someone is pressing stays as it is.
  function heard() {
    if (!work.workId || dialog.querySelector('[aria-busy=true], select:focus')) return;
    void load().catch(() => {});
  }
  addEventListener('arrivals', heard);
  head();
  void start();
}
