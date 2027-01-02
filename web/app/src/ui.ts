import { ICONS } from './icons.ts';
import type { ReaderTheme } from '../../../packages/core/interaction-contract.ts';
export const $ = <T extends HTMLElement = HTMLElement>(selector: string, root: ParentNode = document) =>
  root.querySelector<T>(selector)!;
/** For an element that may not be there. */
export const maybe = <T extends HTMLElement = HTMLElement>(selector: string) =>
  document.querySelector<T>(selector);
/** Marks that only the shelf and its sheets need. */
const MORE: Record<string, string> = {
  sort: '<path d="M7 5v14M3.500 15.500 7 19l3.500-3.500M13 6.500h7.500M13 12h5.500M13 17.500h3.500"/>',
  filter: '<path d="M4 7h16M7 12h10M10 17h4"/>',
  done: '<circle cx="12" cy="12" r="8.500"/><path d="m8.300 12.300 2.500 2.500 5-5.300"/>',
  unread: '<circle cx="12" cy="12" r="8.500"/><path d="M12 7.500V12l3 2"/>',
  hide: '<path d="M4 4l16 16M9.500 5.400A9.500 9.500 0 0 1 12 5c5 0 8 4.300 9 7a13 13 0 0 1-2.600 3.900M6.300 7.200A13 13 0 0 0 3 12c1 2.700 4 7 9 7a9.400 9.400 0 0 0 4.500-1.200M10 10.200a2.700 2.700 0 0 0 3.800 3.800"/>',
  show: '<path d="M3 12c1-2.700 4-7 9-7s8 4.300 9 7c-1 2.700-4 7-9 7s-8-4.300-9-7z"/><circle cx="12" cy="12" r="2.700"/>',
  swap: '<path d="M4 8.500h14M14.500 5 18 8.500 14.500 12M20 15.500H6M9.500 12 6 15.500 9.500 19"/>',
};
export const icon = (key: string) =>
  `<svg class="icon" viewBox="0 0 24 24" aria-hidden="true">${ICONS[key] ?? MORE[key]}</svg>`;
export function esc(value: unknown) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => '&#' + c.charCodeAt(0) + ';');
}
/** Words that belong to a book or a person, shown exactly as they are. */
export const label = (value: unknown) => esc(value);
export const UNSAVED =
  'This browser could not keep the file. It stays open until you close or reload this page.';
/** What was said last no longer holds. */
export const unsay = () => document.querySelector('.notice')?.remove();
/** One line about what just happened, and one thing to do about it when there is one. */
export function notice(message = 'That did not work.', next?: { name: string; run: () => unknown }) {
  unsay();
  const box = document.createElement('div');
  box.className = 'notice sheet';
  box.role = 'status';
  box.innerHTML = `<span>${esc(message)}</span>${next ? `<button type="button">${esc(next.name)}</button>` : ''}`;
  if (next)
    $('button', box).onclick = () => {
      box.remove();
      void next.run();
    };
  // A sheet covers the page and makes everything behind it out of reach.
  ([...document.querySelectorAll<HTMLElement>('dialog[open]')].at(-1) ?? document.body).append(box);
  setTimeout(() => box.remove(), next ? 8000 : 4200);
}
/** The letter a binder would stamp on a small spine: the first of the title, past "The" and "A". */
const initial = (title: string) =>
  (title.replace(/^(?:the|an?)\s+/i, '').match(/[\p{L}\p{N}]/u)?.[0] ?? '').toUpperCase();
/** A cover, or cloth with the title on it. Where that is too small for words, the cloth has one letter. */
export const coverOf = (
  format: string,
  title: string,
  src?: string | null,
  attributes = '',
  by?: string | null,
) =>
  `<span class="cover" data-format="${format}">${src ? `<img src="${esc(src)}" alt="" ${attributes}>` : `<span class="cloth" data-initial="${esc(initial(title))}"><span><b>${label(title)}</b></span>${by ? `<small>${label(by)}</small>` : ''}</span>`}</span>`;
