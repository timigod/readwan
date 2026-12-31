import { useRef, useState, type CSSProperties } from 'react';
import type { Act } from '../stageshow/act';
import { Collapse } from '../stageshow/motion/Collapse';
import { useReducedMotion } from '../stageshow/reduced-motion';
import calculus from '../art/calculus.webp';
import manga01 from '../art/black-jack-01.webp';
import manga02 from '../art/black-jack-02.webp';
import nemo from '../art/nemo.webp';
import pepper from '../art/pepper.webp';
import { Foot, Hud, Icon, Press, useTheme, type Theme } from './parts';
import { Scene } from './Scene';

/*
 * The scene is the reader itself, bound in cloth, and it opens five kinds
 * of book in turn: a manga turns right to left and goes dark for the night, a comic is read panel
 * by panel, a webtoon runs as one strip, a novel takes a highlight and opens its footnote, and a
 * PDF is brought close and its words are chosen.
 *
 * The five names above it are real buttons. Pressing one opens that kind of book and plays its part.
 */

const BOOKS = {
  manga: ['Manga', 'Give My Regards to Black Jack', 'Reads right to left and keeps double pages together. Night ink turns white pages dark.'],
  comic: ['Comic', 'Little Nemo in Slumberland', 'Guided View follows the page one panel at a time.'],
  webtoon: ['Webtoon', 'The Potion of Flight', 'One continuous strip. The sides of the screen match the color of the art.'],
  book: ['Book', 'Frankenstein', 'Highlights, notes, and footnotes that open on the page.'],
  pdf: ['PDF', 'Calculus Made Easy', 'Stays sharp at any zoom, with text you can select.'],
} as const;
type Format = keyof typeof BOOKS;
const ORDER = Object.keys(BOOKS) as Format[];

interface Reader {
  format: Format;
  /** The reader's own theme: the page's light one, dark for the night, or whatever the page is in. */
  mode: 'light' | 'night' | 'page';
  turned: boolean;
  look: boolean;
  night: boolean;
  guided: boolean;
  panel: number;
  sky: boolean;
  picked: number;
  bar: boolean;
  kept: boolean;
  foot: boolean;
  close: boolean;
  words: number;
}

const BLANK: Reader = {
  format: 'manga', mode: 'light', turned: false, look: false, night: false, guided: false, panel: 0, sky: false,
  picked: 0, bar: false, kept: false, foot: false, close: false, words: 0,
};
const PICK = 'My heart palpitated in the sickness of fear';
/** Where one kind of book starts, and the picture it ends on. */
const first = (format: Format, dark = false): Reader => ({ ...BLANK, format, mode: format === 'book' || format === 'pdf' ? 'page' : format === 'manga' && !dark ? 'light' : 'night' });
const DONE: Record<Format, Partial<Reader>> = {
  manga: { mode: 'night', night: true, turned: true },
  comic: { guided: true, panel: 2 },
  webtoon: { sky: true },
  book: { picked: PICK.length, kept: true, foot: true },
  pdf: { close: true, words: 1 },
};
const last = (format: Format, dark = false): Reader => ({ ...first(format, dark), ...DONE[format] });

// Where the strip's last panel, the night sky, starts and ends, as shares of its height.
const SKY = 0.69;
const LAST_PANEL = 0.957;
const STRIP = { w: 760, h: 3826 };
// The room the page has, inside the case, between the bar and the foot.
const ROOM = { wide: { w: 1180, h: 560 }, compact: { w: 344, h: 512 } };
const STRIP_WIDE = 480;
const NEMO = { w: 1400, h: 1912 };
// The first three panels of the page, as the demo's Guided View has them.
const PANELS = [
  [0.005, 0, 0.99, 0.167],
  [0.005, 0.168, 0.493, 0.166],
  [0.505, 0.168, 0.492, 0.166],
];
const PANEL_COUNT = 13;

type Part = (act: Act<Reader>, phone: boolean, dark: boolean) => Promise<void>;

