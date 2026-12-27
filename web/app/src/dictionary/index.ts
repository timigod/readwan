import { packSignal } from './state.ts';

export { lookup } from './lookup.ts';
export { lemmatize, normalizeWord } from './lemmatize.ts';
export { purgePacks } from './state.ts';
export type { Entry, Lexicon } from './starter-lexicon.ts';

// Called when a book opens. Keep dictionary installation and decoding out of the shelf bundle.
export async function loadPack(account: string, language: string) {
  const card = globalThis.document?.getElementById('pop');
  if (!card || language !== 'en') return withPack(account, (packs) => packs.loadPack(account, language));
  const active = packSignal(account);
  const { readerPack } = await import('./reader.ts');
  active.throwIfAborted();
  return readerPack(account, card);
}

/** A window without a service worker fetches these while it still has a connection. */
export const holdDictionary = () => import('./reader.ts');

type Packs = typeof import('./pack.ts');
// Revocation can happen before the module arrives and takes its account lock.
async function withPack<T>(account: string, run: (packs: Packs) => Promise<T>) {
  const active = packSignal(account);
  const packs = await import('./pack.ts');
  active.throwIfAborted();
  return run(packs);
}

export const ensureEnglishPack: Packs['ensureEnglishPack'] = (account, query) =>
  withPack(account, (packs) => packs.ensureEnglishPack(account, query));
export const downloadPack: Packs['downloadPack'] = (account, ...args) =>
  withPack(account, (packs) => packs.downloadPack(account, ...args));
export const installPack: Packs['installPack'] = (account, ...args) =>
  withPack(account, (packs) => packs.installPack(account, ...args));
export const removePack: Packs['removePack'] = (account, language) =>
  withPack(account, (packs) => packs.removePack(account, language));