const OVERLAP = 420;
/** Puts a new cover where another was. The old one goes away over it, so there is never a gap. */
function giveWay(old: Element, next: Element) {
  const was = old.firstElementChild;
  if (!was || was.outerHTML === next.firstElementChild?.outerHTML) return next.replaceWith(old);
  // A printed jacket goes as plain paper. Its words would only be read twice.
  if (was.matches('.cloth')) {
    was.replaceChildren();
    was.removeAttribute('data-initial');
  }
  was.classList.add('was');
  next.append(was);
  setTimeout(() => was.remove(), OVERLAP);
}
const made = (html: string) => {
  const holder = document.createElement('template');
  holder.innerHTML = html;
  return holder.content.firstElementChild as HTMLElement;
};
/** Draws one cover again. */
export function recover(old: Element, html: string) {
  const next = made(html);
  old.replaceWith(next);
  giveWay(old, next);
}
export type Card = {
  key: string;
  html: string;
  /** The card that stood for the same thing before, under another name. */
  from?: string;
};
const drawn = new WeakMap<Element, string>();
/**
 * Brings a list of cards up to date. A card that says the same stays as it is. One that changed keeps
 * its cover, or lets the old one fade over the new.
 */
export function deal(list: HTMLElement, cards: Card[]) {
  const before = new Map([...list.children].map((li) => [(li as HTMLElement).dataset.card, li]));
  cards.forEach(({ key, html, from }, i) => {
    const old = before.get(key) ?? before.get(from);
    let li = old;
    if (!li || drawn.get(li) !== html) {
      li = made(html);
      (li as HTMLElement).dataset.card = key;
      drawn.set(li, html);
      const cover = old?.querySelector('.cover'),
        next = li.querySelector('.cover');
      const veil = old?.querySelector<HTMLElement>('.veil');
      old?.replaceWith(li);
      if (cover && next) giveWay(cover, next);
      // The last of the veil is drawn away from a cover that is all here now.
      if (veil && !li.querySelector('.veil')) {
        li.querySelector('.pile')?.append(veil);
        veil.replaceChildren();
        veil.role = 'presentation';
        requestAnimationFrame(() => veil.style.setProperty('--at', '1'));
        setTimeout(() => veil.remove(), 1000);
      }
    }
    for (const name of [key, from]) if (before.get(name) === old) before.delete(name);
    if (list.children[i] !== li) list.insertBefore(li, list.children[i] ?? null);
  });
  before.forEach((li) => li.remove());
}
/** How far something is. Without a number the bar only says that something happens. */
export const meter = (at: number | undefined, name: string) =>
  `<span class="meter" role="progressbar" aria-label="${esc(name)}" aria-valuemin="0" aria-valuemax="100" ${at === undefined ? '' : `aria-valuenow="${at}" style="--at:${at / 100}"`}><i></i></span>`;
/** One field for looking something up. It answers while someone types, so it has nothing to press. */
export const searchField = (hint: string, name: string, attributes = '') =>
  `<div class="search">${icon('search')}<input type="search" placeholder="${hint}" aria-label="${name}" autocomplete="off" autocapitalize="off" spellcheck="false" ${attributes}><kbd aria-hidden="true">/</kbd><button type="button" class="clear" aria-label="Clear search" hidden>${icon('close')}</button></div>`;
