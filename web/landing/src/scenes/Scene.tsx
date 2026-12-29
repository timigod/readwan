import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { Stopped, type Act, type Script } from '../stageshow/act';
import { useReducedMotion } from '../stageshow/reduced-motion';
import { Stage, type StageProps } from '../stageshow/stage';
import { Icon, Try } from './parts';

/*
 * One scene is one Stageshow stage. It waits until two fifths of it are in view, plays once, and rests on
 * its finished picture with a small "Replay". With reduced motion the finished picture is all there
 * is. Nothing in it can be pressed: the words for a screen reader are in `summary`.
 *
 * A scene has two drawings, one for a wide page and one for a phone. A room narrower than `below`
 * gets the phone drawing, at its own size or a little larger, in the middle of the scene's plate.
 */
type Size = { w: number; h: number };

export interface SceneProps<S extends object> {
  name: string;
  wide: Size;
  phone: Size;
  /** A room narrower than this gets the phone drawing. */
  below?: number;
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
  /** What a visitor can do about it in the live demo. Left out where the demo has no such thing. */
  live?: string;
  children: StageProps<S>['children'];
}

/** How much of a scene, or of the screen if that is shorter, has to be showing before it plays. */
const SHOWING = 0.4;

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

export function Scene<S extends object>({ name, wide, phone, below = 860, from, end, pointer, speed, story, take = 0, bare, summary, live: invite, children }: SceneProps<S>) {
  const reduced = useReducedMotion();
  const frame = useRef<HTMLElement>(null);
  const seen = useSeen(frame);
  const [run, setRun] = useState(0);
  const [done, setDone] = useState(false);
  // The stage measures the page, so it is only drawn once there is one.
  const [live, setLive] = useState(false);
  const [small, setSmall] = useState(false);
  useEffect(() => {
    const narrow = () => setSmall((frame.current?.clientWidth ?? below) < below);
    narrow();
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting) return;
      setLive(true);
      observer.disconnect();
    }, { rootMargin: '320px' });
    if (name === 'hero') setLive(true);
    else observer.observe(frame.current!);
    addEventListener('resize', narrow);
    return () => {
      observer.disconnect();
      removeEventListener('resize', narrow);
    };
  }, [below, name]);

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
  return (
    <figure ref={frame} className="scene" data-scene={name} data-below={below} data-bare={bare || undefined} data-done={reduced || done || undefined} style={style}>
      <div className="scene-room" aria-hidden="true" inert>
        <div className="scene-fit">
          {live && (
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
          )}
        </div>
      </div>
      <figcaption className="sr">{summary}</figcaption>
      <div className="scene-foot">
        {invite && <Try>{invite}</Try>}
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
