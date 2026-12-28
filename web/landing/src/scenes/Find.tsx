import type { CSSProperties } from 'react';
import type { Act } from '../stageshow/act';
import { Swap } from '../stageshow/motion/Swap';
import scarlet from '../art/cover-a-study-in-scarlet.webp';
import calculus from '../art/cover-calculus-made-easy.webp';
import demons from '../art/cover-one-hundred-demons.webp';
import frankenstein from '../art/cover-frankenstein.webp';
import hound from '../art/cover-the-hound-of-the-baskervilles.webp';
import nemo from '../art/cover-little-nemo.webp';
import potion from '../art/cover-potion-of-flight.webp';
import { Icon, Press } from './parts';
import { Scene } from './Scene';

/*
 * Find: a title is typed and one cover answers. Added, it says how far it is, takes its place on the
 * shelf, and joins the series it belongs to.
 *
 * It is drawn as the app draws it: the two halves of the library, the place a coming book keeps on
 * the shelf, its cover taking on colour from the foot up, and the edges of the books under a stack.
 * The numbers on the way are the scene's own. The book and its place in the series are real.
 */

interface Finding {
  view: 'find' | 'shelf';
  query: string;
  found: boolean;
  asked: boolean;
  at: number;
  step: keyof typeof STEPS;
  /** The book lies in its series, and the message says so. */
  landed: boolean;
}
const STEPS = {
  looking: 'Looking for a copy',
  coming: 'Downloading',
  checking: 'Checking file',
  adding: 'Adding to the library',
} as const;
const TITLE = 'The Hound of the Baskervilles';
const START: Finding = { view: 'find', query: '', found: false, asked: false, at: 0, step: 'looking', landed: false };
const END: Finding = { ...START, view: 'shelf', query: 'hound of the bask', found: true, asked: true, at: 100, step: 'adding', landed: true };

async function story(act: Act<Finding>, phone: boolean) {
  act.mark('start');
  await act.wait(150);
  await act.click('field');
  await act.type('query', END.query, { interval: 32 });
  await act.wait(180);
  await act.set({ found: true });
  act.mark('found');
  await act.wait(800);
  await act.click('add');
  await act.set({ asked: true });
  act.mark('asked');
  await act.wait(600);
  await act.set({ step: 'coming', at: 12 });
  await act.wait(480);
  // The rest of the way is watched from the shelf, where its place is kept.
  await act.set({ view: 'shelf', at: 31 });
  act.mark('coming');
  await act.move(phone ? { x: 300, y: 500 } : { x: 900, y: 520 });
  for (const at of [54, 78, 97]) {
    await act.set({ at });
    await act.wait(330);
  }
  await act.set({ step: 'checking', at: 99 });
  act.mark('checking');
  await act.wait(500);
  await act.set({ step: 'adding', at: 100 });
  await act.wait(450);
  await act.set({ landed: true });
  act.mark('landed');
  await act.wait(1000);
}

const OTHERS: [string, string, string][] = [
  ['Frankenstein', 'Book · 27%', frankenstein],
  ['Little Nemo in Slumberland', 'Comic', nemo],
  ['Pictures of One Hundred Demons', 'Manga', demons],
  ['Calculus Made Easy', 'PDF', calculus],
  ['The Potion of Flight', 'Webtoon', potion],
];
const TABS = ['All', 'Books', 'Manga', 'Webtoons', 'Comics'];
/** The shelf's own grid: how many stand in a row, how wide a place is, and the gap between two. */
const GRID = { wide: { across: 6, w: 128, gap: 25, row: 262 }, compact: { across: 3, w: 86, gap: 14, row: 188 } };

