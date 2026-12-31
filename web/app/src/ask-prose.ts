/** Sources are linked separately from the answer, including on interrupted turns. */
export function askProse(text: string) {
  return text.replace(/[\u2013\u2014]/g, '-').replace(/[ \t]*\[Source\s+\d+\]/gi, '').trim();
}
