import type { CSSProperties } from 'react';
import type { Act } from '../stageshow/act';
import { Collapse } from '../stageshow/motion/Collapse';
import nemo from '../art/nemo.webp';
import { Brace, Edge, Icon, Press } from './parts';
import { Scene } from './Scene';

/*
 * Ask: hold a word and its meaning is there at once. Choose a passage and ask about it, and the answer
 * stops at your place in the book. What was said stays beside the text as a brace in the margin. In a
 * comic the same hold takes a panel.
 *
 * It is drawn as the product draws it: the mark for asking, the slip of paper laid in the book, and
 * the line under its title that says where the answers stop. The meaning of the word is the one in
 * the dictionary the app carries, and both answers were written by hand from the pages themselves.
 */

interface Asking {
  view: 'book' | 'comic';
  word: boolean;
  picked: number;
  bar: boolean;
  held: boolean;
  tools: boolean;
  slip: boolean;
  /** What the slip is about. It is kept while the slip leaves, so it leaves whole. */
  about: 'passage' | 'panel';
  draft: string;
  turn: 'none' | 'asked' | 'answered';
  kept: boolean;
}

const BEFORE_WORD =
  'Morning, dismal and wet, at length dawned, and discovered to my sleepless and aching eyes the church of Ingolstadt, its white steeple and clock, which indicated the sixth hour. The porter opened the gates of the court, which had that night been my ';
const WORD = 'asylum';
const BEFORE_PICK = ', and I issued into the streets, pacing them with quick steps, as if I sought to avoid ';
const PICK = 'the wretch whom I feared every turning of the street would present to my view';
const AFTER_PICK =
  '. I did not dare return to the apartment which I inhabited, but felt impelled to hurry on, although drenched by the rain which poured from a black and comfortless sky.';
const EARLIER =
  'I passed the night wretchedly. Sometimes my pulse beat so quickly and hardly, that I felt the palpitation of every artery; at others, I nearly sank to the ground through languor and extreme weakness. Mingled with this horror, I felt the bitterness of disappointment; dreams that had been my food and pleasant rest for so long a space were now become a hell to me; and the change was so rapid, the overthrow so complete!';
const NEXT =
  'I continued walking in this manner for some time, endeavouring, by bodily exercise, to ease the load that weighed upon my mind. I traversed the streets, without any clear conception of where I was, or what I was doing. My heart palpitated in the sickness of fear; and I hurried on with irregular steps, not daring to look about me:';
const LATER =
  'Continuing thus, I came at length opposite to the inn at which the various diligences and carriages usually stopped. Here I paused, I knew not why; but I remained some minutes with my eyes fixed on a coach that was coming towards me from the other end of the street.';

const QUESTION = 'Does it come after him?';
const INKS = ['straw', 'sage', 'slate', 'rose'];
// The panel that is held: the second on the page, as shares of it.
const PANEL = [0.005, 0.168, 0.493, 0.166];
const NEMO = { w: 1400, h: 1912 };
const pc = (n: number) => `${n * 100}%`;

const START: Asking = { view: 'book', word: false, picked: 0, bar: false, held: false, tools: false, slip: false, about: 'passage', draft: '', turn: 'none', kept: false };
const END: Asking = { ...START, view: 'comic', picked: PICK.length, kept: true, held: true, slip: true, about: 'panel', turn: 'answered' };