function Shelf({ s, layout }: { s: Finding; layout: keyof typeof GRID }) {
  const { across, w, gap, row } = GRID[layout];
  const slot = (i: number) => ({ width: w, transform: `translate(${(i % across) * (w + gap)}px, ${Math.floor(i / across) * row}px)` });
  // While the book is on its way it has the first place. Then everything moves up by one, and the series comes to lie on it.
  const first = s.landed ? 0 : 1;
  const places = across * (layout === 'compact' ? 2 : 1);
  // A book with no room yet waits, unseen, in the last place.
  const place = (i: number) => slot(Math.min(i, places - 1));
  return (
    <div className="d-shelf" style={{ '--cover': `${w * 1.5}px` } as CSSProperties}>
      <div className="d-book d-coming" data-landed={s.landed || undefined} style={slot(0)}>
        <span className="d-pile">
          <img src={hound} alt="" />
          <span className="d-veil" style={{ '--at': s.at / 100 } as CSSProperties}><b>{s.at}%</b></span>
        </span>
        <span className="d-cap"><b>{TITLE}</b><small>{STEPS[s.step]}</small></span>
      </div>
      <div className="d-book d-stack" data-target="stack" style={slot(first)}>
        <span className="d-pile">
          <img src={scarlet} alt="" />
          <span className="d-count"><Swap id={s.landed ? 4 : 3}>{s.landed ? 4 : 3}</Swap></span>
        </span>
        <span className="d-cap"><b>Sherlock Holmes</b><small><Swap id={s.landed ? 4 : 3}>{`${s.landed ? 4 : 3} books`}</Swap></small></span>
      </div>
      {OTHERS.map(([title, kind, src], i) => (
        <div className="d-book" key={title} data-out={i + 1 + first >= places || undefined} style={place(i + 1 + first)}>
          <span className="d-pile"><img src={src} alt="" /></span>
          <span className="d-cap"><b>{title}</b><small>{kind}</small></span>
        </div>
      ))}
    </div>
  );
}

export function Find() {
  return (
    <Scene<Finding>
      name="find"
      wide={{ w: 1200, h: 640 }}
      phone={{ w: 358, h: 620 }}
      from={START}
      end={END}
      pointer={{ wide: { x: 800, y: 210 }, compact: { x: 220, y: 260 } }}
      speed={1.1}
      story={story}
      summary="A title is typed in Find more, and one cover answers: The Hound of the Baskervilles, by Arthur Conan Doyle. Added to the library, it keeps a place on the shelf and shows how far it is. When it arrives it joins the Sherlock Holmes series, which now holds four books."
    >
      {(s, _rect, layout) => {
        const phone = layout === 'compact';
        return (
          <div className="d-stage" data-phone={phone || undefined}>
            <div className="m-case d-case">
              <div className="m-paper d-app">
                <div className="d-spine">
                  <b>Readwan</b>
                  <span><Icon name="reading" />Reading</span>
                  <span data-on=""><Icon name="library" />Library</span>
                  <span><Icon name="account" />Account</span>
                </div>
                <div className="d-main">
                  <div className="d-head">
                    <b className="m-title">Library</b>
                    <span className="d-halves" data-second={s.view === 'find' || undefined}>
                      <span data-on={s.view === 'shelf' || undefined}>On your shelf</span>
                      <span data-on={s.view === 'find' || undefined}>Find more</span>
                    </span>
                    <Press name="field" className="d-field" data-cursor="ibeam" data-has={(s.view === 'find' && s.query) || undefined}>
                      <Icon name="search" />
                      <span>{s.view === 'find' ? s.query || 'Title, series, or author' : 'Title or author'}</span>
                    </Press>
                    <span className="d-tabs">{TABS.map((name, i) => <span key={name} data-on={!i || undefined}>{name}</span>)}</span>
                  </div>
                  <div className="d-body">
                    <div className="d-view" data-on={s.view === 'find' || undefined}>
                      <div className="d-found" data-on={s.found || undefined}>
                        <span className="d-cover"><img src={hound} alt="" /></span>
                        <div className="d-facts">
                          <b>{TITLE}</b>
                          <span>Arthur Conan Doyle · 1902</span>
                          <small>Book · Sherlock Holmes</small>
                          <div className="d-act">
                            <Press name="add" className="m-button" data-gone={s.asked || undefined}>Add to library</Press>
                            <span className="d-way" data-on={s.asked || undefined}>
                              <Swap id={s.step}>{STEPS[s.step]}</Swap>
                              <i data-idle={s.step === 'looking' || undefined}><i style={{ transform: `scaleX(${s.at / 100})` }} /></i>
                            </span>
                          </div>
                        </div>
                      </div>
                    </div>
                    <div className="d-view" data-on={s.view === 'shelf' || undefined}>
                      <Shelf s={s} layout={layout} />
                    </div>
                  </div>
                  <div className="d-toast" data-on={s.landed || undefined}>
                    <span>{phone ? 'It’s on your shelf.' : `${TITLE} is on your shelf.`}</span>
                    <b>Read</b>
                  </div>
                </div>
              </div>
            </div>
          </div>
        );
      }}
    </Scene>
  );
}