/** Brings the field to life. `typed` hears every change, and `enter` that someone is done. */
export function searching(root: HTMLElement, typed: (words: string) => void, enter?: () => void) {
  const box = $('.search', root),
    input = $<HTMLInputElement>('input', box),
    clear = $<HTMLButtonElement>('.clear', box);
  listenForSlash();
  const mark = () => (clear.hidden = !input.value);
  input.oninput = (e) => {
    mark();
    // Letters that are still being put together are not a word yet.
    if (!(e as InputEvent).isComposing) typed(input.value);
  };
  input.addEventListener('compositionend', () => typed(input.value));
  input.onkeydown = (e) => {
    if (e.key === 'Enter' && !e.isComposing) {
      e.preventDefault();
      if (matchMedia('(hover: none)').matches) input.blur();
      enter?.();
    } else if (e.key === 'Escape' && input.value) clear.click();
  };
  clear.onclick = () => {
    input.value = '';
    mark();
    typed('');
    input.focus();
  };
  box.onclick = (e) => {
    if (!(e.target as Element).closest('button')) input.focus();
  };
  return {
    input,
    set(words: string) {
      input.value = words;
      mark();
    },
  };
}
/** The slash key goes to the field, from anywhere on the page that is not a field itself. */
let slash = false;
function listenForSlash() {
  if (slash) return;
  slash = true;
  document.addEventListener('keydown', (e) => {
    const typing = (e.target as Element).closest?.('input, textarea, select, [contenteditable]');
    if (e.key !== '/' || e.metaKey || e.ctrlKey || e.altKey || typing) return;
    const input = maybe<HTMLInputElement>('.shell .search input');
    if (!input || document.querySelector('dialog[open]')) return;
    e.preventDefault();
    input.select();
  });
}
export const button = (key: string, text: string, look = 'text') =>
  `<button type="button" class="${look}" data-key="${key}">${text}</button>`;
/** One line of a card, pressed as a whole. `go` opens another screen, the rest happen here. */
export const link = (key: string, mark: string, name: string, detail = '', go = true) =>
  `<li><button type="button" class="setting" data-key="${key}">${icon(mark)}<span><strong>${name}</strong>${detail && `<small>${detail}</small>`}</span>${go ? icon('forward') : ''}</button></li>`;
export const list = (rows: string, id = '') => `<ul class="rows" ${id && `id="${id}"`}>${rows}</ul>`;
export function bind(root: HTMLElement, key: string, fn: () => unknown) {
  const el = $('[data-key="' + key + '"]', root);
  if (el) el.onclick = action(fn);
}
/** A native list of choices, drawn like the rest of the page. */
export const chooser = (options: string[][], value: string, name: string, id = '') =>
  `<span class="choose"><select ${id && `id="${id}"`} aria-label="${name}">${options.map(([key, text]) => `<option value="${key}" ${key === value ? 'selected' : ''}>${text}</option>`).join('')}</select>${icon('down')}</span>`;
// Each visible sheet owns one browser entry. A native close event arrives asynchronously,
// so finish any pending traversal before opening a book or pushing a replacement sheet.
const layers = new Set<() => void>();
let travelling: Promise<void> | undefined;
let arrived: (() => void) | undefined;

function alignSheets(): Promise<void> {
  if (travelling) return travelling;
  const depth = history.state?.sheetDepth ?? 0;
  if (depth > layers.size) {
    travelling = new Promise((resolve) => {
      arrived = resolve;
    });
    history.go(layers.size - depth);
    return travelling;
  }
  for (let i = depth + 1; i <= layers.size; i++) history.pushState({ ...history.state, sheetDepth: i }, '');
  return Promise.resolve();
}

if (typeof window !== 'undefined')
  window.addEventListener(
    'popstate',
    (event) => {
      if (arrived) {
        event.stopImmediatePropagation();
        const done = arrived;
        arrived = travelling = undefined;
        void alignSheets().then(done);
        return;
      }
      if (!layers.size) return;
      event.stopImmediatePropagation();
      while (layers.size > (history.state?.sheetDepth ?? 0)) {
        const dismiss = [...layers].at(-1)!;
        layers.delete(dismiss);
        dismiss();
      }
    },
    { capture: true },
  );

export function sheetHistory(dismiss: () => void) {
  layers.add(dismiss);
  void alignSheets();
  return () => {
    if (layers.delete(dismiss)) void alignSheets();
  };
}

