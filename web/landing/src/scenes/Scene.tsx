import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { Stopped, type Act, type Script } from '../stageshow/act';
import { useReducedMotion } from '../stageshow/reduced-motion';
import { Stage, type StageProps } from '../stageshow/stage';
import { Icon } from './parts';

/*
 * One scene is one Stageshow stage. It waits until two fifths of it are in view, plays once, and rests on
 * its finished picture with a small "Replay". With reduced motion the finished picture is all there
 * is. Nothing in it can be pressed: the words for a screen reader are in `summary`.
 *
 * A scene has two drawings, one for a wide room and one for a narrow one. A room narrower than
 * `below` gets the narrow drawing, at its own size or a little larger.
 *
 * The page's own HTML already holds the opening picture of each scene, in both drawings, sized by
 * CSS alone. So a scene is never an empty plate: not before the script arrives, and not without it.
 */
type Size = { w: number; h: number };
type Layout = 'wide' | 'compact';

export interface SceneProps<S extends object> {
  name: string;
  wide: Size;
  phone: Size;
  /** A room narrower than this gets the phone drawing. */
  below?: number;
  /** The scene has one drawing, a phone's, whatever the room. */
  only?: 'phone';
  from: S;
  end: S;
  /** Where the pointer waits. Left out, the scene has none. */
  pointer?: NonNullable<StageProps<S>['cursor']>['at'];
  /** Above 1 plays faster. */
  speed?: number;
  story: (act: Act<S>, phone: boolean) => Promise<void>;
  /** Changes when the scene has another story to tell: it starts over with it. */
  take?: string | number;
  /** The scene's own object stands on the page, with no plate under it. */
  bare?: boolean;
  summary: string;
  /** Words under the picture, beside Replay. */
  caption?: ReactNode;
  children: StageProps<S>['children'];
}

/** How much of a scene, or of the screen if that is shorter, has to be showing before it plays. */
const SHOWING = 0.4;
/** Before anything is measured, nothing has a place. What needs one is not showing yet. */
const NOWHERE = { x: 0, y: 0, width: 0, height: 0 };
const nowhere = () => NOWHERE;

/** Opens as soon as a visitor has scrolled to the scene. */
function useSeen(frame: { current: HTMLElement | null }) {
  const seen = useRef<{ now: boolean; tell: (() => void)[] }>({ now: false, tell: [] });
  useEffect(() => {
    const watch = new IntersectionObserver(
      ([entry]) => {
        const room = Math.min(entry.boundingClientRect.height, innerHeight);
        seen.current.now = entry.intersectionRect.height >= room * SHOWING;
        if (seen.current.now) seen.current.tell.splice(0).forEach((tell) => tell());
      },
      { threshold: Array.from({ length: 21 }, (_, i) => i / 20) },
    );
    watch.observe(frame.current!);
    return () => watch.disconnect();
  }, [frame]);
  return (signal: AbortSignal) =>
    new Promise<void>((resolve, reject) => {
      if (seen.current.now) return resolve();
      seen.current.tell.push(resolve);
      signal.addEventListener('abort', () => reject(new Stopped()), { once: true });
    });
}

export function Scene<S extends object>({ name, wide, phone, below: asked = 860, only, from, end, pointer, speed, story, take = 0, bare, summary, caption, children }: SceneProps<S>) {
  const below = only ? 100_000 : asked;
  const reduced = useReducedMotion();
  const frame = useRef<HTMLElement>(null);
  const seen = useSeen(frame);
  const [run, setRun] = useState(0);
  const [done, setDone] = useState(false);
  // The stage measures the page, so it takes over from the still picture once there is a page.
  const [live, setLive] = useState(false);
  const [small, setSmall] = useState(false);
  useEffect(() => {
    const narrow = () => setSmall((frame.current?.clientWidth ?? below) < below);
    narrow();
    setLive(true);
    addEventListener('resize', narrow);
    return () => removeEventListener('resize', narrow);
  }, [below]);

  // Things laid over running words are placed by measuring them, and words move when their font
  // arrives. A scene marks such words with data-words. When they change size the scene is drawn
  // again, which makes the stage measure again.
  const [, setDrawn] = useState(0);
  useEffect(() => {
    if (!live) return;
    const watch = new ResizeObserver(() => setDrawn((n) => n + 1));
    frame.current?.querySelectorAll('[data-words]').forEach((words) => watch.observe(words));
    return () => watch.disconnect();
  }, [live, take, run, reduced]);

  // A new script starts the stage again, so there is one for each run and each story.
  const script = useMemo<Script<S>>(() => {
    return async (act) => {
      setDone(false);
      await seen(act.signal);
      try {
        await story(act, act.layout === 'compact');
      } catch (error) {
        if (error instanceof Stopped) throw error;
        console.error(`The ${name} scene stopped early`, error);
        act.put(end);
      }
      setDone(true);
    };
  }, [run, take]); // eslint-disable-line react-hooks/exhaustive-deps

  const style = { '--w': wide.w, '--h': wide.h, '--pw': phone.w, '--ph': phone.h } as CSSProperties;
  const still = (layout: Layout) => (
    <div className="ss-stage scene-still" data-unframed="" data-layout={layout} data-still-for={layout}>
      {children(from, nowhere, layout)}
    </div>
  );
  return (
    <figure ref={frame} className="scene" data-scene={name} data-below={only ? undefined : below} data-only={only} data-bare={bare || undefined} data-live={live || undefined} data-done={reduced || done || undefined} style={style}>
      <div className="scene-room" aria-hidden="true" inert>
        <div className="scene-fit">
          {live ? (
            <Stage<S>
              key={reduced ? `still ${take}` : `${take} ${run}`}
              width={wide.w}
              height={wide.h}
              compact={{ below, width: phone.w, height: phone.h }}
              initial={from}
              poster={end}
              script={reduced ? undefined : script}
              play="once"
              speed={speed}
              cursor={pointer && !reduced ? { at: pointer, style: small ? 'touch' : 'real', idle: 1400 } : undefined}
              fill
              unframed
            >
              {children}
            </Stage>
          ) : (
            <>
              {still('wide')}
              {still('compact')}
            </>
          )}
        </div>
      </div>
      <figcaption className="sr">{summary}</figcaption>
      <div className="scene-foot">
        {caption}
        {!reduced && (
          <button type="button" className="again" disabled={!done} onClick={() => setRun((n) => n + 1)}>
            <Icon name="replay" />
            Replay
          </button>
        )}
      </div>
    </figure>
  );
}