async function story(act: Act<Asking>, phone: boolean) {
  /** Press and stay down, as a finger does to choose something. */
  const hold = async (name: string) => {
    const at = act.center(name);
    await act.move(at);
    await act.drag({ x: at.x + 1, y: at.y }, undefined, { duration: 460, cursor: 'preserve' });
  };

  // A word: its meaning, from the dictionary on the device.
  act.mark('start');
  await act.wait(900);
  if (phone) await hold('word');
  else await act.click('word', { double: true });
  await act.set({ word: true });
  act.mark('word');
  await act.wait(2300);
  await act.set({ word: false });
  await act.wait(350);

  // A passage, and a question the book has not answered yet.
  const from = act.rect('pick-from');
  const to = act.rect('pick-to');
  await act.move({ x: from.x, y: from.y + from.height / 2 });
  await act.drag({ x: to.x, y: to.y + to.height / 2 }, (at) => {
    const picked = act.caret('passage', at) - (BEFORE_WORD + WORD + BEFORE_PICK).length;
    act.put({ picked: Math.max(0, Math.min(PICK.length, picked)) });
  }, { duration: phone ? 1000 : 900 });
  await act.set({ picked: PICK.length, bar: true });
  act.mark('passage');
  await act.wait(1000);
  await act.click('ask');
  await act.set({ bar: false, slip: true, about: 'passage', turn: 'none', draft: '' });
  act.mark('slip');
  await act.wait(1300);
  await act.click('line');
  await act.type('draft', QUESTION, { interval: 42 });
  act.mark('typed');
  await act.wait(500);
  await act.click('send');
  await act.set({ turn: 'asked' });
  await act.set({ draft: '' });
  act.mark('asking');
  await act.wait(1500);
  await act.set({ turn: 'answered' });
  act.mark('answer');
  await act.wait(2800);
  // Put away, it stays: one colour, and one brace in the margin.
  await act.click('shut');
  await act.set({ slip: false, kept: true });
  act.mark('kept');
  await act.wait(1600);

  // A panel: the same hold, and the rest of the page falls back.
  await act.set({ view: 'comic' });
  await act.set({ turn: 'none', about: 'panel' });
  act.mark('comic');
  await act.wait(900);
  await hold('panel');
  await act.set({ held: true, tools: true });
  act.mark('held');
  await act.wait(1100);
  await act.click('ask-panel');
  await act.set({ tools: false, slip: true });
  act.mark('panel-slip');
  await act.wait(1100);
  await act.click('suggest');
  await act.set({ turn: 'asked' });
  act.mark('looking');
  await act.wait(1400);
  await act.set({ turn: 'answered' });
  act.mark('panel-answer');
  await act.wait(700);
  // The pointer rests on the slip's empty paper, clear of the words.
  await act.move(phone ? { x: 300, y: 250 } : { x: 850, y: 480 });
  await act.wait(300);
}

const SLIPS = {
  passage: {
    line: 'Ask about this passage, or write a note',
    suggests: ['Who is the wretch?', 'Why is he out in the rain?'],
    asked: QUESTION,
    looking: 'Reading back',
  },
  panel: {
    line: 'Ask about this panel, or write a note',
    suggests: ['Who is at his bed?', 'What does the caption say?'],
    asked: 'Who is at his bed?',
    looking: 'Looking',
  },
};