const PARTS: Record<Format, Part> = {
  // The next page is on the left. Then the lights go down, and the ink with them. A reader that is
  // already dark has white pages in it until Night ink is switched on.
  async manga(act, _phone, dark) {
    act.mark('manga');
    await act.wait(1000);
    await act.click('left');
    await act.set({ turned: true });
    act.mark('turned');
    await act.wait(1200);
    await act.click('look');
    await act.set({ look: true });
    await act.wait(700);
    await act.click(dark ? 'night-ink' : 'theme-oled-dark');
    await act.set({ mode: 'night', night: true });
    act.mark('night');
    await act.wait(1500);
    await act.set({ look: false });
    act.mark('night-ink');
    await act.wait(1000);
  },
  // A crowded page opens on its first panel, and goes on one at a time.
  async comic(act) {
    act.mark('comic');
    await act.wait(1000);
    await act.set({ guided: true });
    act.mark('panel-1');
    await act.wait(1500);
    for (const panel of [1, 2]) {
      await act.click('right');
      await act.set({ panel });
      act.mark(`panel-${panel + 1}`);
      await act.wait(1300);
    }
  },
  // One strip, and the sides follow its colour.
  async webtoon(act) {
    act.mark('webtoon');
    await act.wait(800);
    act.mark('strip');
    // The sides change when the night sky is half way up the room, however fast the strip goes by.
    const sides = async () => {
      for (let looks = 0; looks < 200; looks++) {
        await act.wait(60);
        const art = act.rect('art');
        const view = act.rect('strip');
        if (art.y + SKY * art.height <= view.y + view.height / 2) break;
      }
      await act.set({ sky: true });
    };
    const strip = act.rect('art');
    await Promise.all([act.scroll('strip', LAST_PANEL * strip.height - ROOM[act.layout].h, { duration: 3400 }), sides()]);
    act.mark('sky');
    await act.wait(1100);
  },
  // Mark a line, keep it, read the footnote.
  async book(act, phone) {
    act.mark('book');
    await act.wait(900);
    const from = act.rect('pick-from');
    const to = act.rect('pick-to');
    await act.move({ x: from.x, y: from.y + from.height / 2 });
    await act.drag({ x: to.x, y: to.y + to.height / 2 }, (at) => {
      const picked = act.caret('passage', at) - BEFORE.length;
      act.put({ picked: Math.max(0, Math.min(PICK.length, picked)) });
    }, { duration: phone ? 900 : 1000 });
    await act.set({ picked: PICK.length, bar: true });
    act.mark('inks');
    await act.wait(900);
    await act.click('ink');
    await act.set({ bar: false, kept: true });
    act.mark('highlight');
    await act.wait(900);
    await act.click('footnote');
    await act.set({ foot: true });
    act.mark('footnote');
    await act.wait(800);
    await act.move(phone ? { x: 60, y: 580 } : { x: 420, y: 600 });
  },
  // Come close, and the page is as sharp as it was. Its words are words, so they can be chosen.
  async pdf(act) {
    act.mark('pdf');
    await act.wait(900);
    await act.click('figure', { double: true });
    await act.set({ close: true });
    act.mark('close');
    await act.wait(1300);
    const line = act.rect('line');
    await act.move({ x: line.x, y: line.y + line.height / 2 });
    await act.drag({ x: line.x + line.width, y: line.y + line.height / 2 }, (at) => {
      act.put({ words: Math.max(0, Math.min(1, (at.x - line.x) / line.width)) });
    }, { duration: 900 });
    await act.set({ words: 1 });
    act.mark('words');
    await act.wait(900);
  },
};

// Page 11 of the book, and on it the figure someone comes close to and the line they choose, as shares of the page.
const SHEET = { w: 1500, h: 2000 };
const FIGURE = { x: 0.5, y: 0.31 };
const LINE = { x: 0.083, y: 0.6145, w: 0.483, h: 0.031 };

function Sheet({ close, words, room, phone }: { close: boolean; words: number; room: { w: number; h: number }; phone: boolean }) {
  const high = Math.min(room.h - 28, ((room.w - 24) * SHEET.h) / SHEET.w);
  const scale = close ? (phone ? 2.05 : 1.95) : 1;
  const h = high * scale;
  const w = (h * SHEET.w) / SHEET.h;
  // Close, the whole figure and the line under it share the room.
  const left = close && phone ? 14 - LINE.x * w : (room.w - w) / 2;
  const top = close ? 22 - 0.145 * h : (room.h - h) / 2;
  const pc = (n: number) => `${n * 100}%`;
  return (
    <div className="r-sheet" style={{ left, top, width: w, height: h }}>
      <img src={calculus} alt="" />
      <span className="r-spot" data-target="figure" style={{ left: pc(FIGURE.x), top: pc(FIGURE.y) }} />
      <span className="r-line" data-target="line" data-cursor="ibeam" style={{ left: pc(LINE.x), top: pc(LINE.y), width: pc(LINE.w), height: pc(LINE.h) }}>
        <i style={{ transform: `scaleX(${words})` }} />
      </span>
    </div>
  );
}

