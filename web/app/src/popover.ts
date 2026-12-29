// What opens beside chosen words: what one of them means, the four inks, a note, and Ask.
import { store, type Book } from './storage';
import { $, action, esc, icon, maybe, notice } from './ui';
import { send } from './network';
import { canAsk } from './asking';
import { lookup, type Lexicon } from './dictionary/index.ts';
import { NOT_FOUND, UNAVAILABLE } from './dictionary/state.ts';
import { isName, MEANT, oneWord } from './rules';

export const colors = ['straw', 'sage', 'slate', 'rose'];
/** Chosen words, and enough to find them again. What else is in it belongs to the kind of book. */
export type Words = { exactQuote: string };
/** The pages words are chosen on: the frame of a book, or the sheets of a PDF. */
export interface Surface<W extends Words> {
  draw(id: string, color: string, words: W): void;
  erase(id: string): void;
  /** While something is open, the next tap on the page only closes it. */
  hold(open: boolean): void;
  /** They are marked now, or something is open about them. The browser can stop showing them. */
  unselect(): void;
  /** Where they are on the screen. */
  where(words: W): DOMRect | undefined;
}
export type AskAbout<W> = (words: W, id?: string, question?: string) => void;

const GAP = 10,
  EDGE = 12;
/**
 * Under what it belongs to, where the browser has no menu of its own, or over it if that is all there
 * is. Over it, the line above is left in sight. It points at the words either way.
 */
export function place(pop: HTMLElement, rect: DOMRect | undefined) {
  pop.style.cssText = '';
  delete pop.dataset.points;
  if (!rect) return;
  const { width, height } = pop.getBoundingClientRect();
  const under = rect.bottom + GAP,
    // About a line of the text, so the one before the words can still be read.
    line = Math.min(32, rect.height * 1.3),
    last = innerHeight - EDGE - height;
  const over = [rect.top - GAP - line - height, rect.top - GAP - height].find((top) => top >= EDGE);
  const top = under <= last ? under : (over ?? last);
  const middle = rect.left + rect.width / 2;
  const left = Math.min(innerWidth - width - EDGE, Math.max(EDGE, middle - width / 2));
  if (under <= last || over !== undefined) pop.dataset.points = under <= last ? 'up' : 'down';
  Object.assign(pop.style, { top: top + 'px', bottom: 'auto', left: left + 'px', transform: 'none' });
  pop.style.setProperty('--at', Math.min(width - 20, Math.max(20, middle - left)) + 'px');
  pop.style.setProperty('--reach', (top < rect.top ? rect.top - top - height : GAP) + 'px');
}
export const inkButtons = (current?: string | null) =>
  colors
    .map(
      (color) =>
        `<button type="button" class="ink" aria-label="${color}" value="${color}" aria-pressed="${current === color}"><i style="background:var(--hl-${color})"></i></button>`,
    )
    .join('');
export const askButton = (id = 'ask') =>
  `<button type="button" class="text with-mark" id="${id}">${icon('ask')}Ask</button>`;

