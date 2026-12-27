import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { Stopped, type Act, type Script } from '../stageshow/act';
import { useReducedMotion } from '../stageshow/reduced-motion';
import { Stage, type StageProps } from '../stageshow/stage';
import { Icon } from './parts';

/*
 * One scene is one Stageshow stage. It waits until its top edge is well in view, plays once, and rests on
 * its finished picture with a small "Play again". With reduced motion the finished picture is all
 * there is. Nothing in it can be pressed: the words for a screen reader are in `summary`.
 */
const PHONE_BELOW = 760;
type Size = { w: number; h: number };

export interface SceneProps<S extends object> {
  name: string;
  wide: Size;
  phone: Size;
  from: S;
  end: S;
  /** Where the pointer waits. Left out, the scene has none. */
  pointer?: NonNullable<StageProps<S>['cursor']>['at'];
  /** Above 1 plays faster. */
  speed?: number;
  story: (act: Act<S>, phone: boolean) => Promise<void>;
  summary: string;
  children: StageProps<S>['children'];
}

/** How much of a scene, or of the screen if that is shorter, has to be showing before it plays. */
const SHOWING = 0.2;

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

export function Scene<S extends object>({ name, wide, phone, from, end, pointer, speed, story, summary, children }: SceneProps<S>) {
  const reduced = useReducedMotion();
  const frame = useRef<HTMLElement>(null);
  const seen = useSeen(frame);
  const [run, setRun] = useState(0);
  const [done, setDone] = useState(false);
  // The stage measures the page, so it is only drawn once there is one.
  const [live, setLive] = useState(false);
  const [small, setSmall] = useState(false);
  useEffect(() => {
    const narrow = () => setSmall((frame.current?.clientWidth ?? PHONE_BELOW) < PHONE_BELOW);
    narrow();
    setLive(true);
    addEventListener('resize', narrow);
    return () => removeEventListener('resize', narrow);
  }, []);

  // A new script starts the stage again, so there is one for each run.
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
  }, [run]); // eslint-disable-line react-hooks/exhaustive-deps

  const style = { '--w': wide.w, '--h': wide.h, '--pw': phone.w, '--ph': phone.h } as CSSProperties;
  return (
    <figure ref={frame} className="scene" data-scene={name} data-done={reduced || done || undefined} style={style}>
      <div className="scene-room" aria-hidden="true" inert>
        {live && (
          <Stage<S>
            key={reduced ? 'still' : run}
            width={wide.w}
            height={wide.h}
            compact={{ below: PHONE_BELOW, width: phone.w, height: phone.h }}
            initial={from}
            poster={end}
            script={reduced ? undefined : script}
            play="once"
            speed={speed}
            cursor={pointer && !reduced ? { at: pointer, style: small ? 'touch' : 'real', idle: 1600 } : undefined}
            unframed
          >
            {children}
          </Stage>
        )}
      </div>
      <figcaption className="sr">{summary}</figcaption>
      {!reduced && (
        <button type="button" className="again" disabled={!done} onClick={() => setRun((n) => n + 1)}>
          <Icon name="replay" />
          Play again
        </button>
      )}
    </figure>
  );
}

