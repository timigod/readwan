import type { ThemeSettings } from './bridge.ts';

export const PALETTES = {
  paper: { page: '#fbfaf6', ink: '#1f1d1a', link: '#1c5a86', scheme: 'light' },
  warm: { page: '#f6ecd9', ink: '#2c2417', link: '#7a4a12', scheme: 'light' },
  sepia: { page: '#e9d8b8', ink: '#3a2c1a', link: '#6d3f10', scheme: 'light' },
  'oled-dark': { page: '#000000', ink: '#d6d2ca', link: '#8fb8dc', scheme: 'dark' },
} as const;

const FAMILIES = {
  book: '',
  serif: 'font-family: Georgia, "Liberation Serif", serif !important;',
  sans: 'font-family: system-ui, "Liberation Sans", sans-serif !important;',
};

/** [before the book's own styles, after them] */
export function getBookStyles({ name, fontSize, fontFamily, spacing, alignment }: ThemeSettings): [string, string] {
  const { page, ink, link, scheme } = PALETTES[name];
  return [
    `html { color-scheme: ${scheme}; background: ${page}; color: ${ink}; }`,
    `html { color-scheme: ${scheme} !important; background: ${page} !important; color: ${ink} !important;
       font-size: ${fontSize}px !important; }
     body { background: none !important; color: inherit !important; font-size: 1rem !important; line-height: 1.55;
       ${FAMILIES[fontFamily]} }
     /* books that paint their own white boxes would flash and glare at night */
     body :not(img, svg, svg *, video) { background-color: transparent !important; color: inherit !important;
       border-color: currentColor !important; ${FAMILIES[fontFamily]} }
     body a:any-link, body a:any-link * { color: ${link} !important; }
     ${spacing ? `body, body :is(p,li,div,span,blockquote) { line-height: ${spacing} !important; }` : ''}
     ${alignment ? `body p { text-align: ${alignment} !important; }` : ''}
     ::selection { background: ${scheme === 'dark' ? '#35506b' : '#bcd6ee'}; }`,
  ];
}
