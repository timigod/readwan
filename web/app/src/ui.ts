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
export function notice(message = 'That did not work.') {
  document.querySelector('.notice')?.remove();
  const box = document.createElement('p');
  box.className = 'notice sheet';
  box.role = 'status';
  box.textContent = message;
  document.body.append(box);
  setTimeout(() => box.remove(), 4200);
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
export function action(fn: () => unknown) {
  return async (event: Event) => {
    event.preventDefault();
    const el = event.currentTarget as HTMLElement;
    if (el.ariaBusy === 'true') return;
    el.ariaBusy = 'true';
    try {
      await fn();
    } catch {
      if (el.isConnected) notice();
    } finally {
      el.ariaBusy = 'false';
    }
  };
}
