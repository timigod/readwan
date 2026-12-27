import type { Act } from '../stageshow/act';
import { Collapse } from '../stageshow/motion/Collapse';
import { Swap } from '../stageshow/motion/Swap';
import demons from '../art/cover-one-hundred-demons.webp';
import frankenstein from '../art/cover-frankenstein.webp';
import nemo from '../art/cover-little-nemo.webp';
import potion from '../art/cover-potion-of-flight.webp';
import { Edge, Icon, Press, type IconName } from './parts';
import { Scene } from './Scene';

/* Offline & E-Readers: a saved book opens where it was left, and it can leave for another reader. */

interface Travel {
  view: 'book' | 'shelf';
  contents: boolean;
  saved: 'no' | 'saving' | 'yes';
  offline: boolean;
}
const START: Travel = { view: 'book', contents: false, saved: 'no', offline: false };
const END: Travel = { view: 'book', contents: false, saved: 'yes', offline: true };

async function story(act: Act<Travel>, phone: boolean) {
  await act.wait(120);
  await act.click('contents');
  await act.set({ contents: true });
  await act.wait(420);
  await act.click('save');
  await act.set({ saved: 'saving' });
  await act.wait(620);
  await act.set({ saved: 'yes' });
  await act.wait(620);
  await act.click('back');
  await act.set({ view: 'shelf', contents: false });
  await act.wait(620);
  await act.set({ offline: true });
  await act.wait(1050);
  await act.click('reopen');
  await act.set({ view: 'book' });
  await act.wait(560);
  await act.move(phone ? { x: 330, y: 400 } : { x: 700, y: 420 });
  await act.wait(180);
}

const SHELF = [
  ['Frankenstein', 'Book', frankenstein],
  ['Little Nemo', 'Comic', nemo],
  ['One Hundred Demons', 'Manga', demons],
  ['The Potion of Flight', 'Webtoon', potion],
];
const CARDS: [IconName, string, string][] = [
  ['kindle', 'Send to Kindle', 'Choose your EPUB or PDF in Amazon’s Send to Kindle.'],
  ['books', 'Apple Books', 'Open the same file on your iPhone, iPad or Mac.'],
  ['kobo', 'KOReader', 'Browse your library on an e-reader and keep your place.'],
];

export function Offline() {
  return (
    <Scene<Travel>
      name="offline"
      wide={{ w: 1200, h: 540 }}
      phone={{ w: 358, h: 760 }}
      from={START}
      end={END}
      pointer={{ wide: { x: 500, y: 400 }, compact: { x: 180, y: 330 } }}
      speed={1.35}
      story={story}
      summary="Frankenstein is saved offline from its contents page. The connection drops, and books that were not saved turn grey. Frankenstein still opens at page 87, where it was left. Beside it are three other ways to read: Send to Kindle, Apple Books and KOReader."
    >
      {(s, _rect, layout) => (
        <div className="o-table" data-phone={layout === 'compact' || undefined}>
          <div className="m-case o-tablet">
            <div className="m-paper">
              <div className="o-view" data-on={s.view === 'book' || undefined}>
                <div className="o-hud">
                  <Press name="back"><Icon name="back" /></Press>
                  <Press name="contents" className="o-name"><b>Frankenstein</b><small>Contents</small></Press>
                  <span className="o-aa">Aa</span>
                </div>
                <div className="o-text">
                  <p>
                    I passed the night wretchedly. Sometimes my pulse beat so quickly and hardly, that I felt the palpitation of
                    every artery; at others, I nearly sank to the ground through languor and extreme weakness.
                  </p>
                  <p>
                    Morning, dismal and wet, at length dawned, and discovered to my sleepless and aching eyes the church of
                    Ingolstadt, its white steeple and clock, which indicated the sixth hour. The porter opened the gates of the court, which had that night been
                    my asylum, and I issued into the streets, pacing them with quick steps.
                  </p>
                </div>
                <div className="o-place">
                  <Edge at={0.32} />
                  <span><span>Page 87 of 272</span><span>Chapter 5</span></span>
                </div>
              </div>
              <div className="o-view o-library" data-on={s.view === 'shelf' || undefined}>
                <b className="m-title">Library</b>
                <div className="f-shelf">
                  {SHELF.map(([title, kind, src], i) => {
                    const away = s.offline && i > 0;
                    const cover = <><img src={src} alt="" /><b>{title}</b><small>{away ? 'Needs a connection' : i ? kind : 'Saved offline'}</small></>;
                    return i ? <span key={title} data-away={away || undefined}>{cover}</span> : <Press key={title} name="reopen">{cover}</Press>;
                  })}
                </div>
              </div>
              <div className="o-stamp" data-on={(s.offline && s.view === 'shelf') || undefined}><Icon name="offline" />Offline</div>
              <div className="m-paper m-sheet o-contents" data-on={s.contents || undefined}>
                <b className="m-heading">Contents</b>
                <Press name="save" className="o-save">
                  <Icon name="saved" />
                  <Swap id={s.saved}>{{ no: 'Save offline', saving: 'Saving', yes: 'Saved offline' }[s.saved]}</Swap>
                </Press>
                <span className="o-chapter">Chapter 4</span>
                <span className="o-chapter on">Chapter 5</span>
                <span className="o-chapter">Chapter 6</span>
              </div>
              <Collapse open={s.offline && s.view === 'book'} className="o-line">
                <span><Icon name="offline" />Offline. Open at the page you left.</span>
              </Collapse>
            </div>
          </div>
          <div className="o-cards">
            {CARDS.map(([icon, title, text]) => (
              <div key={title} className="o-card">
                <Icon name={icon} />
                <span><b className="m-heading">{title}</b>{text}</span>
              </div>
            ))}
          </div>
        </div>
      )}
    </Scene>
  );
}