/** The slip of paper a conversation is written on. It never fills the screen, and it is always about something. */
function Slip({ s }: { s: Asking }) {
  const { line, suggests, asked, looking } = SLIPS[s.about];
  const [x, y, w, h] = PANEL;
  const limit = <span className="a-limit">No spoilers past here</span>;
  return (
    <div className="a-slip" data-target="slip" data-on={s.slip || undefined} data-about={s.about}>
      <div className="m-sheet a-paper">
        {s.about === 'passage' ? (
          <div className="a-about">
            <Brace />
            <div>
              <b className="a-quote"><mark>{PICK}</mark></b>
              <span className="a-cue">Page 87 · {limit}</span>
            </div>
            <Press name="shut" className="a-shut"><Icon name="close" /></Press>
          </div>
        ) : (
          <div className="a-about a-about-panel">
            <span
              className="a-crop"
              style={{
                '--ar': (w * NEMO.w) / (h * NEMO.h),
                backgroundImage: `url(${nemo})`,
                backgroundSize: `${100 / w}% ${100 / h}%`,
                backgroundPosition: `${(x / (1 - w)) * 100}% ${(y / (1 - h)) * 100}%`,
              } as CSSProperties}
            />
            <div>
              <b className="a-heading">Page 1</b>
              <span className="a-cue">{limit}</span>
            </div>
            <span className="a-shut"><Icon name="close" /></span>
          </div>
        )}
        <div className="a-talk">
          {s.turn === 'none' ? (
            <div className="a-suggests">
              {suggests.map((ask, i) => (
                <span key={ask} className="a-suggest" data-target={i ? undefined : 'suggest'} data-cursor={i ? undefined : 'hand'}>
                  {ask}
                  <Icon name="forward" />
                </span>
              ))}
            </div>
          ) : (
            <div className="a-turn">
              <span className="a-q">{asked}</span>
              {s.turn === 'asked' ? (
                <span className="a-looking">{looking}<i /></span>
              ) : s.about === 'passage' ? (
                <>
                  <span className="a-a">
                    Not so far. He last saw it at his bedside, reaching for him <span className="a-cite">p. 86</span>. He ran down to the courtyard and has listened for it all night.
                  </span>
                  <span className="a-past">Look past page 87</span>
                </>
              ) : (
                <span className="a-a">
                  An Oomp, a messenger from Slumberland. King Morpheus has sent for Nemo, and the Oomp has brought a spotted night horse to carry him.
                </span>
              )}
            </div>
          )}
        </div>
        <div className="a-write">
          <Press name="line" className="a-line" data-has={s.draft ? '' : undefined}>
            {s.draft || line}
          </Press>
          <Collapse open={Boolean(s.draft)}>
            <div className="a-send">
              <span className="a-note">Note</span>
              <Press name="send" className="m-button"><Icon name="margin" />Ask</Press>
            </div>
          </Collapse>
        </div>
      </div>
    </div>
  );
}

