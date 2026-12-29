/** Sources are linked separately from the answer, including on interrupted turns. */
export function askProse(text: string) {
  return text.replace(/[ \t]*\[Source\s+\d+\]/gi, '').trim();
}
