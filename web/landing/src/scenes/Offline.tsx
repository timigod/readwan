import type { Act } from '../stageshow/act';
import { Swap } from '../stageshow/motion/Swap';
import { Check } from '../stageshow/parts/Check';
import demons from '../art/cover-one-hundred-demons.webp';
import frankenstein from '../art/cover-frankenstein.webp';
import nemo from '../art/cover-little-nemo.webp';
import potion from '../art/cover-potion-of-flight.webp';
import { Edge, Hud, Icon, Press } from './parts';
import { Scene } from './Scene';

/* Offline: a book saved while there is signal opens later without one, at the page it was left on. */

interface Travel {
  view: 'book' | 'shelf';
  contents: boolean;
  saved: 'no' | 'saving' | 'yes';
  offline: boolean;
}
const START: Travel = { view: 'book', contents: false, saved: 'no', offline: false };
const END: Travel = { view: 'book', contents: false, saved: 'yes', offline: true };

async function story(act: Act<Travel>, phone: boolean) {
  act.mark('start');
  await act.wait(900);
  await act.click('contents');
  await act.set({ contents: true });
  act.mark('contents');
  await act.wait(900);
  await act.click('save');
  await act.set({ saved: 'saving' });
  act.mark('saving');
  await act.wait(1100);
  await act.set({ saved: 'yes' });
  act.mark('saved');
  await act.wait(1200);
  await act.set({ contents: false });
  await act.wait(350);
  await act.click('back');
  await act.set({ view: 'shelf' });
  act.mark('shelf');
  await act.wait(1100);
  // The signal goes. What was not saved has to wait for it.
  await act.set({ offline: true });
  act.mark('offline');
  await act.wait(1800);
  await act.click('reopen');
  await act.set({ view: 'book' });
  act.mark('reopened');
  await act.wait(800);
  await act.move(phone ? { x: 300, y: 330 } : { x: 640, y: 330 });
  await act.wait(300);
}

const SHELF = [
  ['Frankenstein', 'Book', frankenstein],
  ['Little Nemo', 'Comic', nemo],
  ['One Hundred Demons', 'Manga', demons],
  ['The Potion of Flight', 'Webtoon', potion],
];

// Chapter five, from the page the scene's reader is on.
const PAGE = [
  'I passed the night wretchedly. Sometimes my pulse beat so quickly and hardly, that I felt the palpitation of every artery; at others, I nearly sank to the ground through languor and extreme weakness. Mingled with this horror, I felt the bitterness of disappointment; dreams that had been my food and pleasant rest for so long a space were now become a hell to me; and the change was so rapid, the overthrow so complete!',
  'Morning, dismal and wet, at length dawned, and discovered to my sleepless and aching eyes the church of Ingolstadt, its white steeple and clock, which indicated the sixth hour. The porter opened the gates of the court, which had that night been my asylum, and I issued into the streets, pacing them with quick steps, as if I sought to avoid the wretch whom I feared every turning of the street would present to my view. I did not dare return to the apartment which I inhabited, but felt impelled to hurry on, although drenched by the rain which poured from a black and comfortless sky.',
  'I continued walking in this manner for some time, endeavouring, by bodily exercise, to ease the load that weighed upon my mind. I traversed the streets, without any clear conception of where I was, or what I was doing.',
];

export function Offline() {
  return (
    <Scene<Travel>
      name="offline"
      wide={{ w: 760, h: 590 }}
      phone={{ w: 358, h: 604 }}
      below={600}
      from={START}
      end={END}
      pointer={{ wide: { x: 560, y: 380 }, compact: { x: 250, y: 400 } }}
      speed={1.1}
      story={story}
      summary="Frankenstein is saved offline from its contents. The connection drops, and books that were not saved turn grey. Frankenstein still opens at page 87, where it was left."
    >
      {(s, _rect, layout) => (
        <div className="o-stage" data-phone={layout === 'compact' || undefined}>
          <div className="m-case o-case">
            <div className="m-paper o-reader">
              <div className="o-view" data-on={s.view === 'book' || undefined}>
                <Hud title="Frankenstein" under="Chapter 5" back="back" name="contents" />
                <div className="o-text">
                  <div>{PAGE.map((text) => <p key={text.slice(0, 12)}>{text}</p>)}</div>
                </div>
                <div className="o-place">
                  <Edge at={0.32} />
                  <span><span>Page 87 of 272</span><span>32%</span></span>
                </div>
                <div className="o-line" data-on={s.offline || undefined}>
                  <Icon name="offline" />
                  Offline. Open at the page you left.
                </div>
                <div className="o-veil" data-on={s.contents || undefined} />
                <div className="m-paper m-sheet o-contents" data-on={s.contents || undefined}>
                  <b className="m-heading">Contents</b>
                  <Press name="save" className="o-save" data-state={s.saved}>
                    {s.saved === 'no' ? <Icon name="saved" /> : <Check on={s.saved === 'yes'} pending={s.saved === 'saving'} size={20} />}
                    <Swap id={s.saved}>{{ no: 'Save offline', saving: 'Saving', yes: 'Saved offline' }[s.saved]}</Swap>
                  </Press>
                  <span className="o-chapter">Chapter 4</span>
                  <span className="o-chapter on">Chapter 5</span>
                  <span className="o-chapter">Chapter 6</span>
                </div>
              </div>

              <div className="o-view o-library" data-on={s.view === 'shelf' || undefined}>
                <div className="o-masthead">
                  <b className="m-title">Library</b>
                  <span className="o-stamp" data-on={s.offline || undefined}><Icon name="offline" />Offline</span>
                </div>
                <div className="m-shelf">
                  {SHELF.map(([title, kind, src], i) => {
                    const away = s.offline && i > 0;
                    const cover = (
                      <>
                        <img src={src} alt="" />
                        <span>
                          <b>{title}</b>
                          <small>{i ? <Swap id={away ? 'away' : 'here'}>{away ? 'Needs a connection' : kind}</Swap> : 'Saved offline'}</small>
                        </span>
                      </>
                    );
                    return i ? <span key={title} data-away={away || undefined}>{cover}</span> : <Press key={title} name="reopen">{cover}</Press>;
                  })}
                </div>
              </div>
            </div>
          </div>
        </div>
      )}
    </Scene>
  );
}
