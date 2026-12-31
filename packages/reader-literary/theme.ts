import type { ThemeSettings } from './bridge.ts';

export const PALETTES = {
  paper: { page: '#fbfaf6', ink: '#1f1d1a', link: '#1c5a86', scheme: 'light' },
  warm: { page: '#f6ecd9', ink: '#2c2417', link: '#7a4a12', scheme: 'light' },
  sepia: { page: '#e9d8b8', ink: '#3a2c1a', link: '#6d3f10', scheme: 'light' },
  'oled-dark': { page: '#000000', ink: '#d6d2ca', link: '#8fb8dc', scheme: 'dark' },
} as const;

export const prose =
  'body :not(img, svg, svg *, video, pre, pre *, code, code *, kbd, kbd *, samp, samp *, math, math *)';
const FAMILIES = {
  book: '',
  serif: 'font-family: Georgia, "Liberation Serif", serif !important;',
  sans: 'font-family: system-ui, "Liberation Sans", sans-serif !important;',
};

/** [before the book's own styles, after them] */
export function getBookStyles({
  name,
  fontSize,
  fontFamily,
  spacing,
  alignment,
}: ThemeSettings): [string, string] {
  const { page, ink, link, scheme } = PALETTES[name];
  const font = fontFamily === 'serif' || fontFamily === 'sans' ? FAMILIES[fontFamily] : FAMILIES.book;
  return [
    `html { color-scheme: ${scheme}; background: ${page}; color: ${ink}; }`,
    `html { color-scheme: ${scheme} !important; background: ${page} !important; color: ${ink} !important;
       font-size: ${fontSize}px !important; }
     body { background: none !important; color: inherit !important; font-size: 1rem !important; line-height: 1.55;
       ${font} }
     ${prose} { ${font} }
     /* Keep publisher boxes on the same paper and ink as the surrounding text. */
     body :not(img, svg, svg *, video) { background-color: transparent !important; color: inherit !important;
       ${scheme === 'dark' || name === 'sepia' ? 'border-color: currentColor !important;' : ''} }
     body pre, body th {
       background-color: color-mix(in srgb, currentColor 6%, transparent) !important; }
     body pre { break-inside: avoid !important; }
     body pre, body pre code {
       white-space: pre-wrap !important; overflow-wrap: anywhere !important; max-width: 100% !important;
       box-sizing: border-box !important; font-family: monospace !important; }
     body table { width: 100% !important; max-width: 100% !important; min-width: 0 !important;
       table-layout: fixed !important; box-sizing: border-box !important; font-size: 0.8rem; }
     body td, body th { overflow-wrap: anywhere !important; word-break: break-word !important;
       white-space: normal !important; letter-spacing: -0.02em; padding: 0.3em 0.18em !important; }
     body a:any-link, body a:any-link * { color: ${link} !important; }
     ${spacing ? `body, body :is(p,li,div,span,blockquote) { line-height: ${spacing} !important; }` : ''}
     ${alignment ? `body p { text-align: ${alignment} !important; }` : ''}
     ::selection { background: ${scheme === 'dark' ? '#35506b' : '#bcd6ee'}; }`,
  ];
}
