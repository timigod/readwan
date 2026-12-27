import type { CSSProperties } from 'react';
import type { Act } from '../stageshow/act';
import { Collapse } from '../stageshow/motion/Collapse';
import demons07 from '../art/demons-07.webp';
import demons10 from '../art/demons-10.webp';
import nemo from '../art/nemo.webp';
import pepper from '../art/pepper.webp';
import { Edge, Icon, Press, useTheme } from './parts';
import { Scene } from './Scene';

/* One Reader, Every Format: a manga turns right to left and goes dark, a comic is read panel by
   panel, a webtoon runs as one strip, and a book takes a note and opens its footnote. */

const FORMATS = { manga: 'Manga', comic: 'Comic', webtoon: 'Webtoon', book: 'Book' };
type Format = keyof typeof FORMATS;

interface Reader {
  format: Format;
  turned: boolean;
  dark: boolean;
  look: boolean;
  guided: boolean;
  panel: number;
  sky: boolean;
  picked: number;
  bar: boolean;
  writing: boolean;
  note: string;
  noted: boolean;
  foot: boolean;
}

const START: Reader = {
  format: 'manga', turned: false, dark: false, look: false, guided: false, panel: 0, sky: false,
  picked: 0, bar: false, writing: false, note: '', noted: false, foot: false,
};
const PICK = 'My heart palpitated in the sickness of fear';
const NOTE = 'His own footsteps scare him.';
const END: Reader = { ...START, format: 'book', turned: true, dark: true, guided: true, panel: 2, sky: true, picked: PICK.length, note: NOTE, noted: true, foot: true };

// Where the strip's last panel ends, as a share of its height.
const LAST_PANEL = 0.957;
// The room the page has, inside the case and below the bar.
const ROOM = { wide: { w: 1172, h: 526 }, compact: { w: 342, h: 542 } };
const NEMO = { w: 1400, h: 1912 };
// Panels 4 to 6 of the page, as the demo's Guided View has them.
const PANELS = [
  [0.505, 0.336, 0.492, 0.164],
  [0.005, 0.501, 0.493, 0.166],
  [0.505, 0.501, 0.492, 0.166],
];

async function story(act: Act<Reader>, phone: boolean) {
  const open = async (format: Format) => {
    await act.click(`format-${format}`);
    await act.set({ format, look: false });
    await act.wait(900);
  };
  await act.wait(700);

  // Manga: the next page is on the left.
  await act.click('left');
  await act.set({ turned: true });
  await act.wait(1000);
  await act.click('look');
  await act.set({ look: true });
  await act.wait(450);
  await act.click('dark');
  await act.set({ dark: true });
  await act.wait(1100);

  // Comic: the whole page, then one panel at a time.
  await open('comic');
  await act.click('look');
  await act.set({ look: true });
  await act.wait(400);
  await act.click('guided');
  await act.set({ guided: true });
  await act.wait(350);
  await act.set({ look: false });
  await act.wait(900);
  for (const panel of [1, 2]) {
    await act.click('right');
    await act.set({ panel });
    await act.wait(1000);
  }

  // Webtoon: one strip, and the sides follow its colour.
  await open('webtoon');
  const sides = async () => {
    await act.wait(2100);
    await act.set({ sky: true });
  };
  await Promise.all([act.scroll('strip', LAST_PANEL * act.rect('art').height - ROOM[act.layout].h, { duration: 3800 }), sides()]);
  await act.wait(1100);

  // Book: mark a line, keep a note, read the footnote.
  await open('book');
  const from = act.rect('pick-from');
  const to = act.rect('pick-to');
  await act.move({ x: from.x, y: from.y + from.height / 2 });
  await act.drag({ x: to.x, y: to.y + to.height / 2 }, (at) => {
    const picked = act.caret('passage', at) - BEFORE.length;
    act.put({ picked: Math.max(0, Math.min(PICK.length, picked)) });
  }, { duration: phone ? 1000 : 1200 });
  await act.set({ picked: PICK.length, bar: true });
  await act.wait(500);
  await act.click('note');
  await act.set({ writing: true });
  await act.wait(350);
  await act.type('note', NOTE, { interval: 38 });
  await act.wait(350);
  await act.click('save');
  await act.set({ bar: false, noted: true });
  await act.wait(800);
  await act.click('footnote');
  await act.set({ foot: true });
  await act.wait(700);
  await act.move(phone ? { x: 40, y: 560 } : { x: 330, y: 500 });
}

