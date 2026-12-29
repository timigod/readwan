// The reader runs in a separate document. Use the browser's parsed design tokens for both documents.
import typography from './typography.css?raw';
import colors from './tokens.css?raw';

const sheet = new CSSStyleSheet();
sheet.replaceSync(colors + '\n' + typography);
const tokens = [...sheet.cssRules].filter((rule): rule is CSSStyleRule => rule instanceof CSSStyleRule);
function values(attribute: string, value: string) {
  const sample = document.createElement('span');
  sample.setAttribute(attribute, value);
  const result = new Map<string, string>();
  for (const { selectorText, style } of tokens) {
    if (sample.matches(selectorText))
      for (const name of style) result.set(name, style.getPropertyValue(name).trim());
  }
  return (name: string) => {
    const token = result.get('--' + name);
    if (!token) throw Error('Missing reading token ' + name + ' for ' + value);
    return token;
  };
}

export function paperColors(name: string) {
  const read = values('data-theme', name);
  return { page: read('page'), ink: read('ink') };
}

const fonts = [...sheet.cssRules].filter((rule): rule is CSSFontFaceRule => rule instanceof CSSFontFaceRule);
export function readingFace(name: string) {
  const read = values('data-face', name);
  const family = read('read-font');
  const files = fonts.flatMap(({ style }) => {
    const face = style.getPropertyValue('font-family');
    const source = style.getPropertyValue('src');
    const file = source.match(/fonts\/([a-z0-9-]+\.woff2)/)?.[1];
    if (!file || !(file === name + '.woff2' || file.startsWith(name + '-'))) return [];
    return [
      {
        face,
        file,
        weight: style.getPropertyValue('font-weight'),
        style: style.getPropertyValue('font-style') || 'normal',
      },
    ];
  });
  if (!files.length) throw Error('Missing font variants for ' + name);
  return { family, files, scale: read('read-scale'), leading: read('read-lead') };
}
