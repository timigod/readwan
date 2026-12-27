import { lemmatize, normalizeWord } from './lemmatize.ts';
import { starterLexicon, type Lexicon } from './starter-lexicon.ts';

/** Load the optional pack once when the reader opens. Selection never waits for storage. */
export function lookup(query: string, pack?: Lexicon) {
  const normalized = normalizeWord(query);
  const candidates = lemmatize(query);
  for (const [source, words] of [
    ['pack', pack],
    ['starter', starterLexicon],
  ] as const) {
    for (const lemma of candidates) {
      const entry = words?.get(lemma);
      if (entry) return { found: true, headword: lemma, lemma, ...entry, source } as const;
    }
  }
  const display = query.trim().replace(/^[\p{P}]+|[\p{P}]+$/gu, '');
  const name = display.replace(/['‘’ʼ]s$/iu, '');
  return { found: false, query, normalized, suggestedQuestion: `Who is ${name}?` } as const;
}
