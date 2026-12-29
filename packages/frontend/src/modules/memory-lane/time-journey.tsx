import './time-journey.css';
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { clamp, frameSeconds, mix, smooth, Spring } from '@/desktop/spring';
import type { Journey } from './journey';
import { longDate } from './lane-words';
import { MOST_MOMENTS, paintedTint, TimeSpace } from './time-space';

export type JourneySlot = { w: number; h: number };
type Props = {
  slot: JourneySlot;
  phase: Journey['phase'];
  progress: number;
  /** When each stop of the timeline was, from now into the past, and which of them the flight goes to. */
  times: readonly number[];
  to: number;
  reduced: boolean;
  /** Whether the front window rests in its place, so the flight does not leave before it. */
  ready: () => boolean;
  pointer: () => readonly [number, number];
  /** The stop that is passed right now, for the timeline. `null` once the flight is over. */
  onPass: (at: number | null) => void;
  /** The window that leaves: the moment, the present, or none because the restore already runs. */
  start: 'moment' | 'now' | 'way';
  destination: ReactNode;
  present: ReactNode;
  /** The line below the frame, with how far the flight is in percent and whether it has landed. */
  children: (shown: number, landed: boolean) => ReactNode;
};

const LEAVE = 1.35;
const DIVE = 1.7;
const RETURN = 1.2;
const PACE = 0.23;
const THIRD = (Math.PI * 2) / 3;
/** How far apart the saved moments are on the way, and how near one is when it is passed. */
const APART = 0.62;
const PASSED = 0.22;

/** Evenly spread stops between now and the destination, each a bright star on the way. */
function starsOnTheWay(to: number) {
  const count = Math.min(MOST_MOMENTS, Math.max(0, to));
  return Array.from({ length: count }, (_, at) => (at + 1) / (count + 1));
}

function flight({ start, progress, phase }: Props) {
  const away = start === 'way';
  const over = away && phase === 'arrived';
  return {
    left: away ? 1 : 0,
    goal: away ? progress : 0,
    way: new Spring(away ? progress : 0, 9, 6),
    turn: new Spring(-0.4, 3.4, 2 * Math.sqrt(3.4)),
    turning: 0.17,
    speed: 0,
    go: 0,
    land: over ? 1 : 0,
    failed: false,
    said: '',
    saidAt: Number.NEGATIVE_INFINITY,
    side: 0,
    last: 0,
    raf: 0,
  };
}

