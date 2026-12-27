import type { Act } from '../stageshow/act';
import { Collapse } from '../stageshow/motion/Collapse';
import { Swap } from '../stageshow/motion/Swap';
import { Check } from '../stageshow/parts/Check';
import demons from '../art/cover-one-hundred-demons.webp';
import frankenstein from '../art/cover-frankenstein.webp';
import nemo from '../art/cover-little-nemo.webp';
import potion from '../art/cover-potion-of-flight.webp';
import qr from '../art/qr.svg';
import { Icon, Press, type IconName } from './parts';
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
  await act.wait(120);
  await act.click('invite');
  await act.set({ invite: true });
  await act.wait(560);
  await act.click('copy');
  await act.set({ copied: true });
  await act.wait(420);
  await act.set({ screen: 'message' });
  await act.wait(700);
  await act.click('link');
  await act.set({ screen: 'join', invite: false });
  await act.wait(760);
  await act.click('create');
  await act.set({ passkey: 'asking' });
  await act.wait(700);
  await act.set({ passkey: 'made' });
  await act.wait(640);
  await act.set({ passkey: 'none', screen: 'shelf' });
  await act.wait(320);
  await act.set({ joined: true });
  await act.move(phone ? { x: 12, y: 660 } : { x: 806, y: 300 });
  await act.wait(260);
}

const SHELF = [
  [frankenstein, 'Frankenstein'],
  [nemo, 'Little Nemo'],
  [demons, 'One Hundred Demons'],
  [potion, 'The Potion of Flight'],
];

/** A friend's card, as the owner's account has it. */
function Friend({ name, device, icon, used, limit }: { name: string; device: string; icon: IconName; used: string; limit: string }) {
  return (
    <div className="f-friend">
      <b className="m-heading">{name}</b>
      <div className="f-row">
        <Icon name={icon} />
        <span>{device}<small>{used}</small></span>
        <b>Remove</b>
      </div>
      <div className="f-row">
        <Icon name="devices" />
        <span>Device limit</span>
        <span className="f-select">{limit}<Icon name="down" /></span>
      </div>
      <div className="f-row f-end">
        <b>Recovery link</b>
        <b>Revoke access</b>
      </div>
    </div>
  );
}

export function Friends() {
  return (
    <Scene<Sharing>
      name="friends"
      wide={{ w: 1200, h: 580 }}
      phone={{ w: 358, h: 700 }}
      from={START}
      end={END}
      pointer={{ wide: { x: 560, y: 420 }, compact: { x: 180, y: 260 } }}
      speed={1.35}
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
                <Friend name="Theo" device="iPhone" icon="phone" used="Safari, last used today" limit="2 devices" />
              </Collapse>
              <Friend name="Maya" device="iPad" icon="tablet" used="Safari, last used yesterday" limit="5 devices" />
            </div>
            <div className="f-veil" data-on={s.invite || undefined} />
            <div className="m-paper m-sheet f-dialog" data-on={s.invite || undefined}>
              <header><b className="m-heading">Invite a friend</b><Icon name="close" /></header>
              <div className="f-link">
                <img src={qr} alt="" />
                <div>
                  <p>Send this link to Theo. It works once, for 7 days.</p>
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