export function closeSheets() {
  for (const dismiss of [...layers].reverse()) {
    layers.delete(dismiss);
    dismiss();
  }
  return alignSheets();
}

export function sheetDialog(title: string, html: string, closed = () => {}) {
  const dialog = document.createElement('dialog');
  dialog.className = 'sheet';
  dialog.ariaLabel = title;
  dialog.innerHTML = `<header><h2 class="heading" tabindex="-1" autofocus>${esc(title)}</h2><button type="button" class="icon-button" aria-label="Close">${icon('close')}</button></header>${html}`;
  $('header button', dialog).onclick = () => dialog.close();
  // The dim page around it closes it too.
  dialog.onclick = (e) => {
    if (e.target === dialog) dialog.close();
  };
  const release = sheetHistory(() => dialog.close());
  dialog.onclose = () => {
    release();
    const said = dialog.querySelector('.notice');
    dialog.remove();
    if (said) document.body.append(said);
    closed();
  };
  document.body.append(dialog);
  dialog.showModal();
  return dialog;
}
/** Asks before something that cannot be taken back. Closing it any other way means no. */
export function confirmed(title: string, words: string, yes: string) {
  return new Promise<boolean>((resolve) => {
    let sure = false;
    const dialog = sheetDialog(
      title,
      `<p>${esc(words)}</p><div class="choices"><button type="button" class="button">${esc(yes)}</button><button type="button" class="button line">Cancel</button></div>`,
      () => resolve(sure),
    );
    const [go, stay] = dialog.querySelectorAll<HTMLButtonElement>('.choices button');
    go.onclick = () => {
      sure = true;
      dialog.close();
    };
    stay.onclick = () => dialog.close();
    stay.focus();
  });
}
export const theme = () => document.documentElement.dataset.theme as ReaderTheme;
export function paint(name: string) {
  if (theme() === name) return;
  document.documentElement.dataset.theme = name;
  for (const button of document.querySelectorAll<HTMLButtonElement>('.swatches button'))
    button.ariaPressed = String(button.value === name);
  $('meta[name=theme-color]').setAttribute(
    'content',
    getComputedStyle(document.documentElement).getPropertyValue('--page').trim(),
  );
  window.dispatchEvent(new Event('themechange'));
}
export const edge = (at: number, rtl: boolean) =>
  `<span class="edge" dir="${rtl ? 'rtl' : 'ltr'}" style="--at:${at}"><i></i><b></b></span>`;
/** What the server said when it would not do something. Told by its name, so drawing needs no network. */
const refusal = (e: unknown) => (e instanceof Error && e.name === 'Refused' ? e.message : undefined);
/** Runs what a control does, once at a time. If it fails, that is said. */
export async function busy(el: HTMLElement, fn: () => unknown) {
  if (el.ariaBusy === 'true') return;
  el.ariaBusy = 'true';
  try {
    await fn();
  } catch (e) {
    if (el.isConnected) notice(refusal(e));
  } finally {
    el.ariaBusy = 'false';
  }
}
export const action = (fn: () => unknown) => (event: Event) => {
  event.preventDefault();
  return busy(event.currentTarget as HTMLElement, fn);
};
/** One line of a card: what it is, and what can be done about it. */
export const row = (mark: string, name: string, detail = '', control = '') =>
  `<li class="setting">${mark && icon(mark)}<span><strong>${label(name)}</strong>${detail && `<small>${label(detail)}</small>`}</span>${control}</li>`;
export async function copied(control: HTMLElement, value: string) {
  await navigator.clipboard.writeText(value);
  control.textContent = 'Copied';
}
export function copy(root: HTMLElement, name: string, value: string) {
  const box = document.createElement('div');
  box.className = 'copy';
  box.innerHTML = `<span><small>${name}</small><b>${label(value)}</b></span><button type="button" class="button line small">Copy<span class="sr"> ${name.toLowerCase()}</span></button>`;
  const control = $('button', box);
  control.onclick = action(() => copied(control, value));
  root.append(box);
}