/** A restore as a slow flight inside the front window of the lane. What was there drifts away, and the moment comes out of the galaxy. */
export function TimeJourney(props: Props) {
  const { slot, phase, destination, present, children } = props;
  const live = useRef(props);
  live.current = props;
  const state = useRef<ReturnType<typeof flight> | null>(null);
  state.current ??= flight(props);
  const front = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const target = useRef<HTMLDivElement>(null);
  const now = useRef<HTMLDivElement>(null);
  const words = useRef<HTMLParagraphElement>(null);
  const space = useRef<TimeSpace | null>(null);
  const [shown, setShown] = useState(() => Math.round((state.current?.way.value ?? 0) * 100));
  const [landed, setLanded] = useState(state.current.land === 1);

  const say = useRef((_text: string, _at: number) => undefined as undefined);
  say.current = (text, at) => {
    const s = state.current;
    // A day stays long enough to be read, even when the flight passes several of them.
    if (!s || !words.current || s.said === text || at - s.saidAt < 420) return;
    const lines = [...words.current.children] as HTMLElement[];
    s.side = 1 - s.side;
    lines.forEach((line, index) => {
      if (index === s.side) line.textContent = text;
      line.toggleAttribute('data-on', index === s.side);
    });
    s.said = text;
    s.saidAt = at;
  };

  const frame = useRef((_at: number) => undefined as undefined);
  frame.current = (at: number) => {
    const s = state.current;
    if (!s) return;
    const { phase: doing, progress, times, to, start, reduced } = live.current;
    s.raf = 0;
    const dt = frameSeconds(at, s.last);
    s.last = at;
    const still = reduced || !space.current;
    const back = doing === 'returning' || doing === 'failed';
    const arrived = doing === 'arrived';
    const waiting = doing === 'waiting';
    const ready = !waiting && live.current.ready();
    front.current?.toggleAttribute('data-still', still);

    if (ready) front.current?.setAttribute('data-ready', '');
    if (ready) s.left = still ? 1 : Math.min(1, s.left + dt / LEAVE);
    if (back) s.goal = 0;
    else if (still) s.goal = progress;
    else if (s.left > 0.7) s.goal = Math.max(s.goal, Math.min(progress, s.goal + PACE * dt));
    s.way.target = s.goal;
    const travelling = s.way.step(dt, still);
    const p = clamp(s.way.value);
    if (doing === 'failed' && s.left === 1 && p < 0.03) s.failed = true;
    const landing = s.failed || (arrived && p > 0.965);
    if (landing) s.land = Math.min(1, s.land + dt / (still ? 0.24 : s.failed ? RETURN : DIVE));
    const dive = s.failed ? 0 : smooth(0, 1, s.land);

    // ---------- the windows ----------
    const place = (element: HTMLElement | null, size: number, opacity: number) => {
      if (!element) return;
      const visible = opacity > 0.004;
      const visibility = visible ? 'visible' : 'hidden';
      if (element.style.visibility !== visibility) element.style.visibility = visibility;
      if (!visible) return;
      element.style.transform = size === 1 ? 'none' : `scale(${size.toFixed(5)})`;
      element.style.opacity = opacity >= 0.996 ? '1' : opacity.toFixed(3);
    };
    const [home, other] = s.failed || (back && still) ? [now.current, target.current] : [target.current, now.current];
    const leaving = start === 'moment' ? target.current : start === 'now' ? now.current : null;
    if (still) {
      place(other, 1, 0);
      place(home, 1, mix(0.24, 1, s.land));
    } else {
      const gone = smooth(0, 1, s.left);
      const come = clamp((s.land - 0.08) / 0.92);
      for (const window of [target.current, now.current]) {
        if (window === home && s.land > 0) {
          const grown = come < 1 ? mix(0.02, 1, smooth(0, 1, come) * 0.35 + (1 - (1 - come) ** 3) * 0.65) : 1;
          place(window, grown, smooth(0, 0.22, come));
        } else if (window === leaving && s.left < 1) place(window, mix(1, 0.03, gone ** 0.8), 1 - smooth(0.62, 0.98, s.left));
        else place(window, 1, 0);
      }
    }

    // ---------- the galaxy ----------
    const speed = landing ? 0 : doing === 'saving' ? 0.35 : back ? -0.8 : arrived && p > 0.8 ? 0.4 : 1;
    s.speed += (speed - s.speed) * (1 - Math.exp(-dt * 1.7));
    s.go = (s.go + s.speed * 0.085 * dt + 1) % 1;
    // Arms three alike: the finished logo comes to rest upright at the nearest third.
    if (arrived && p > 0.62) {
      s.turn.target = Math.round((s.turn.value + 0.3) / THIRD) * THIRD;
      s.turn.step(dt);
    } else {
      s.turning += ((back ? -0.14 : 0.17) - s.turning) * (1 - Math.exp(-dt * 1.4));
      s.turn.value += s.turning * dt;
      s.turn.velocity = s.turning;
    }
    const there = smooth(0, 1, p);
    if (!still && s.land < 1)
      space.current?.draw({
        go: s.go,
        trail: 0.05 + 0.15 * Math.min(1, Math.abs(s.speed)),
        stars: 0.8 * smooth(0.02, 0.6, s.left) * (1 - smooth(0.45, 0.95, s.land)),
        form: smooth(0.28, 0.98, p),
        tilt: mix(1.12, 0, smooth(0.06, 0.94, p)),
        turn: s.turn.value,
        distance: mix(mix(5.2, 1.62, there), 0.1, dive ** 1.15),
        galaxy: smooth(0.05, 0.9, s.left) * (s.failed ? 1 - s.land : 1 - smooth(0.36, 0.86, s.land)),
        core: mix(0.018, 0.055, there) * (1 + dive * 2.2),
        near: there,
        look: live.current.pointer(),
        moments: starsOnTheWay(to).map((place, _, all) => PASSED + (place - p) * (all.length + 1) * APART),
      });

    // ---------- the day and the timeline ----------
    const passing = p > 0.996 ? to : p * to;
    const newer = times[Math.floor(passing)] ?? 0;
    const instant = mix(newer, times[Math.ceil(passing)] ?? newer, passing % 1);
    const leavingNow = s.left < 1 && start === 'moment';
    if (s.left > 0.45) say.current(longDate(instant), at);
    words.current?.toggleAttribute('data-on', s.left > 0.45 && s.land < 0.12);
    live.current.onPass(leavingNow ? mix(to, passing, smooth(0.02, 0.62, s.left)) : passing);
    setShown(Math.round(p * 100));
    const down = s.land > (still ? 0.99 : 0.84);
    if (down) setLanded(true);
    front.current?.toggleAttribute('data-landed', s.land === 1);

    const waits = waiting ? false : !ready || (still ? travelling || (landing && s.land < 1) : s.land < 1);
    if (waits) s.raf = requestAnimationFrame(frame.current);
  };

  const wake = useRef(() => {
    const s = state.current;
    if (!s || s.raf) return;
    s.last = performance.now();
    s.raf = requestAnimationFrame(frame.current);
  });
  useLayoutEffect(() => {
    const element = canvas.current;
    const s = state.current;
    if (!element || !s) return;
    const { slot: view, reduced } = live.current;
    space.current = reduced ? null : TimeSpace.on(element, paintedTint(element));
    space.current?.resize(view.w, view.h);
    const lost = () => {
      space.current = null;
      wake.current();
    };
    element.addEventListener('webglcontextlost', lost);
    s.last = performance.now();
    frame.current(performance.now());
    const { onPass } = live.current;
    return () => {
      element.removeEventListener('webglcontextlost', lost);
      cancelAnimationFrame(s.raf);
      s.raf = 0;
      onPass(null);
    };
  }, []);
  useEffect(() => {
    space.current?.resize(slot.w, slot.h);
    wake.current();
  }, [slot.w, slot.h]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: A new step or progress sets off a flight that already rests.
  useEffect(() => wake.current(), [phase, props.progress]);

  return (
    <>
      <div className="ml-j-frame" ref={front} aria-hidden="true">
        <canvas ref={canvas} />
        {present ? (
          <div className="ml-j-window" ref={now}>
            {present}
          </div>
        ) : null}
        <div className="ml-j-window" ref={target}>
          {destination}
        </div>
        <p className="ml-j-day" ref={words}>
          <span />
          <span />
        </p>
      </div>
      {children(shown, landed)}
    </>
  );
}
