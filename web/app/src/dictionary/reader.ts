import { MEANT } from '../rules.ts';
import { lookup } from './lookup.ts';
import { ensureEnglishPack, ready } from './pack.ts';
import { loaded, NOT_FOUND, packSignal, UNAVAILABLE } from './state.ts';
import type { Lexicon } from './starter-lexicon.ts';

// Only replace a miss in this book's still-open card. The reader may already be writing
// a note or looking at another word. Keep the original buttons and their event handlers.
function upgrade(card: HTMLElement, pack: Lexicon) {
  const miss = card.querySelector('div.senses');
  if (!card.isConnected || card.hidden || !miss || !card.ariaLabel) return;
  const result = lookup(card.ariaLabel, pack);
  if (!result.found) {
    if (pack.size) miss.querySelector('p')!.textContent = NOT_FOUND;
    return;
  }
  const heading = card.querySelector('.headword')!;
  heading.querySelector('h2')!.textContent = result.headword;
  const part = document.createElement('i');
  part.textContent = result.partOfSpeech;
  heading.append(part);
  const list = document.createElement('ol');
  list.className = result.senses.length === 1 ? 'senses one' : 'senses';
  for (const { definition, partOfSpeech } of result.senses) {
    const item = document.createElement('li');
    item.textContent = partOfSpeech && partOfSpeech !== result.partOfSpeech ? partOfSpeech + ' · ' + definition : definition;
    list.append(item);
  }
  miss.replaceWith(list);
  const question = card.querySelector('[data-first]')?.firstChild;
  if (question) question.textContent = MEANT;
  // It is taller now, and has to find its place beside the word again.
  card.dispatchEvent(new Event('grown'));
}

// A read from the card starts one request for the spelling and all its possible roots.
// While it is pending the synchronous lookup can still use the starter entries.
export function readerPack(account: string, card: HTMLElement): Lexicon {
  const active = packSignal(account);
  let words = loaded.get(account)?.get('en');
  let pending = false;
  async function fill(word: string) {
    // The card is drawn synchronously after lookup. Leave starter definitions in place.
    pending = true;
    await Promise.resolve();
    if (active.aborted) return;
    const line = card.querySelector('div.senses p');
    if (line) line.textContent = 'Looking up…';
    try {
      words = await ensureEnglishPack(account, word);
    } catch {
      // A failed install says nothing about whether the word exists.
      const current = card.querySelector('div.senses p');
      if (current) current.textContent = UNAVAILABLE;
      return;
    } finally {
      pending = false;
    }
    upgrade(card, reader);
  }
  const reader: Lexicon = {
    get size() {
      return words?.size ?? 0;
    },
    get(word) {
      if (active.aborted) return;
      if (!pending && card.isConnected && (!words || !ready(words, word))) void fill(word);
      return words?.get(word);
    },
  };
  // An early selection can race the import when opening a book.
  upgrade(card, reader);
  return reader;
}