function Comic({ guided, panel, room, phone }: { guided: boolean; panel: number; room: { w: number; h: number }; phone: boolean }) {
  const high = Math.min(room.h - 28, ((room.w - 28) * NEMO.h) / NEMO.w);
  const wide = (high * NEMO.w) / NEMO.h;
  const [x, y, w, h] = guided ? PANELS[panel] : [0, 0, 1, 1];
  const fill = phone ? 0.95 : 0.9;
  const scale = guided ? Math.min((room.w * fill) / (w * wide), (room.h * fill) / (h * high)) : 1;
  const left = room.w / 2 - (x + w / 2) * wide * scale;
  // The panel sits in the middle, unless that would leave the room empty above the page or below it.
  const middle = room.h / 2 - (y + h / 2) * high * scale;
  const top = guided ? Math.max(room.h - high * scale - 14, Math.min(14, middle)) : middle;
  const pc = (n: number) => `${n * 100}%`;
  return (
    <div className="r-comic" style={{ left, top, width: wide * scale, height: high * scale }}>
      <img src={nemo} alt="" />
      <span className="r-focus" data-on={guided || undefined} style={{ left: pc(x), top: pc(y), width: pc(w), height: pc(h) }} />
    </div>
  );
}

const EARLIER = [
  'Oh! no mortal could support the horror of that countenance. A mummy again endued with animation could not be so hideous as that wretch. I had gazed on him while unfinished; he was ugly then; but when those muscles and joints were rendered capable of motion, it became a thing such as even Dante could not have conceived.',
  'I passed the night wretchedly. Sometimes my pulse beat so quickly and hardly, that I felt the palpitation of every artery; at others, I nearly sank to the ground through languor and extreme weakness. Mingled with this horror, I felt the bitterness of disappointment; dreams that had been my food and pleasant rest for so long a space were now become a hell to me; and the change was so rapid, the overthrow so complete!',
  'Morning, dismal and wet, at length dawned, and discovered to my sleepless and aching eyes the church of Ingolstadt, its white steeple and clock, which indicated the sixth hour. The porter opened the gates of the court, which had that night been my asylum, and I issued into the streets, pacing them with quick steps, as if I sought to avoid the wretch whom I feared every turning of the street would present to my view. I did not dare return to the apartment which I inhabited, but felt impelled to hurry on, although drenched by the rain which poured from a black and comfortless sky.',
];
const BEFORE =
  'I continued walking in this manner for some time, endeavouring, by bodily exercise, to ease the load that weighed upon my mind. I traversed the streets, without any clear conception of where I was, or what I was doing. ';
const AFTER = '; and I hurried on with irregular steps, not daring to look about me:';
const LATER =
  'Continuing thus, I came at length opposite to the inn at which the various diligences and carriages usually stopped. Here I paused, I knew not why; but I remained some minutes with my eyes fixed on a coach that was coming towards me from the other end of the street. As it drew nearer, I observed that it was the Swiss diligence: it stopped just where I was standing; and, on the door being opened, I perceived Henry Clerval, who, on seeing me, instantly sprung out.';

/** Two pages of chapter five, set as the reader sets them. A phone has the right-hand page. */
function Pages({ picked, kept, foot }: Pick<Reader, 'picked' | 'kept' | 'foot'>) {
  return (
    <div className="r-book">
      <div className="r-leaf r-verso">
        <div>{EARLIER.map((text) => <p key={text.slice(0, 12)}>{text}</p>)}</div>
      </div>
      <div className="r-leaf" data-target="leaf">
        <div data-words>
          <p data-target="passage" data-cursor="ibeam">
            {BEFORE}
            <span className="r-at" data-target="pick-from" />
            <mark data-target="picked" data-kept={kept || undefined}>{PICK.slice(0, picked)}</mark>
            {PICK.slice(picked)}
            <span className="r-at" data-target="pick-to" />
            {AFTER}
          </p>
          <p className="r-verse">
            “Like one who, on a lonely road,<br />
            Doth walk in fear and dread,<br />
            And, having once turned round, walks on,<br />
            And turns no more his head;<br />
            Because he knows a frightful fiend<br />
            Doth close behind him tread.”
            <Press name="footnote" className="r-fn" data-on={foot || undefined}>1</Press>
          </p>
          <p>{LATER}</p>
        </div>
      </div>
    </div>
  );
}