export function popover<W extends Words>(
  book: Book,
  surface: Surface<W>,
  pack: () => Lexicon | undefined,
  /** Set while a question about this book can be asked. */
  ask: () => AskAbout<W> | undefined,
) {
  const id = book.editionId;
  const pop = () => maybe('#pop');
  const writing = () => {
    const text = maybe<HTMLTextAreaElement>('#pop textarea');
    return !!text && text.value !== text.defaultValue;
  };
  /** Returns whether there was anything to close. */
  function dismiss() {
    const el = pop();
    if (!el || el.hidden) return false;
    el.hidden = true;
    el.replaceChildren();
    surface.hold(false);
    surface.unselect();
    return true;
  }
  const find = async (key: string) => (await store.listHighlights(id)).find((note) => note.id === key);
  const draw = async (key: string, words: W) => {
    const note = await find(key);
    if (note) surface.draw(key, note.color, words);
  };
  async function create(words: W, color: string, body?: string) {
    const key = await mark(words, color, body);
    if (!key) return;
    dismiss();
    window.dispatchEvent(new Event('noted'));
  }
  /** Highlights them. Returns its name, or nothing if there is too much to mark. */
  async function mark(words: W, color: string, body?: string) {
    const anchor = JSON.stringify(words);
    if (new TextEncoder().encode(anchor).length > 4096) {
      notice('Select a shorter passage.');
      return;
    }
    const key = await store.addHighlight(id, { anchor, quote: words.exactQuote, color, body });
    await draw(key, words);
    send();
    return key;
  }
  /** Its meaning at once, from a dictionary on the device. */
  function meaning(word: string, asking: boolean) {
    const words = pack();
    const found = lookup(word, words);
    const miss = words?.size ? NOT_FOUND : words ? 'Looking up…' : UNAVAILABLE;
    const question = !found.found && isName(word) ? found.suggestedQuestion : MEANT;
    const lines = found.found
      ? `<div class="headword"><h2>${esc(found.headword)}</h2><i>${esc(found.partOfSpeech)}</i></div><ol class="senses ${found.senses.length === 1 ? 'one' : ''}">${found.senses.map(({ definition,partOfSpeech }) => `<li>${partOfSpeech && partOfSpeech !== found.partOfSpeech ? esc(partOfSpeech)+' · ' : ''}${esc(definition)}</li>`).join('')}</ol>`
      : `<div class="headword"><h2>${esc(word)}</h2></div><div class="senses"><p>${miss}</p>${ask() && !asking ? '<p class="quiet">You can ask again when you are back online.</p>' : ''}</div>`;
    return (
      lines +
      (asking
        ? `<button type="button" class="suggest" data-first="${esc(question)}">${found.found ? esc(question) : 'Ask about this'}${icon('forward')}</button>`
        : '')
    );
  }
  /** Drawn in the same breath as the selection. Only a kept highlight has something to wait for. */
  function choose(words: W) {
    show(words);
  }
  async function open(words: W, key: string) {
    const saved = await find(key);
    if (saved) show(words, saved);
  }
  /** What was drawn last, and for what. Others write in the same card too. */
  let drawn: { card: Element; now: string } | undefined;
  function show(words: W, saved?: Awaited<ReturnType<typeof find>>) {
    const el = pop();
    if (!el || !el.isConnected) return;
    const rect = surface.where(words);
    if (!rect || !rect.width || !rect.height) {
      dismiss();
      return;
    }
    const asking = ask() && canAsk(book);
    const word = saved ? undefined : oneWord(words.exactQuote);
    const html = `${word ? meaning(word, !!asking) : ''}<div class="inks">${inkButtons(saved?.color)}<button type="button" class="text" id="note">${saved?.conflictBodies.length ? 'Review note' : 'Note'}</button>${asking ? askButton() : ''}${saved ? '<button type="button" class="text" id="erase">Delete</button>' : ''}</div>`;
    // The browser can report one selection twice. A second drawing would take a button from under a finger.
    const now = JSON.stringify([words, saved, !!asking]);
    if (!el.hidden && now === drawn?.now && el.contains(drawn.card)) return;
    el.className = 'sheet pop ' + (word ? 'card' : 'bar');
    el.role = 'dialog';
    el.ariaLabel = word ?? 'Highlight';
    el.innerHTML = html;
    drawn = { card: el.firstElementChild!, now };
    el.hidden = false;
    surface.hold(true);
    place(el, rect);
    el.addEventListener('grown', () => place(el, rect), { once: true });
    el.querySelectorAll<HTMLButtonElement>('.ink').forEach(
      (button) =>
        (button.onclick = action(async () => {
          if (!saved) return create(words, button.value);
          // Only the color: the text may have changed on another device since this opened.
          await store.editHighlight(saved.id, { color: button.value });
          await draw(saved.id, words);
          dismiss();
          send();
        })),
    );
    if (saved)
      $('#erase').onclick = action(async () => {
        await store.deleteHighlight(saved.id);
        surface.erase(saved.id);
        send();
        dismiss();
      });
    $('#note').onclick = action(() => edit(words, saved?.id));
    const start = (question?: string) => {
      dismiss();
      ask()?.(words, saved?.id, question);
    };
    if (asking) $('#ask', el).onclick = () => start();
    const first = maybe('#pop [data-first]');
    if (first) first.onclick = () => start(first.dataset.first);
  }
  async function edit(words: W, existing?: string) {
    const saved = existing ? await find(existing) : undefined;
    const el = pop();
    if (!el || !el.isConnected) return;
    // What the reader sees from here on. A text that arrives while they write is newer than this,
    // so it is kept beside theirs.
    const openedBaseRevision = saved?.revision;
    const body = saved?.body ?? '';
    const versions = saved?.conflictBodies.length ? [body, ...saved.conflictBodies] : [];
    const limit = versions.length ? 16000 : 8000;
    el.hidden = false;
    surface.hold(true);
    el.className = 'sheet pop bar';
    el.role = 'dialog';
    el.ariaLabel = 'Note';
    place(el, undefined);
    el.innerHTML = `<form>${versions.length ? '<p>This note was changed on more than one device. Choose the text to keep.</p>' : ''}<textarea aria-label="Your note" maxlength="${limit}">\n${esc(body)}</textarea>${versions.map((text, i) => `<section class="version"><p>${esc(text) || '<em>No text</em>'}</p><button type="button" class="text" data-use="${i}">Use this</button><button type="button" class="text" data-add="${i}">Add to note</button></section>`).join('')}<button class="button small">${versions.length ? 'Keep this text' : 'Save note'}</button><button type="button" class="text" data-cancel>Cancel</button></form>`;
    const text = $<HTMLTextAreaElement>('textarea', el);
    text.focus();
    $('[data-cancel]', el).onclick = dismiss;
    el.querySelectorAll<HTMLButtonElement>('[data-use],[data-add]').forEach(
      (button) =>
        (button.onclick = () => {
          const { use, add } = button.dataset;
          const next = use ? versions[+use] : [text.value, versions[+add!]].filter(Boolean).join('\n\n');
          if (next.length > limit) notice('This note is too long.');
          else text.value = next;
        }),
    );
    $('form', el).onsubmit = action(async () => {
      if (!saved) return create(words, 'straw', text.value);
      if (versions.length || text.value !== body) {
        await store.editHighlight(saved.id, {
          body: text.value,
          baseRevision: openedBaseRevision,
          ...(versions.length ? { resolveConflicts: true } : {}),
        });
        if ((await find(saved.id))?.conflictBodies.length)
          notice('This note also changed on another device. Every text is kept.');
        send();
      }
      dismiss();
      window.dispatchEvent(new Event('noted'));
    });
  }
  return { choose, open, edit, mark, dismiss, writing, writingForm: () => !!maybe('#pop form') };
}
export type Popover<W extends Words> = ReturnType<typeof popover<W>>;
