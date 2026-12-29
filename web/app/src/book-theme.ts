import type { ThemeSettings } from '../../../packages/reader-literary/bridge.ts';
import { getBookStyles as base, PALETTES as plain, prose } from '../../../packages/reader-literary/theme.ts';
import { paperColors, readingFace } from '../../design-system/reading-tokens.ts';
const files = import.meta.glob<string>('../../design-system/fonts/*.woff2', {
  query: '?inline',
  import: 'default',
  eager: true,
});
/** The colours around the book are those of the app, so nothing shows where one ends. */
export const PALETTES = Object.fromEntries(
  Object.entries(plain).map(([name, colors]) => [name, { ...colors, ...paperColors(name) }]),
) as typeof plain;
export function getBookStyles(theme: ThemeSettings): [string, string] {
  const { family, files: variants, scale, leading } = readingFace(theme.fontFamily);
  const { page, ink } = PALETTES[theme.name];
  // Lines that end where they like need no broken words. Justified ones do.
  const hyphens = theme.alignment === 'justify' ? 'auto' : 'none';
  const [first, last] = base({ ...theme, fontFamily: 'book' });
  const fonts = variants
    .map(({ face, style, weight, file }) => {
      const url = files['../../design-system/fonts/' + file];
      return `@font-face {font-family:${face};src:url("${url}") format("woff2");font-weight:${weight};font-style:${style};font-display:swap}`;
    })
    .join('\n');
  return [
    first,
    fonts +
      last +
      `
 html:root { --page:${page};--ink:${ink};font-size:calc(${theme.fontSize}px * ${scale})!important; background:var(--page)!important;color:var(--ink)!important}
 body,${prose}{font-family:${family}!important;line-height:${leading}}
 body a:any-link,body a:any-link *{color:var(--ink)!important;text-decoration:underline}
 body img{max-width:100%}
 html:root,body,body *{-webkit-hyphens:${hyphens}!important;hyphens:${hyphens}!important}
 .readwan-note{position:relative}
 .readwan-note::after{content:"";position:absolute;inset:50% auto auto 50%;width:40px;height:40px;transform:translate(-50%,-50%)}
 `,
  ];
}