function Comic({ guided, panel, room }: { guided: boolean; panel: number; room: { w: number; h: number } }) {
  const high = Math.min(room.h - 12, ((room.w - 12) * NEMO.h) / NEMO.w);
  const wide = (high * NEMO.w) / NEMO.h;
  const [x, y, w, h] = guided ? PANELS[panel] : [0, 0, 1, 1];
  const scale = guided ? Math.min((room.w * 0.94) / (w * wide), (room.h * 0.94) / (h * high)) : 1;
  const left = room.w / 2 - (x + w / 2) * wide * scale;
  const top = room.h / 2 - (y + h / 2) * high * scale;
  const pc = (n: number) => `${n * 100}%`;
  return (
    <div className="h-comic" style={{ left, top, width: wide * scale, height: high * scale }}>
      <img src={nemo} alt="" />
      <span className="h-focus" data-on={guided || undefined} style={{ left: pc(x), top: pc(y), width: pc(w), height: pc(h) }} />
    </div>
  );
}

const BEFORE =
  'I continued walking in this manner for some time, endeavouring, by bodily exercise, to ease the load that weighed upon my mind. I traversed the streets, without any clear conception of where I was, or what I was doing. ';
const AFTER = '; and I hurried on with irregular steps, not daring to look about me:';

function Pages({ picked, noted, foot }: Pick<Reader, 'picked' | 'noted' | 'foot'>) {
  return (
    <div className="h-book">
      <div className="h-page h-left">
        <p>
          I passed the night wretchedly. Sometimes my pulse beat so quickly and hardly, that I felt the palpitation of every
          artery; at others, I nearly sank to the ground through languor and extreme weakness.
        </p>
        <p>
          Morning, dismal and wet, at length dawned, and discovered to my sleepless and aching eyes the church of Ingolstadt, its
          white steeple and clock, which indicated the sixth hour. The porter opened the gates of the court, which had that night
          been my asylum, and I issued into the streets, pacing them with quick steps, as if I sought to avoid the wretch whom I
          feared every turning of the street would present to my view.
        </p>
      </div>
      <div className="h-page">
        <p data-target="passage" data-cursor="ibeam">
          {BEFORE}
          <span className="h-at" data-target="pick-from" />
          <mark data-target="picked" className={noted ? 'noted' : undefined}>{PICK.slice(0, picked)}</mark>
          {PICK.slice(picked)}
          <span className="h-at" data-target="pick-to" />
          {AFTER}
        </p>
        <p className="h-verse">
          “Like one who, on a lonely road,<br />
          Doth walk in fear and dread,<br />
          And, having once turned round, walks on,<br />
          And turns no more his head;<br />
          Because he knows a frightful fiend<br />
          Doth close behind him tread.”
          <Press name="footnote" className={`h-fn${foot ? ' on' : ''}`}>1</Press>
        </p>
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

export function Hero() {
  const page = useTheme();
  // A dark page starts the reader light, so there is something to turn dark.
  const light = page === 'oled-dark' ? 'paper' : page;
  return (
    <Scene<Reader>
      name="hero"
      wide={{ w: 1200, h: 640 }}
      phone={{ w: 358, h: 640 }}
      from={START}
      end={END}
      pointer={{ wide: { x: 640, y: 420 }, compact: { x: 180, y: 420 } }}
      speed={1.3}
      story={story}
      summary="The reader opens four kinds of book. A manga turns from right to left and goes dark for the night. A comic page is followed one panel at a time. A webtoon runs as one unbroken strip, with sides that match its colour. In Frankenstein, a line is highlighted with a note and a footnote opens on the page."
    >
      {(s, rect, layout) => {
        const phone = layout === 'compact';
        const room = ROOM[layout];
        const theme = s.dark ? 'oled-dark' : light;
        const place = { manga: s.turned ? 0.4 : 0.3, comic: s.guided ? 0.1 + s.panel * 0.03 : 0.08, webtoon: s.sky ? 0.96 : 0.04, book: 0.21 }[s.format];
        // Paper laid over the page keeps clear of the edges.
        const near = (name: string, width: number) => {
          const at = rect(name);
          const full = phone ? 358 : 1200;
          return { width, left: Math.max(18, Math.min(full - width - 18, at.x + at.width / 2 - width / 2)) };
        };
        const pick = rect('picked');
        const fn = rect('footnote');
        return (
          <div className="m-case h-case" data-phone={phone || undefined}>
            <div className="m-paper h-reader" data-theme={theme}>
              <div className="h-bar">
                <span className="wordmark">Readwan</span>
                <span className="h-seg">
                  {Object.entries(FORMATS).map(([id, label]) => (
                    <Press key={id} name={`format-${id}`} className={id === s.format ? 'on' : undefined}>{label}</Press>
                  ))}
                </span>
                <Press name="look" className="h-aa">Aa</Press>
              </div>
              <div className="h-room" style={{ height: room.h }}>
                <span className="h-side" data-target="left" />
                <span className="h-side h-side-right" data-target="right" />
                <div className="h-view" data-on={s.format === 'manga' || undefined}>
                  <div className="h-spread" data-turned={s.turned || undefined} data-night={s.dark || undefined}>
                    <img src={demons10} alt="" />
                    <img src={demons07} alt="" />
                  </div>
                </div>
                <div className="h-view" data-on={s.format === 'comic' || undefined}>
                  <Comic guided={s.guided} panel={s.panel} room={room} />
                </div>
                <div className="h-view h-webtoon" data-on={s.format === 'webtoon' || undefined} data-sky={s.sky || undefined}>
                  <div className="h-strip ss-scroll" data-target="strip">
                    <img src={pepper} alt="" data-target="art" />
                  </div>
                </div>
                <div className="h-view" data-on={s.format === 'book' || undefined}>
                  <Pages picked={s.picked} noted={s.noted} foot={s.foot} />
                </div>
              </div>
              <div className="h-foot">
                <Edge at={place} rtl={s.format === 'manga'} />
              </div>
            </div>
            <div className="m-paper m-sheet h-look" data-theme={theme} data-on={s.look || undefined}>
              <b className="m-heading">Appearance</b>
              <div className="h-themes">
                {THEMES.map(([id, label]) => (
                  <Press key={id} name={id === 'oled-dark' ? 'dark' : id} className={id === theme ? 'on' : undefined}>
                    <i data-theme={id}>Aa</i>
                    {label}
                  </Press>
                ))}
              </div>
              {s.format === 'comic' ? (
                <div className="h-setting">
                  Guided view
                  <Press name="guided" className={`h-switch${s.guided ? ' on' : ''}`} />
                </div>
              ) : (
                <Collapse open={s.dark}>
                  <div className="h-setting">
                    Night ink
                    <span className="h-switch on" />
                  </div>
                </Collapse>
              )}
            </div>
            <div className="m-paper m-sheet h-pop" data-theme={theme} data-on={s.bar || undefined}
              style={{ ...near('picked', 300), top: pick.y + pick.height + 12 } as CSSProperties}>
              {s.writing ? (
                <div className="h-write">
                  <span className="h-note">{s.note}<i className="h-caret" /></span>
                  <Press name="save" className="m-button">Save</Press>
                </div>
              ) : (
                <div className="h-inks">
                  {['straw', 'sage', 'slate', 'rose'].map((ink) => (
                    <i key={ink} className={ink === 'straw' ? 'on' : undefined} style={{ background: `var(--hl-${ink})` }} />
                  ))}
                  <Press name="note">Note</Press>
                </div>
              )}
            </div>
            <div className="m-paper m-sheet h-pop h-footnote" data-theme={theme} data-on={s.foot || undefined}
              style={{ ...near('footnote', 280), top: fn.y + fn.height + 12 } as CSSProperties}>
              <header>Note 1<Icon name="close" /></header>
              <p>Coleridge’s “Ancient Mariner.”</p>
            </div>
          </div>
        );
      }}
    </Scene>
  );
}
