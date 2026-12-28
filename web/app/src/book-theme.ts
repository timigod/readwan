import type { ThemeSettings } from '../../spikes/literary/src/bridge.ts';
import { getBookStyles as base, PALETTES as plain } from '../../spikes/literary/src/theme.ts';
import typeCss from '../../design-system/typography.css?raw';
import tokens from '../../design-system/tokens.css?raw';
const files = import.meta.glob<string>('../../design-system/fonts/*.woff2', {
  query: '?inline',
  import: 'default',
  eager: true,
});
const rules = (source: string, selector: string) => source.split(selector + ' {')[1]?.split('}')[0] ?? '';
const token = (name: string, key: string) =>
  rules(tokens, `[data-theme="${name}"]`).split(`--${key}: `)[1].split(';')[0];
/** The colours around the book are those of the app, so nothing shows where one ends. */
export const PALETTES = Object.fromEntries(
  Object.entries(plain).map(([name, colors]) => [
    name,
    { ...colors, page: token(name, 'page'), ink: token(name, 'ink') },
  ]),
) as typeof plain;
export function getBookStyles(theme: ThemeSettings): [string, string] {
  const face = ['literata', 'newsreader', 'atkinson', 'inter'].includes(theme.fontFamily)
    ? theme.fontFamily
    : 'literata';
  // Lines that end where they like need no broken words. Justified ones do.
  const hyphens = theme.alignment === 'justify' ? 'auto' : 'none';
  const [first, last] = base({ ...theme, fontFamily: 'book' });
  const fonts = typeCss
    .split('\n')
    .filter((line) => line.startsWith('@font-face') && line.includes('fonts/' + face))
    .join('\n')
    .replace(
      /url\("fonts\/([^"]+)"\)/g,
      (_, name) => 'url("' + files['../../design-system/fonts/' + name] + '")',
    );
  return [
    first,
    fonts +
      last +
      `
 html:root { ${rules(tokens, '[data-theme="' + theme.name + '"]')} ${rules(typeCss, '[data-face="' + face + '"]')}
 font-size:calc(${theme.fontSize}px * var(--read-scale))!important; background:var(--page)!important;color:var(--ink)!important}
 body,body :not(img,svg,svg *){font-family:var(--read-font)!important;line-height:var(--read-lead)}
 body a:any-link,body a:any-link *{color:var(--ink)!important;text-decoration:underline}
 body img{max-width:100%}
 html:root,body,body *{-webkit-hyphens:${hyphens}!important;hyphens:${hyphens}!important}
 .readwan-note{position:relative}
 .readwan-note::after{content:"";position:absolute;inset:50% auto auto 50%;width:40px;height:40px;transform:translate(-50%,-50%)}
 `,
  ];
}
