import type { CSSProperties } from 'react';
import type { Act } from '../stageshow/act';
import { Swap } from '../stageshow/motion/Swap';
import hound from '../art/cover-the-hound-of-the-baskervilles.webp';
import { Icon, Press } from './parts';
import { Scene } from './Scene';

/*
 * Find: part of a title is typed and one cover answers. Opened, it can be added to the library, says
 * how far it is on the way, and ends as a book to read. The scene never leaves Find.
 *
 * It is drawn as the app draws Find on a phone: the field, the five filters, covers three across with
 * a label on the cover for what is coming or here, and the sheet that opens for one title. The words
 * for each step on the way are the app's own. The numbers are the scene's. The book is real.
 */

interface Finding {
  query: string;
  found: boolean;
  open: boolean;
  asked: boolean;
  at: number;
  step: keyof typeof STEPS;
  /** The book is in the library. */
  landed: boolean;
}
const STEPS = {
  looking: 'Looking for a copy',
  coming: 'Downloading',
  checking: 'Checking file',
  adding: 'Adding to the library',
} as const;
const TITLE = 'The Hound of the Baskervilles';
const START: Finding = { query: '', found: false, open: false, asked: false, at: 0, step: 'looking', landed: false };
const END: Finding = { query: 'hound of the bask', found: true, open: true, asked: true, at: 100, step: 'adding', landed: true };

async function story(act: Act<Finding>) {
  act.mark('start');
  await act.wait(500);
  await act.click('field');
  await act.type('query', END.query, { interval: 34 });
  await act.wait(420);
  await act.set({ found: true });
  act.mark('found');
  await act.wait(1100);
  await act.click('card');
  await act.set({ open: true });
  act.mark('open');
  await act.wait(1200);
  await act.click('add');
  await act.set({ asked: true });
  act.mark('asked');
  await act.wait(900);
  await act.set({ step: 'coming', at: 12 });
  for (const at of [31, 54, 78, 97]) {
    await act.wait(360);
    await act.set({ at });
  }
  act.mark('coming');
  await act.wait(360);
  await act.set({ step: 'checking', at: 99 });
  await act.wait(520);
  await act.set({ step: 'adding', at: 100 });
  await act.wait(480);
  await act.set({ landed: true });
  act.mark('landed');
  await act.move({ x: 300, y: 250 });
  await act.wait(600);
}

const FILTERS = ['All', 'Books', 'Manga', 'Webtoons', 'Comics'];
const SIZE = { w: 358, h: 620 };

export function Find() {
  return (
    <Scene<Finding>
      name="find"
      wide={SIZE}
      phone={SIZE}
      only="phone"
      from={START}
      end={END}
      pointer={{ x: 230, y: 330 }}
      speed={1.05}
      story={story}
      summary="Part of a title is typed in Find, and one cover appears: The Hound of the Baskervilles, by Arthur Conan Doyle. It is opened and added to the library. It is marked On the way while it downloads. Then it is marked In library, with a Read button."
    >
      {(s) => {
        const state = s.landed ? 'here' : s.asked ? 'coming' : 'none';
        const tag = state === 'none' ? null : <b className="d-tag" data-tone={state}>{state === 'here' ? 'In library' : 'On the way'}</b>;
        return (
          <div className="d-stage" data-phone="">
            <div className="m-case d-case">
              <div className="m-paper d-app">
                <div className="d-main">
                  <Press name="field" className="d-field" data-cursor="ibeam" data-has={s.query ? '' : undefined}>
                    <Icon name="search" />
                    <span>{s.query || 'Title, series, or author'}</span>
                  </Press>
                  <span className="d-tabs">{FILTERS.map((name, i) => <span key={name} data-on={!i || undefined}>{name}</span>)}</span>
                  <div className="d-body">
                    <b className="m-heading d-empty" data-on={!s.found || undefined}>What would you like to read?</b>
                    <div className="d-grid" data-on={s.found || undefined}>
                      <Press name="card" className="d-card">
                        <span className="d-frame"><img src={hound} alt="" />{tag}</span>
                        <b>{TITLE}</b>
                        <small><span>Arthur Conan Doyle</span><span> · Book</span></small>
                      </Press>
                    </div>
                    <small className="d-credit" data-on={s.found || undefined}>Catalogue records from Open Library</small>
                  </div>
                </div>
                <div className="d-nav">
                  <span><Icon name="reading" />Reading</span>
                  <span><Icon name="library" />Library</span>
                  <span data-on=""><Icon name="search" />Find</span>
                  <span><Icon name="account" />Account</span>
                </div>
                <span className="d-shade" data-on={s.open || undefined} />
                <div className="m-sheet d-sheet" data-on={s.open || undefined}>
                  <span className="d-sheet-head"><b className="m-heading">{TITLE}</b><Icon name="close" /></span>
                  <div className="d-plate">
                    <span className="d-frame"><img src={hound} alt="" /></span>
                    <div className="d-facts">
                      <b>Arthur Conan Doyle</b>
                      <small>1902 · Book</small>
                      <span className="d-state">{tag}</span>
                      <div className="d-act" data-state={state}>
                        <Press name="add" className="m-button d-add">Add to library</Press>
                        <span className="d-way">
                          <small><Swap id={s.step}>{STEPS[s.step]}</Swap><span>{s.at}%</span></small>
                          <i data-idle={s.step === 'looking' || undefined}><i style={{ transform: `scaleX(${s.at / 100})` } as CSSProperties} /></i>
                        </span>
                        <span className="m-button d-read">Read</span>
                      </div>
                    </div>
                  </div>
                  <p className="d-blurb">Sir Charles Baskerville is found dead on Dartmoor, with the footprints of a gigantic hound beside him. Sherlock Holmes and Dr. Watson are asked to protect his heir from an old family curse.</p>
                  <small className="d-source">Source: Open Library</small>
                </div>
              </div>
            </div>
          </div>
        );
      }}
    </Scene>
  );
}
