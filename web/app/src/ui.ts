import { ICONS } from './icons.ts';
import type { ReaderTheme } from '../../../packages/core/interaction-contract.ts';
export const $ = <T extends HTMLElement = HTMLElement>(selector: string, root: ParentNode = document) =>
  root.querySelector<T>(selector)!;
/** For an element that may not be there. */
export const maybe = <T extends HTMLElement = HTMLElement>(selector: string) =>
  document.querySelector<T>(selector);
export const icon = (key: string) =>
  `<svg class="icon" viewBox="0 0 24 24" aria-hidden="true">${ICONS[key]}</svg>`;
export function esc(value: unknown) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => '&#' + c.charCodeAt(0) + ';');
}
/** Words that belong to a book or a person, shown exactly as they are. */
export const label = (value: unknown) => esc(value);
export const UNSAVED =
  'This browser could not keep the file. It stays open until you close or reload this page.';
/** What was said last no longer holds. */
export const unsay = () => document.querySelector('.notice')?.remove();
export function notice(message = 'That did not work.') {
  unsay();
  const box = document.createElement('p');
  box.className = 'notice sheet';
  box.role = 'status';
  box.textContent = message;
  document.body.append(box);
  setTimeout(() => box.remove(), 4200);
}
/** The letter a binder would stamp on a small spine: the first of the title, past "The" and "A". */
const initial = (title: string) =>
  (title.replace(/^(?:the|an?)\s+/i, '').match(/[\p{L}\p{N}]/u)?.[0] ?? '').toUpperCase();
/** A cover, or cloth with the title on it. Where that is too small for words, the cloth has one letter. */
export const coverOf = (format: string, title: string, src?: string | null, attributes = '') =>
  `<span class="cover" data-format="${format}">${src ? `<img src="${esc(src)}" alt="" ${attributes}>` : `<span class="cloth" data-initial="${esc(initial(title))}"><span><b>${label(title)}</b></span></span>`}</span>`;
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
export function sheetDialog(title: string, html: string, closed = () => {}) {
  const dialog = document.createElement('dialog');
  dialog.className = 'sheet';
  dialog.ariaLabel = title;
  dialog.innerHTML = `<header><h2 class="heading">${esc(title)}</h2><button type="button" class="icon-button" aria-label="Close">${icon('close')}</button></header>${html}`;
  $('header button', dialog).onclick = () => dialog.close();
  // The dim page around it closes it too.
  dialog.onclick = (e) => {
    if (e.target === dialog) dialog.close();
  };
  dialog.onclose = () => {
    dialog.remove();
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
  document.documentElement.dataset.theme = name;
  $('meta[name=theme-color]').setAttribute(
    'content',
    getComputedStyle(document.documentElement).getPropertyValue('--page').trim(),
  );
}
export const edge = (at: number, rtl: boolean) =>
  `<span class="edge" dir="${rtl ? 'rtl' : 'ltr'}" style="--at:${at}"><i></i><b></b></span>`;
/** Runs what a control does, once at a time. If it fails, that is said. */
export async function busy(el: HTMLElement, fn: () => unknown) {
  if (el.ariaBusy === 'true') return;
  el.ariaBusy = 'true';
  try {
    await fn();
  } catch {
    if (el.isConnected) notice();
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
