import './time-journey.css';
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { clamp, frameSeconds, mix, smooth, Spring } from '@/desktop/spring';
import type { Journey } from './journey';
import { TimeGalaxy, type GalaxyView } from './time-galaxy';
import { shortDate, time, weekdayDate } from './lane-words';

export type JourneySlot = { left: number; top: number; w: number; h: number; vw: number; vh: number; phone: boolean };
type Props = {
  slot: JourneySlot;
  phase: Journey['phase'];
  progress: number;
  /** When it began and where it goes. Without a destination only the galaxy and the words are there. */
  from: number;
  to: number | null;
  reduced: boolean;
  /** Whether the lane has opened, so the flight does not leave before it. */
  ready?: () => boolean;
  /** The window that falls into the galaxy: the moment, the present, or none because it already runs. */
  start: 'moment' | 'now' | 'way';
  /** How far the moment already fills the screen, from its slot at 0 to all of it at 1. */
  zoom?: number;
  destination?: ReactNode;
  present?: ReactNode;
  title: ReactNode;
  detail: string;
  /** Sits in the corner while the flight goes on. */
  corner?: ReactNode;
  /** Takes the place of the flight once it has landed, in the past or back in the present. */
  landed?: ReactNode;
};

const PACE = 0.42;
const THIRD = (Math.PI * 2) / 3;
const damping = (stiffness: number, ratio = 1) => 2 * ratio * Math.sqrt(stiffness);

const viewOf = ({ vw, vh, phone }: JourneySlot): GalaxyView => ({
  width: vw,
  height: vh,
  x: vw / 2,
  y: vh * (phone ? 0.37 : 0.385),
  reach: Math.min(vh * 0.235, vw * (phone ? 0.36 : 0.2)),
  phone,
});

function flight({ start, progress, phase }: Props) {
  const done = start === 'way' && phase === 'arrived';
  return {
    fall: new Spring(start === 'way' ? 1 : 0, 46, damping(46)),
    formed: new Spring(start === 'way' ? progress : 0, 30, damping(30)),
    open: new Spring(done ? 1 : 0, 62, damping(62, 0.78)),
    goal: start === 'way' ? progress : 0,
    turn: 0,
    spin: 0,
    flash: 0,
    hold: 0,
    clock: 0,
    light: done ? 1 : 0,
    whole: done,
    last: 0,
    raf: 0,
  };
}