const THEMES = [
  ['paper', 'Paper'],
  ['warm', 'Warm'],
  ['sepia', 'Sepia'],
  ['oled-dark', 'Dark'],
] as const;
const INKS = ['straw', 'sage', 'slate', 'rose'];

export function Hero() {
  const page = useTheme();
  const reduced = useReducedMotion();
  // A dark page starts the reader light, so there is something to turn dark.
  const light: Theme = page === 'oled-dark' ? 'paper' : page;
  // The kind a visitor asked for, and how many times they have asked. None yet: all five, in turn.
  const [asked, setAsked] = useState<{ format: Format | null; times: number }>({ format: null, times: 0 });
  const [playing, setPlaying] = useState<Format>('manga');
  // With no motion there is one picture: the first kind, finished.
  const showing = reduced ? (asked.format ?? 'manga') : playing;
  const rest: Format = asked.format ?? (reduced ? 'manga' : 'pdf');
  // The story is told long after it is written down, so it asks for the page's theme when it gets there.
  const theme = useRef(page);
  theme.current = page;

  const story = async (act: Act<Reader>, phone: boolean) => {
    if (asked.format) return PARTS[asked.format](act, phone, theme.current === 'oled-dark');
    for (const format of ORDER) {
      setPlaying(format);
      if (format !== 'manga') {
        await act.set({ format, look: false, foot: false });
        await act.wait(300);
      }
      // The novel is read in the page's own theme. If that is a light one, the lights come back up first.
      if (format === 'book') {
        if (theme.current !== 'oled-dark') {
          await act.wait(500);
          await act.click('look');
          await act.set({ look: true });
          await act.wait(600);
          await act.click(`theme-${theme.current}`);
          await act.set({ mode: 'page' });
          act.mark('light');
          await act.wait(1000);
          await act.set({ look: false });
        } else await act.set({ mode: 'page' });
      }
      await PARTS[format](act, phone, theme.current === 'oled-dark');
    }
  };
  const ask = (format: Format) => {
    setPlaying(format);
    setAsked((was) => ({ format, times: was.times + 1 }));
  };

  return (
    <div className="reader-show">
      <div className="formats" role="group" aria-label="Open a kind of book">
        {ORDER.map((format) => (
          <button key={format} type="button" aria-pressed={showing === format} onClick={() => ask(format)}>
            {BOOKS[format][0]}
          </button>
        ))}
      </div>
      <Scene<Reader>
        name="hero"
        wide={{ w: 1190, h: 680 }}
        phone={{ w: 352, h: 628 }}
        from={first(asked.format ?? 'manga', page === 'oled-dark')}
        end={last(rest, page === 'oled-dark')}
        take={`${asked.format} ${asked.times}`}
        pointer={{ wide: { x: 700, y: 470 }, compact: { x: 200, y: 440 } }}
        speed={1.15}
        story={story}
        bare
        caption={<p className="kind-says">{BOOKS[showing][2]}</p>}
        summary="The reader opens five kinds of book. A manga turns from right to left and goes dark for the night. A comic page is followed one panel at a time. A webtoon runs as one continuous strip, with sides that match its colors. In Frankenstein, a line is highlighted and a footnote opens on the page. In Calculus Made Easy, a figure is enlarged and stays sharp, and a line of text is selected."
      >
        {(s, rect, layout) => {
          const phone = layout === 'compact';
          const room = ROOM[layout];
          const theme: Theme = s.mode === 'night' ? 'oled-dark' : s.mode === 'page' ? page : light;
          const title = BOOKS[s.format][1];
          const [place, where] = ({
            manga: s.turned ? [0.22, 'Page 12 of 58'] : [0.19, 'Page 10 of 58'],
            comic: [0.04, s.guided ? `Page 1 · Panel ${s.panel + 1} of ${PANEL_COUNT}` : 'Page 1 of 6'],
            webtoon: s.sky ? [0.96, '96%'] : [0.04, '4%'],
            book: [0.27, 'Page 87 of 324 · Chapter V'],
            pdf: [0.08, 'Page 22 of 292'],
          } as const satisfies Record<Format, readonly [number, string]>)[s.format];
          const pick = rect('picked');
          // On a wide page the inks sit clear of the words: beside the paragraph's short last line.
          const para = rect('passage');
          const fn = rect('footnote');
          // A footnote opens across the foot of its page, over the lines that came after it.
          const leaf = rect('leaf');
          const noteTop = fn.y + fn.height + 10;
          const gutter = phone ? 12 : 20;
          // With no motion there is no scroll to watch, so the strip stands where it ends.
          const stripWide = phone ? room.w : STRIP_WIDE;
          const stripEnd = reduced && s.sky ? LAST_PANEL * ((stripWide * STRIP.h) / STRIP.w) - room.h : 0;
          return (
            <div className="m-case r-case" data-phone={phone || undefined}>
              <div className="m-paper r-reader" data-theme={theme} data-format={s.format} data-sky={s.sky || undefined}>
                <Hud title={title} look="look" search={s.format === 'book' || s.format === 'pdf'} />
                <div className="r-room" style={{ height: room.h }}>
                  <span className="r-side" data-target="left" />
                  <span className="r-side r-side-right" data-target="right" />
                  {s.format === 'manga' && (<div className="r-view" data-on="">
                    <div className="r-spread" data-turned={s.turned || undefined} data-night={s.night || undefined}>
                      <img src={manga02} alt="" />
                      <img src={manga01} alt="" />
                    </div>
                  </div>)}
                  {s.format === 'comic' && (<div className="r-view" data-on="">
                    <Comic guided={s.guided} panel={s.panel} room={room} phone={phone} />
                  </div>)}
                  {s.format === 'webtoon' && (<div className="r-view r-webtoon" data-on="">
                    <div className="r-strip ss-scroll" data-target="strip" style={{ width: stripWide }}>
                      <img src={pepper} alt="" data-target="art" style={stripEnd ? { transform: `translateY(${-stripEnd}px)` } : undefined} />
                    </div>
                  </div>)}
                  {s.format === 'book' && (<div className="r-view" data-on="">
                    <Pages picked={s.picked} kept={s.kept} foot={s.foot} />
                  </div>)}
                  {s.format === 'pdf' && (<div className="r-view" data-on="">
                    <Sheet close={s.close} words={s.words} room={room} phone={phone} />
                  </div>)}
                </div>
                <Foot at={place} rtl={s.format === 'manga'} where={where} />
              </div>

              <div className="m-paper m-sheet r-look" data-theme={theme} data-on={s.look || undefined}>
                <b className="m-heading">Appearance</b>
                <div className="r-themes">
                  {THEMES.map(([id, label]) => (
                    <Press key={id} name={`theme-${id}`} className={id === theme ? 'on' : undefined}>
                      <i data-theme={id}>Aa</i>
                      {label}
                    </Press>
                  ))}
                </div>
                <Collapse open={s.mode === 'night' && s.format === 'manga'}>
                  <div className="r-setting">
                    Night ink
                    <Press name="night-ink" className="r-switch" data-on={s.night || undefined} />
                  </div>
                </Collapse>
              </div>

              <div className="m-paper m-sheet r-pop r-inks" data-theme={theme} data-on={s.bar || undefined}
                style={(phone ? { left: leaf.x - 8, width: leaf.width + 16, top: pick.y + pick.height + 1 } : { left: leaf.x + leaf.width - 268, width: 268, top: para.y + para.height - 26 }) as CSSProperties}>
                {INKS.map((ink) => (
                  <Press key={ink} name={ink === 'straw' ? 'ink' : `ink-${ink}`} className={ink === 'straw' ? 'on' : undefined}>
                    <i style={{ background: `var(--hl-${ink})` }} />
                  </Press>
                ))}
                <span>Note</span>
              </div>

              <div className="m-paper r-pop r-note" data-theme={theme} data-on={s.foot || undefined}
                style={{ left: leaf.x - gutter, width: leaf.width + gutter * 2, top: noteTop, minHeight: Math.max(0, leaf.y + leaf.height - noteTop + 6) } as CSSProperties}>
                <span className="r-note-head">Note 1<Icon name="close" /></span>
                <span className="r-note-text">Coleridge’s “Ancient Mariner.”</span>
              </div>
            </div>
          );
        }}
      </Scene>
    </div>
  );
}
