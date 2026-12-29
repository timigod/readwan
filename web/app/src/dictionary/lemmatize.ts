/** Keep internal apostrophes and hyphens. A reader may also select the surrounding quotes. */
export function normalizeWord(query: string): string {
  return query
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[‘’ʼ]/gu, "'")
    .replace(/[‐‑]/gu, '-')
    .replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{M}\p{N}]+$/gu, '');
}

import exceptions from './exceptions.json' with { type: 'json' };
const irregular = new Map(Object.entries(exceptions));

function roots(word: string): string[] {
  const values = [word];
  const base = irregular.get(word);
  if (base) return [word, ...base];
  const y = word.match(/i(es|ed|er|est)$/u);
  if (y) values.push(word.slice(0, y.index) + 'y');
  if (/(ches|shes|sses|xes|zes|oes)$/u.test(word)) values.push(word.slice(0, -2));
  if (word.endsWith('s')) values.push(word.slice(0, -1));
  const suffix = word.match(/(ing|ed|er|est)$/u);
  const stem = suffix && word.slice(0, suffix.index);
  if (stem) {
    if (/([bdgklmnprstz])\1$/u.test(stem)) values.push(stem.slice(0, -1));
    values.push(stem, stem + 'e');
  }
  return values;
}

/** Exact spelling first. Try inflected compound heads before individual components. */
export function lemmatize(query: string): string[] {
  const exact = normalizeWord(query);
  const word = exact.replace(/'s$/u, '');
  const parts = word.split('-');
  const last = parts.pop()!;
  const candidates = new Set([exact, word]);
  for (const head of roots(last)) candidates.add([...parts, head].join('-'));
  for (const part of [last, ...parts]) {
    for (const root of roots(part)) candidates.add(root);
  }
  if (/^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+$/u.test(word))
    for (const character of word) candidates.add(character);
  candidates.delete('');
  return [...candidates];
}