/** The window falls into a star, its dust comes together as the Orbis logo as far as the server really is, and the moment opens out of it. */
export function TimeJourney(props: Props) {
  const { slot, phase, from, to, destination, present, title, detail, corner, landed } = props;
  const live = useRef(props);
  live.current = props;
  const state = useRef<ReturnType<typeof flight> | null>(null);
  state.current ??= flight(props);
  const canvas = useRef<HTMLCanvasElement>(null);
  const target = useRef<HTMLDivElement>(null);
  const now = useRef<HTMLDivElement>(null);
  const words = useRef<HTMLDivElement>(null);
  const day = useRef<HTMLSpanElement>(null);
  const clock = useRef<HTMLSpanElement>(null);
  const bead = useRef<HTMLSpanElement>(null);
  const galaxy = useRef<TimeGalaxy | null>(null);
  const [down, setDown] = useState(false);
  const ended = phase === 'arrived' || phase === 'failed';

  const frame = useRef((_at: number) => undefined as undefined);
  frame.current = (at: number) => {
    const s = state.current;
    if (!s) return;
    const { slot: g, phase: doing, progress, from: begin, to: end, reduced, start, zoom = 0 } = live.current;
    s.raf = 0;
    const dt = frameSeconds(at, s.last);
    s.last = at;
    if (!reduced) s.clock += dt;
    if (live.current.ready?.() !== false) s.fall.target = 1;
    const fallen = s.fall.value > 0.94;
    const back = doing === 'returning' || doing === 'failed';
    if (back) s.goal = 0;
    else if (fallen) s.goal = reduced ? progress : Math.max(s.goal, Math.min(progress, s.goal + PACE * dt));
    s.formed.target = s.goal;
    const formed = clamp(s.formed.value);
    if (doing === 'arrived' && fallen && formed > 0.99 && !s.whole) {
      s.whole = true;
      s.flash = reduced ? 0 : 1;
      s.hold = reduced ? 0 : 0.42;
    }
    const ready = doing === 'failed' ? fallen && formed < 0.04 : s.whole;
    s.hold = Math.max(0, s.hold - dt);
    s.open.target = ready && s.hold === 0 ? 1 : 0;
    s.flash = s.flash < 0.01 ? 0 : s.flash * Math.exp(-dt * 3.4);
    s.light = reduced ? 1 : Math.min(1, s.light + dt / 0.7);
    // The galaxy turns back like a clock. A third of a turn looks the same, so the finished mark comes to rest upright.
    if (reduced) s.turn = 0;
    else if (s.whole || formed > 0.97) s.turn = mix(s.turn, Math.round(s.turn / THIRD) * THIRD, 1 - Math.exp(-dt * 7));
    else {
      s.spin += ((back ? 0.3 : -0.2) - s.spin) * (1 - Math.exp(-dt * 2));
      s.turn += s.spin * dt;
    }
    let moving = false;
    for (const spring of [s.fall, s.formed, s.open]) if (spring.step(dt, reduced)) moving = true;

    const view = viewOf(g);
    const [x, y] = [g.left + g.w / 2, g.top + g.h / 2];
    /** `size` is the window at its place in the lane, 0 the star in the middle of the galaxy. */
    const place = (element: HTMLElement | null, size: number, opacity: number, full = 0) => {
      if (!element) return;
      const shown = opacity > 0.004;
      if (element.style.visibility !== (shown ? 'visible' : 'hidden')) element.style.visibility = shown ? 'visible' : 'hidden';
      if (!shown) return;
      const way = clamp(size);
      const dx = mix(mix(view.x - x, 0, way), g.vw / 2 - x, full);
      const dy = mix(mix(view.y - y, 0, way), g.vh / 2 - y, full);
      element.style.transform = `translate(${dx.toFixed(2)}px, ${dy.toFixed(2)}px) scale(${mix(Math.max(0.002, size), g.vw / g.w, full).toFixed(5)})`;
      element.style.opacity = opacity >= 0.996 ? '1' : opacity.toFixed(3);
    };
    const open = clamp(s.open.value);
    const falling = clamp(s.fall.value);
    const leaving = [mix(1, 0.012, falling), 1 - smooth(0.72, 0.96, falling), zoom * (1 - smooth(0, 0.6, falling))] as const;
    const coming = [reduced ? 1 : mix(0.012, 1, s.open.value), smooth(0, 0.22, open)] as const;
    const opens = doing === 'failed' ? now : target;
    for (const card of [target, now]) {
      const falls = card === (start === 'moment' ? target : start === 'now' ? now : null);
      if (card === opens && s.open.target === 1) place(card.current, ...coming);
      else if (falls && falling < 1) place(card.current, ...leaving);
      else place(card.current, 0, 0);
    }
    galaxy.current?.draw({ clock: s.clock, formed, turn: s.turn, open, flash: s.flash, light: s.light * smooth(0.25, 0.8, falling) });

    if (end !== null) {
      const instant = formed > 0.998 ? end : mix(begin, end, formed);
      const texts = [weekdayDate(instant), time(instant)];
      if (day.current && day.current.textContent !== texts[0]) day.current.textContent = texts[0] ?? '';
      if (clock.current && clock.current.textContent !== texts[1]) clock.current.textContent = texts[1] ?? '';
    }
    if (bead.current) bead.current.style.transform = `translateX(${((1 - formed) * 100).toFixed(2)}%)`;
    const over = s.open.target === 1;
    if (words.current) words.current.style.opacity = over ? '0' : '1';
    if (over && open > 0.5) setDown(true);
    if (moving || s.light < 1 || s.flash > 0 || s.hold > 0 || (ended ? !over : !reduced)) {
      s.raf = requestAnimationFrame(frame.current);
    }
  };

  const wake = useRef(() => {
    const s = state.current;
    if (!s || s.raf) return;
    s.last = performance.now();
    s.raf = requestAnimationFrame(frame.current);
  });
  useLayoutEffect(() => {
    const element = canvas.current;
    if (!element) return;
    const view = live.current.slot;
    const tint = getComputedStyle(element).getPropertyValue('--ml-rim-rgb').trim() || '196 220 211';
    galaxy.current = new TimeGalaxy(element, viewOf(view), tint);
    const s = state.current;
    if (s) s.last = performance.now();
    frame.current(performance.now());
    return () => {
      cancelAnimationFrame(s?.raf ?? 0);
      if (s) s.raf = 0;
    };
  }, []);
  useEffect(() => {
    galaxy.current?.resize(viewOf(slot));
    wake.current();
  }, [slot]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: A new step or progress sets off a flight that already rests.
  useEffect(() => wake.current(), [phase, props.progress]);

  return (
    <div className="ml-journey" data-phase={phase} data-down={down && ended ? '' : undefined}>
      <div className="ml-j-space" aria-hidden="true">
        <canvas ref={canvas} />
      </div>
      {destination ? (
        <div className="ml-card ml-j-target" ref={target} aria-hidden="true">
          {destination}
          <span className="ml-rim" />
        </div>
      ) : null}
      {present ? (
        <div className="ml-card ml-j-present" ref={now} aria-hidden="true">
          {present}
        </div>
      ) : null}
      <span className="ml-j-shade" aria-hidden="true" />
      <div className="ml-j-words" ref={words} aria-hidden={(down && ended) || undefined}>
        {to === null ? null : (
          <p className="ml-j-when ml-num" aria-hidden="true">
            <span ref={day} />
            <span ref={clock} />
          </p>
        )}
        <div className="ml-j-what">{title}</div>
        <p className="ml-j-step" aria-live="polite">
          {detail}
        </p>
        <div
          className="ml-j-line"
          role="progressbar"
          aria-label="Restoring"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(props.progress * 100)}
        >
          {to === null ? null : (
            <span className="ml-num">
              {shortDate(to)} {time(to)}
            </span>
          )}
          <i>
            <b ref={bead} />
          </i>
          {to === null ? null : <span>{new Date(from).toDateString() === new Date().toDateString() ? 'Now' : shortDate(from)}</span>}
        </div>
      </div>
      {ended ? null : <div className="ml-j-corner">{corner}</div>}
      {down && ended ? landed : null}
    </div>
  );
}
