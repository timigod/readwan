import type { Act } from '../stageshow/act';
import { Collapse } from '../stageshow/motion/Collapse';
import { Swap } from '../stageshow/motion/Swap';
import { Check } from '../stageshow/parts/Check';
import calculus from '../art/cover-calculus-made-easy.webp';
import blackjack from '../art/cover-black-jack.webp';
import frankenstein from '../art/cover-frankenstein.webp';
import hound from '../art/cover-the-hound-of-the-baskervilles.webp';
import nemo from '../art/cover-little-nemo.webp';
import potion from '../art/cover-potion-of-flight.webp';
import qr from '../art/qr.svg';
import { Icon, Press, type IconName } from './parts';
import { Scene } from './Scene';

/*
 * Friends & Family: one link, one passkey, and a friend is reading. The owner keeps the keys.
 *
 * Two places take part: the owner's account, and Theo's phone. A wide page shows them side by side,
 * the phone arriving when the link does. A phone shows one at a time, and a small marker above
 * says whose screen it is.
 */

interface Sharing {
  /** What the owner's card shows. */
  view: 'list' | 'invite';
  copied: boolean;
  /** The link has reached Theo. */
  sent: boolean;
  /** Whose screen a phone shows. */
  front: 'owner' | 'theo';
  screen: 'join' | 'shelf';
  passkey: 'none' | 'asking' | 'made';
  joined: boolean;
}
const START: Sharing = { view: 'list', copied: false, sent: false, front: 'owner', screen: 'join', passkey: 'none', joined: false };
const END: Sharing = { ...START, sent: true, screen: 'shelf', joined: true };

async function story(act: Act<Sharing>, phone: boolean) {
  act.mark('start');
  await act.wait(700);
  await act.click('invite');
  await act.set({ view: 'invite' });
  act.mark('invite');
  await act.wait(1200);
  await act.click('copy');
  await act.set({ copied: true });
  act.mark('copied');
  await act.wait(900);

  // The link arrives, and Theo opens it.
  await act.set({ sent: true, front: 'theo' });
  act.mark('join');
  await act.wait(1500);
  await act.click('create');
  await act.set({ passkey: 'asking' });
  act.mark('asking');
  await act.wait(1100);
  await act.set({ passkey: 'made' });
  act.mark('passkey');
  await act.wait(1100);
  await act.set({ screen: 'shelf' });
  act.mark('shelf');
  await act.wait(1600);

  // Back with the owner, who now has Theo on the list.
  await act.set({ front: 'owner', view: 'list', passkey: 'none', copied: false });
  act.mark('back');
  await act.wait(phone ? 800 : 500);
  await act.set({ joined: true });
  act.mark('joined');
  await act.move(phone ? { x: 330, y: 570 } : { x: 770, y: 600 });
  await act.wait(500);
}

const SHELF = [
  [frankenstein, 'Frankenstein', 'Book'],
  [calculus, 'Calculus Made Easy', 'PDF'],
  [nemo, 'Little Nemo', 'Comic'],
  [potion, 'The Potion of Flight', 'Webtoon'],
  [blackjack, 'Give My Regards to Black Jack', 'Manga'],
  [hound, 'The Hound of the Baskervilles', 'Book'],
];
const TABS = ['All', 'Books', 'Manga', 'Webtoons', 'Comics'];

/** A friend, as the owner's account has them: the device in use, the limit, and the two ways to step in. */
function Friend({ name, device, icon, used, limit }: { name: string; device: string; icon: IconName; used: string; limit: string }) {
  return (
    <div className="f-friend">
      <b className="f-name">{name}</b>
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
      wide={{ w: 1200, h: 716 }}
      phone={{ w: 358, h: 602 }}
      from={START}
      end={END}
      pointer={{ wide: { x: 640, y: 470 }, compact: { x: 210, y: 470 } }}
      speed={1.1}
      story={story}
      summary="The owner presses Invite a friend and copies a link that works once. Theo opens it on his phone, creates a passkey with his face and lands in the library. The owner now sees Theo on the list, with his phone, his device limit, and a button that revokes access."
    >
      {(s, _rect, layout) => (
        <div className="f-stage" data-phone={layout === 'compact' || undefined} data-sent={s.sent || undefined} data-front={s.front}>
          <div className="f-where">
            <span data-on={s.front === 'owner' || undefined}>Your server</span>
            <span data-on={s.front === 'theo' || undefined}>Theo’s phone</span>
          </div>

          <div className="f-owner">
            <span className="f-label">Your server</span>
            <div className="m-object f-card" data-view={s.view} data-joined={s.joined || undefined}>
              <div className="f-view" data-on={s.view === 'list' || undefined}>
                <div className="f-head">
                  <b className="m-title">Friends &amp; invites</b>
                  <Press name="invite" className="m-button">Invite a friend</Press>
                </div>
                <Collapse open={s.joined} reveal="drop">
                  <Friend name="Theo" device="iPhone" icon="phone" used="Safari, last used today" limit="2 devices" />
                </Collapse>
                <Friend name="Maya" device="iPad" icon="tablet" used="Safari, last used yesterday" limit="5 devices" />
              </div>
              <div className="f-view f-invite" data-on={s.view === 'invite' || undefined}>
                <div className="f-head">
                  <b className="m-title">Invite a friend</b>
                  <Icon name="close" />
                </div>
                <div className="f-link">
                  <img src={qr} alt="" />
                  <span className="f-say">Send this link to Theo. It works once, for 7 days.</span>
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

          <div className="f-theo">
            <span className="f-label">Theo’s phone</span>
            <div className="m-phone">
              <div className="m-screen f-join" data-on={s.screen === 'join' || undefined}>
                <div className="f-plate">
                  <b className="m-title">Join Readwan</b>
                  <span className="f-field"><small>Your name</small><b>Theo</b></span>
                  <Press name="create" className="m-button f-create" data-state={s.passkey}>
                    {s.passkey === 'none' ? <Icon name="key" /> : <Check on={s.passkey === 'made'} pending={s.passkey === 'asking'} size={18} />}
                    <Swap id={s.passkey}>{{ none: 'Create Passkey', asking: 'Checking your face', made: 'Passkey created' }[s.passkey]}</Swap>
                  </Press>
                  <span className="f-quiet">You sign in with your face, fingerprint or screen lock. There is no password.</span>
                </div>
                <span className="f-address"><Icon name="lock" />books.example.com</span>
              </div>
              <div className="m-screen f-library" data-on={s.screen === 'shelf' || undefined}>
                <b className="m-title">Library</b>
                <span className="f-search"><Icon name="search" />Title or author</span>
                <span className="f-tabs">{TABS.map((name, i) => <span key={name} data-on={!i || undefined}>{name}</span>)}</span>
                <div className="f-grid">
                  {SHELF.map(([src, title, kind]) => (
                    <span key={title}><img src={src} alt="" /><b>{title}</b><small>{kind}</small></span>
                  ))}
                </div>
                <span className="f-nav">
                  <span><Icon name="reading" />Reading</span>
                  <span data-on=""><Icon name="library" />Library</span>
                  <span><Icon name="account" />Account</span>
                </span>
              </div>
              <span className="m-island" data-on={(s.passkey !== 'none' && s.screen === 'join') || undefined}>
                <Icon name={s.passkey === 'made' ? 'check' : 'face'} />
              </span>
            </div>
          </div>
        </div>
      )}
    </Scene>
  );
}
