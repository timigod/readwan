import { useEffect, useState, type CSSProperties, type HTMLAttributes } from 'react';

// The product's own icons, from web/design-system/ui.js, and one for playing a scene again.
const PATHS = {
  reading: 'M12 6.2C9.7 4.7 6.7 4.3 3.5 4.6v13.2c3.2-.3 6.2.1 8.5 1.6 2.3-1.5 5.3-1.9 8.5-1.6V4.6c-3.2-.3-6.2.1-8.5 1.6zM12 6.2v13.2',
  offline: 'M3 3l18 18M8.5 15.5a5 5 0 0 1 6-.7M5.3 12.2a9.5 9.5 0 0 1 4-2.4M13.5 9.3a9.5 9.5 0 0 1 5.2 2.9M2.5 8.7A14 14 0 0 1 6 6.5M10.5 5.2a14 14 0 0 1 11 3.5M12 19v.01',
  online: 'M8.5 15.5a5 5 0 0 1 7 0M5.3 12.2a9.5 9.5 0 0 1 13.4 0M2.5 8.7a14 14 0 0 1 19 0M12 19v.01',
  saved: 'M12 4v10M8 10.5l4 4 4-4M5 19h14',
  back: 'M14.5 5 8 12l6.5 7',
  close: 'm6 6 12 12M18 6 6 18',
  kindle: 'M7 3h10a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2zM8 6.5h8v9H8zM10.5 18.3h3',
  books: 'M8 3.5h8a4 4 0 0 1 4 4v9a4 4 0 0 1-4 4H8a4 4 0 0 1-4-4v-9a4 4 0 0 1 4-4zM12 9c-1.5-1-3-1.2-5-1v7.5c2-.2 3.5 0 5 1 1.5-1 3-1.2 5-1V8c-2-.2-3.5 0-5 1zM12 9v7.5',
  kobo: 'M6 3h10a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6zM9 6.5h6v11H9zM18 9.5h1.5v5H18',
  key: 'M8 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8zM12 12h9M17.5 12v3.5M21 12v2.5',
  phone: 'M9 3h6a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H9a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2zM11 18.3h2',
  tablet: 'M6.500 3h11a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-11a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2zM11 18.3h2',
  devices: 'M4.500 4.500h9A1.500 1.500 0 0 1 15 6v12a1.500 1.500 0 0 1-1.500 1.500h-9A1.500 1.500 0 0 1 3 18V6a1.500 1.500 0 0 1 1.500-1.500zM18 8.500h1.500A1.500 1.500 0 0 1 21 10v8a1.500 1.500 0 0 1-1.500 1.500H18M8 16.500h2',
  down: 'm7 10 5 5 5-5',
  replay: 'M5 5v5h5M5.6 10A7.5 7.5 0 1 1 4.5 13.5',
};
export type IconName = keyof typeof PATHS;

export const Icon = ({ name }: { name: IconName }) => (
  <svg className="icon" viewBox="0 0 24 24" aria-hidden="true">
    <path d={PATHS[name]} />
  </svg>
);

/** The side of the closed book, with the ribbon at your place. */
export const Edge = ({ at, rtl }: { at: number; rtl?: boolean }) => (
  <span className="edge" dir={rtl ? 'rtl' : undefined} style={{ '--at': at } as CSSProperties}>
    <i />
    <b />
  </span>
);

/** A control inside a scene. It looks like the product's and is only ever pressed by the script. */
export const Press = ({ name, className, ...rest }: { name: string } & HTMLAttributes<HTMLSpanElement>) => (
  <span {...rest} data-target={name} data-cursor="hand" className={`m-press${className ? ` ${className}` : ''}`} />
);

export type Theme = 'paper' | 'warm' | 'sepia' | 'oled-dark';
/** The theme the page is in now. */
export function useTheme(): Theme {
  const [theme, setTheme] = useState<Theme>('paper');
  useEffect(() => {
    const root = document.documentElement;
    const read = () => setTheme((root.dataset.theme as Theme) ?? 'paper');
    read();
    const watch = new MutationObserver(read);
    watch.observe(root, { attributes: true, attributeFilter: ['data-theme'] });
    return () => watch.disconnect();
  }, []);
  return theme;
}
