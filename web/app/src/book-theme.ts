import type { ThemeSettings } from '../../spikes/literary/src/bridge.ts';
import { getBookStyles as base } from '../../spikes/literary/src/theme.ts';
import typeCss from '../../design-system/typography.css?raw';
import tokens from '../../design-system/tokens.css?raw';
export { PALETTES } from '../../spikes/literary/src/theme.ts';
const files = import.meta.glob<string>('../../design-system/fonts/*.woff2', {
  query: '?inline',
  import: 'default',
  eager: true,
});
export function getBookStyles(theme: ThemeSettings): [string, string] {
  const face = ['literata', 'newsreader', 'atkinson', 'inter'].includes(theme.fontFamily)
    ? theme.fontFamily
    : 'literata';
  const [first, last] = base({ ...theme, fontFamily: 'book' });
  const rules = (source: string, selector: string) => source.split(selector + ' {')[1]?.split('}')[0] ?? '';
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
 `,
  ];
}