export function Ask() {
  return (
    <Scene<Asking>
      name="ask"
      wide={{ w: 1200, h: 728 }}
      phone={{ w: 358, h: 640 }}
      from={START}
      end={END}
      pointer={{ wide: { x: 700, y: 540 }, compact: { x: 220, y: 470 } }}
      speed={1.05}
      story={story}
      summary="In Frankenstein, a word is held and its meaning appears at once, from the dictionary on the device. A passage is chosen and a question is asked about it. The answer uses the book only as far as page 87, and offers to look further. Put away, the conversation stays as a brace in the margin. In Little Nemo, a panel is held, and a question about it is answered beside the page."
    >
      {(s, rect, layout) => {
        const phone = layout === 'compact';
        const line = phone ? 26 : 28;
        const reader = rect('reader');
        const book = rect('book');
        const leaf = rect('leaf');
        const word = rect('word');
        const pick = rect('picked');
        const panel = rect('panel');
        const card = rect('card');
        // Paper laid over words starts and ends between two lines, so no line is ever cut in half.
        // Every line on the page is one step of the same grid, counted from the top of the leaf.
        const below = (words: { y: number; height: number }) =>
          leaf.y + (Math.floor((words.y + words.height / 2 - leaf.y) / line) + 1) * line + 1 - reader.y;
        const whole = (height: number) => Math.ceil((height - 1) / line) * line - 2;
        const end = rect('pick-to');
        // On a phone the page moves up, so what the slip is about sits above it. It moves by whole
        // lines: the last line of the passage ends where the slip begins.
        const view = rect('view');
        const slip = rect('slip');
        const lift = phone && s.slip && s.about === 'passage' ? Math.max(0, view.y + (below(end) + reader.y - 1 - book.y) - slip.y) : 0;
        const comic = s.view === 'comic';
        const [px, py, pw, ph] = PANEL;
        return (
          <div className="a-stage" data-phone={phone || undefined}>
            <div className="m-case a-case">
              <div className="m-paper a-reader" data-target="reader">
                <div className="a-hud">
                  <span><Icon name="back" /></span>
                  <span className="m-hud-name">
                    <b>{comic ? (phone ? 'Little Nemo' : 'Little Nemo in Slumberland') : 'Frankenstein'}</b>
                    <small>{comic ? 'Winsor McCay' : 'Chapter 5'}</small>
                  </span>
                  <span className="a-tools">
                    <span className="a-ask"><Icon name="margin" />Ask</span>
                    <span><Icon name="bookmark" /></span>
                    <span className="m-hud-aa">Aa</span>
                  </span>
                </div>

                <div className="a-room">
                  <div className="a-view" data-target="view" data-on={!comic || undefined}>
                    <div className="a-book" data-target="book" style={{ transform: `translateY(${-lift}px)` }}>
                      <div className="a-leaf a-verso" data-target="leaf">
                        <div data-words>
                          <p className="a-earlier">{EARLIER}</p>
                          <p data-target="passage" data-cursor="ibeam">
                            {BEFORE_WORD}
                            <span className="a-word" data-target="word" data-on={s.word || undefined}>{WORD}</span>
                            {BEFORE_PICK}
                            <span className="r-at" data-target="pick-from" />
                            <mark data-target="picked" data-kept={s.kept || undefined}>{PICK.slice(0, s.picked)}</mark>
                            {PICK.slice(s.picked)}
                            <span className="r-at" data-target="pick-to" />
                            {AFTER_PICK}
                          </p>
                          <p className="a-next">{NEXT}</p>
                        </div>
                      </div>
                      <div className="a-leaf a-recto">
                        <p>{NEXT}</p>
                        <p className="r-verse">
                          “Like one who, on a lonely road,<br />
                          Doth walk in fear and dread,<br />
                          And, having once turned round, walks on,<br />
                          And turns no more his head;<br />
                          Because he knows a frightful fiend<br />
                          Doth close behind him tread.”
                        </p>
                        <p>{LATER}</p>
                      </div>
                      <Brace kept={s.kept} style={{ left: leaf.x - book.x - (phone ? 15 : 20), top: pick.y - book.y, height: pick.height }} />
                    </div>
                    <span className="a-shade" data-on={lift > 0 || undefined} />
                  </div>

                  <div className="a-view" data-on={comic || undefined}>
                    <div className="a-page">
                      <img src={nemo} alt="" />
                      <span className="a-pick" data-target="panel" data-on={s.held || undefined} style={{ left: pc(px), top: pc(py), width: pc(pw), height: pc(ph) }}>
                        <i /><i /><i /><i />
                      </span>
                    </div>
                  </div>
                </div>

                <div className="a-foot"><Edge at={comic ? 0.08 : 0.32} /></div>

                <div
                  className="m-sheet a-pop a-card"
                  data-target="card"
                  data-on={s.word || undefined}
                  style={{
                    top: below(word),
                    minHeight: whole(card.height),
                    ...(phone ? {} : { left: Math.max(24, word.x + word.width / 2 - 170 - reader.x) }),
                  }}
                >
                  <span className="a-headword"><b>asylum</b><i>noun</i></span>
                  <ol className="a-senses">
                    <li>A place of shelter or protection.</li>
                    <li>An institution once used to house people needing care.</li>
                  </ol>
                  <span className="a-suggest">What does it mean here?<Icon name="forward" /></span>
                  <span className="a-inks">
                    {INKS.map((ink) => <span key={ink} className="a-ink"><i style={{ background: `var(--hl-${ink})` }} /></span>)}
                    <span className="a-text">Note</span>
                    <span className="a-text"><Icon name="margin" />Ask</span>
                  </span>
                </div>

                <div
                  className="m-sheet a-pop a-bar"
                  data-on={s.bar || undefined}
                  style={{ top: below(end), height: line * 2 - 2, left: leaf.x - reader.x - 8, width: leaf.width + 16 }}
                >
                  {INKS.map((ink) => <span key={ink} className="a-ink"><i style={{ background: `var(--hl-${ink})` }} /></span>)}
                  <span className="a-text">Note</span>
                  <Press name="ask" className="a-text"><Icon name="margin" />Ask</Press>
                </div>

                <div className="m-sheet a-pop a-bar a-panel-bar" data-on={s.tools || undefined} style={{ left: panel.x - reader.x, top: panel.y + panel.height + 16 - reader.y }}>
                  <span className="a-text">Note</span>
                  <Press name="ask-panel" className="a-text"><Icon name="margin" />Ask</Press>
                </div>

                <Slip s={s} />
              </div>
            </div>
          </div>
        );
      }}
    </Scene>
  );
}
