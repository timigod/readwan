/** Says that a line goes on. The stop or comma it was cut at would only look like a mistake. */
const more = (text: string) => text.replace(/[\s.,;:]+$/, '') + '…';
/** The first words of something longer. It ends between two words, wherever it has any. */
export function clipped(text: string, most: number) {
  const line = text.replace(/\s+/g, ' ').trim();
  if (line.length <= most) return line;
  const end = line.lastIndexOf(' ', most);
  return more(line.slice(0, end === -1 ? most : end));
}
/** A match with some of the words before and after it. No word is cut, and a dot row says there is more. */
export function around(text: string, from: number, to: number, before = 44, after = 62) {
  let start = Math.max(0, from - before),
    end = Math.min(text.length, to + after);
  if (start && /\S/.test(text.charAt(start - 1))) {
    const gap = text.indexOf(' ', start);
    if (gap <= from) start = Math.max(start, gap);
  }
  if (/\S/.test(text.charAt(end))) {
    const gap = text.lastIndexOf(' ', end);
    if (gap >= to) end = gap;
  }
  return {
    before: (start ? '…' : '') + (start ? text.slice(start, from).trimStart() : text.slice(0, from)),
    match: text.slice(from, to),
    after: end < text.length ? more(text.slice(to, end)) : text.slice(to),
  };
}
