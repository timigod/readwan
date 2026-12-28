// Whether this person can ask about what they read, and what is kept in the margins of their books.
import { get, put, type Book, type Snapshot } from './storage';
import { check, locked, session } from './network';
import { sampled } from './sample';
import { CompanionHttpError, fetchCompanionStatus } from './companion/api.ts';
import { queueMargin, readMargin, syncMargin } from './companion/sync-client.ts';
import type { MarginChange } from './companion/sync.ts';
import type {
  CompanionAccountStatus,
  CompanionThreadRecord,
} from '../../../packages/core/companion-contract.ts';

type Known = { status?: CompanionAccountStatus };
/** What the server said last. It is kept, so a book opened without a connection knows it too. */
export let known: Known = {};
let enabled = false;
const KEY = 'asking';

export const connected = () => navigator.onLine && !document.body.dataset.offline;
/** Files opened from this device stay on it, so nothing in them is ever asked about. */
export const offered = (book: Book) => enabled && !book.local && !book.file;
/** Whether Ask belongs beside this book at all. Without a connection it says when it comes back. */
export const asks = (book: Book) =>
  sampled(book) ||
  (offered(book) &&
    !!known.status?.canAsk &&
    (['epub', 'pdf'].includes(book.format) || known.status.supportsVision));
/** Whether a question would be answered now. The samples are on the device. */
export const canAsk = (book: Book) => asks(book) && (sampled(book) || connected());

// Back replaces the view's children. A tab replaces the whole view.
export function watchAsking(root: HTMLElement, section: HTMLElement, update: () => void) {
  if (!section.isConnected) return;
  const navigation = new MutationObserver(() => {
    if (section.isConnected) return;
    removeEventListener('asking', update);
    navigation.disconnect();
  });
  navigation.observe(root, { childList: true });
  navigation.observe(document.body, { childList: true });
  addEventListener('asking', update);
}

export async function learn(change: Known) {
  known = change;
  if (locked) return;
  await put(KEY, known);
  window.dispatchEvent(new Event('asking'));
}
/** Tells a refusal from a failure: whoever was shut out is locked, like everywhere else. */
export async function refused(error: unknown): Promise<never> {
  if (error instanceof CompanionHttpError) await check(error.status);
  throw error;
}
export const refreshAsking = async () => {
  if (!enabled || locked || !connected()) return;
  await learn({ status: await fetchCompanionStatus().catch(refused) });
};
export async function startAsking(state: Snapshot | undefined, shown: boolean) {
  enabled = shown && !!state;
  if (!enabled) return;
  known = (await get<Known>(KEY)) ?? {};
  await Promise.all([refreshAsking(), syncNotes()]);
}

/** Notes on this device's own files stay in a store that is never sent. */
export const home = (book: Book) => (book.file ? 'demo' : book.local || !session ? 'local' : session.userId);
const mine = (threads: CompanionThreadRecord[], book: Book) =>
  threads.filter((thread) => thread.editionId === book.editionId);
/** A browser that keeps nothing here still opens the book. */
export const notesIn = async (book: Book) =>
  // Once access has ended, nothing may be opened again: it was just deleted.
  locked
    ? []
    : readMargin(home(book)).then(
        (threads) => mine(threads, book),
        () => [],
      );
export async function writeNote(book: Book, change: MarginChange) {
  if (locked) throw Error();
  const threads = await queueMargin(home(book), change);
  void syncNotes();
  return mine(threads, book);
}

let sending: Promise<void> | undefined;
let again = false;
/** Everything written since goes along the next time round. */
export function syncNotes(): Promise<void> {
  again = true;
  return (sending ??= (async () => {
    while (again && enabled && session && !locked && connected()) {
      again = false;
      await syncMargin(session.userId).catch(refused);
      window.dispatchEvent(new Event('noted'));
    }
  })()
    .catch(() => {})
    .finally(() => (sending = undefined)));
}
