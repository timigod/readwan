import { useEffect, useState, type CSSProperties, type HTMLAttributes } from 'react';
import { TRY } from '../config';

// The product's own icons, from web/design-system/ui.js, and a few the scenes need.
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
  check: 'm5 12.6 4.4 4.4L19 7.4',
  face: 'M4 8V6a2 2 0 0 1 2-2h2M16 4h2a2 2 0 0 1 2 2v2M20 16v2a2 2 0 0 1-2 2h-2M8 20H6a2 2 0 0 1-2-2v-2M9 9.500v1.500M15 9.500v1.500M12 9.500V13h-1M9 15.500c1.800 1.400 4.200 1.400 6 0',
  lock: 'M7 11V8a5 5 0 0 1 10 0v3M6 11h12a1 1 0 0 1 1 1v7a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1v-7a1 1 0 0 1 1-1z',
  forward: 'M9.5 5 16 12l-6.5 7',
  bookmark: 'M7 3.5h10v17l-5-4-5 4z',
  search: 'M10.5 4.5a6 6 0 1 0 0 12 6 6 0 0 0 0-12zM15 15l5 5',
  library: 'M4 4.5h4v15H4zM8 4.5h4v15H8zM13.2 5.6l3.8-1.1 4 14-3.8 1.1z',
  // The mark for asking: lines on a page, with the margin's brace beside them.
  margin: 'M8.5 3.5C5.7 3.5 6.3 6.5 6.3 8.7S5.9 11.8 3.5 12c2.4.2 2.8 1.1 2.8 3.3S5.7 20.5 8.5 20.5M12 6.8h8.5M12 12h8.5M12 17.2h5',
  computer: 'M5.5 5h13A1.5 1.5 0 0 1 20 6.5v8a1.5 1.5 0 0 1-1.5 1.5h-13A1.5 1.5 0 0 1 4 14.5v-8A1.5 1.5 0 0 1 5.5 5zM2 19.5h20',
  account: 'M12 4.5a3.8 3.8 0 1 0 0 7.6 3.8 3.8 0 0 0 0-7.6zM4.8 20c.5-3.7 3.3-5.7 7.2-5.7s6.7 2 7.2 5.7',
  friends: 'M9 5.500a3.200 3.200 0 1 0 0 6.400 3.200 3.200 0 0 0 0-6.400zM2.800 19c.4-3.100 2.800-4.800 6.200-4.800s5.800 1.700 6.200 4.800M15.500 5.700a3.200 3.200 0 0 1 0 6M17.6 14.500c2 .600 3.300 2.100 3.600 4.500',
};
export type IconName = keyof typeof PATHS;

export const Icon = ({ name }: { name: IconName }) => (
  <svg className="icon" viewBox="0 0 24 24" aria-hidden="true">
    <path d={PATHS[name]} />
  </svg>
);

/** The printer's brace: the mark a conversation leaves in the margin, and the one beside what it is about. */
export const Brace = ({ style, kept }: { style?: CSSProperties; kept?: boolean }) => (
  <svg className="brace" viewBox="0 0 8 40" preserveAspectRatio="none" aria-hidden="true" style={style} data-kept={kept || undefined}>
    <path d="M7.5.5C3.5.5 4.5 6 4.5 11S4.5 19 .8 20C4.5 21 4.5 24 4.5 29S3.5 39.5 7.5 39.5" />
  </svg>
);

/** The side of the closed book, with the ribbon at your place. */
export const Edge = ({ at, rtl }: { at: number; rtl?: boolean }) => (
  <span className="edge" dir={rtl ? 'rtl' : undefined} style={{ '--at': at } as CSSProperties}>
    <i />
    <b />
  </span>
);

/** The parts of the reader's bar the script presses, by the names it knows them by. */
interface HudProps {
  title: string;
  back?: string;
  name?: string;
  look?: string;
  /** Words can be searched. Pictures cannot. */
  search?: boolean;
  /** Asking has its own name beside its mark, and moves the title aside on a phone. */
  ask?: boolean;
}
/** The reader's bar, as the app has it: back to the library, the book's name, and its tools. */
export const Hud = ({ title, back, name, look, search, ask }: HudProps) => (
  <div className="m-hud" data-ask={ask || undefined}>
    <span className="m-back" data-target={back} data-cursor={back ? 'hand' : undefined}><Icon name="back" /><span>Library</span></span>
    <span className="m-hud-name" data-target={name} data-cursor={name ? 'hand' : undefined}>
      <b>{title}</b>
      <small>Contents</small>
    </span>
    <span className="m-tools">
      {ask && <span className="m-ask"><Icon name="margin" />Ask</span>}
      {search && <span><Icon name="search" /></span>}
      <span><Icon name="bookmark" /></span>
      <span className="m-hud-aa" data-target={look} data-cursor={look ? 'hand' : undefined}>Aa</span>
    </span>
  </div>
);

/** The foot of the reader: the side of the closed book, where you are in it, and how far that is. */
export const Foot = ({ at, rtl, where }: { at: number; rtl?: boolean; where: string }) => (
  <div className="m-foot">
    <Edge at={at} rtl={rtl} />
    <span><span>{where}</span><span>{Math.round(at * 100)}%</span></span>
  </div>
);

/** The way from a scene to the thing itself. */
export const Try = ({ children = 'Try it live' }: { children?: string }) => (
  <a className="quiet-try" href={TRY}>{children}<Icon name="forward" /></a>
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
