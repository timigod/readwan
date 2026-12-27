import type { Act } from '../stageshow/act';
import { Collapse } from '../stageshow/motion/Collapse';
import { Swap } from '../stageshow/motion/Swap';
import { Check } from '../stageshow/parts/Check';
import demons from '../art/cover-one-hundred-demons.webp';
import frankenstein from '../art/cover-frankenstein.webp';
import nemo from '../art/cover-little-nemo.webp';
import potion from '../art/cover-potion-of-flight.webp';
import qr from '../art/qr.svg';
import { Icon, Press } from './parts';
import { Scene } from './Scene';

/* Friends & Family: one link, one passkey, and a friend is reading. The owner keeps the keys. */

type Screen = 'waiting' | 'message' | 'join' | 'shelf';
interface Sharing {
  invite: boolean;
  copied: boolean;
  screen: Screen;
  passkey: 'none' | 'asking' | 'made';
  joined: boolean;
}
const START: Sharing = { invite: false, copied: false, screen: 'waiting', passkey: 'none', joined: false };
const END: Sharing = { ...START, screen: 'shelf', joined: true };

async function story(act: Act<Sharing>, phone: boolean) {
  await act.wait(700);
  await act.click('invite');
  await act.set({ invite: true });
  await act.wait(900);
  await act.click('copy');
  await act.set({ copied: true });
  await act.wait(900);
  await act.set({ screen: 'message' });
  await act.wait(900);
  await act.click('link');
  await act.set({ screen: 'join', invite: false });
  await act.wait(1300);
  await act.click('create');
  await act.set({ passkey: 'asking' });
  await act.wait(1100);
  await act.set({ passkey: 'made' });
  await act.wait(900);
  await act.set({ passkey: 'none', screen: 'shelf' });
  await act.wait(500);
  await act.set({ joined: true });
  await act.move(phone ? { x: 12, y: 660 } : { x: 806, y: 300 });
  await act.wait(500);
}

const SHELF = [
  [frankenstein, 'Frankenstein'],
  [nemo, 'Little Nemo'],
  [demons, 'One Hundred Demons'],
  [potion, 'The Potion of Flight'],
];

export function Friends() {
  return (
    <Scene<Sharing>
      name="friends"
      wide={{ w: 1200, h: 580 }}
      phone={{ w: 358, h: 700 }}
      from={START}
      end={END}
      pointer={{ wide: { x: 560, y: 420 }, compact: { x: 180, y: 260 } }}
      story={story}
      summary="The owner presses Invite a friend and copies a link that works once. Theo opens it, creates a passkey with a fingerprint and lands on the shelf. The owner now sees Theo’s device limit, the phone in use, and a button that revokes access."
    >
      {(s, _rect, layout) => (
        <div className="f-table" data-phone={layout === 'compact' || undefined}>
          <div className="m-case f-owner">
            <div className="m-paper">
              <div className="f-head">
                <b className="m-title">Friends &amp; invites</b>
                <Press name="invite" className="m-button">Invite a friend</Press>
              </div>
              <Collapse open={s.joined} reveal="drop">
                <div className="f-friend">
                  <b className="m-heading">Theo</b>
                  <div className="f-row">
                    <span>Device limit</span>
                    <span className="f-select">2 devices</span>
                  </div>
                  <div className="f-row">
                    <span>Theo’s phone<small>Last used today</small></span>
                    <u>Remove</u>
                  </div>
                  <span className="m-button line">Revoke access</span>
                </div>
              </Collapse>
              <div className="f-friend">
                <b className="m-heading">Maya</b>
                <div className="f-row">
                  <span>Device limit</span>
                  <span className="f-select">5 devices</span>
                </div>
                <div className="f-row">
                  <span>Maya’s tablet<small>Last used yesterday</small></span>
                  <u>Remove</u>
                </div>
              </div>
            </div>
            <div className="f-veil" data-on={s.invite || undefined} />
            <div className="m-paper m-sheet f-dialog" data-on={s.invite || undefined}>
              <header><b className="m-heading">Invite a friend</b><Icon name="close" /></header>
              <div className="f-link">
                <img src={qr} alt="" />
                <div>
                  <p>Only share this link with the person who will use it.</p>
                  <div className="f-copy">
                    <span><small>One-time link</small><b>books.example.com/invite</b></span>
                    <Press name="copy" className="m-button">
                      <Swap id={s.copied ? 'copied' : 'copy'}>{s.copied ? 'Copied' : 'Copy'}</Swap>
                    </Press>
                  </div>
                </div>
              </div>
            </div>
          </div>

          <div className="f-phone" data-on={s.screen !== 'waiting' || undefined}>
            <div className="m-paper f-screen" data-on={s.screen === 'message' || s.screen === 'waiting' || undefined}>
              <b className="m-heading">Messages</b>
              <p className="f-bubble">Come and read with me. This link is just for you.</p>
              <Press name="link" className="f-bubble"><u>books.example.com/invite</u></Press>
            </div>
            <div className="f-screen f-cloth" data-on={s.screen === 'join' || undefined}>
              <div className="m-paper f-inside">
                <b className="m-title">Join Readwan</b>
                <span className="f-field"><small>Your name</small><b>Theo</b></span>
                <Press name="create" className="m-button"><Icon name="key" />Create Passkey</Press>
                <p>Use your face, fingerprint or screen lock. There is no password.</p>
              </div>
            </div>
            <div className="m-paper f-screen" data-on={s.screen === 'shelf' || undefined}>
              <b className="m-title">Library</b>
              <div className="f-shelf">
                {SHELF.map(([src, title]) => (
                  <span key={title}><img src={src} alt="" /><small>{title}</small></span>
                ))}
              </div>
            </div>
            <div className="m-paper m-sheet f-passkey" data-on={s.passkey !== 'none' || undefined}>
              <Check on={s.passkey === 'made'} pending={s.passkey === 'asking'} size={44} />
              <Swap id={s.passkey === 'made' ? 'made' : 'asking'}>{s.passkey === 'made' ? 'Passkey created' : 'Touch the sensor'}</Swap>
            </div>
          </div>
        </div>
      )}
    </Scene>
  );
}
