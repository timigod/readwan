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
