import './time-journey.css';
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { clamp, frameSeconds, mix, smooth, Spring } from '@/desktop/spring';
import type { Journey } from './journey';
import { LENS, TimeTunnel } from './time-tunnel';
import { shortDate, time, weekdayDate } from './lane-words';

export type JourneySlot = { left: number; top: number; w: number; h: number; vw: number; vh: number; phone: boolean };
type Props = {
  slot: JourneySlot;
  phase: Journey['phase'];
  progress: number;
  /** When the flight began and where it goes. Without a destination only the tunnel and the words are there. */
  from: number;
  to: number | null;
  reduced: boolean;
  /** Whether the lane has opened, so the flight does not leave before it. */
  ready?: () => boolean;
  /** Where the flight begins: in front of the moment, in the present, or already on the way. */
  start: 'moment' | 'now' | 'way';
  /** How far the moment already fills the screen, from its slot at 0 to all of it at 1. */
  zoom?: number;
  destination?: ReactNode;
  present?: ReactNode;
  passing?: ReactNode[];
  title: ReactNode;
  detail: string;
  /** Sits in the corner while the flight goes on. */
  corner?: ReactNode;
  /** Takes the place of the flight once it has landed, in the past or back in the present. */
  landed?: ReactNode;
};

const FAR = LENS * 6.2;
const WARP = 1750;
const PACE = 0.42;
const SPACING = 1700;
const SIDES = [
  [-0.84, -0.12],
  [0.88, 0.14],
  [-0.78, 0.3],
  [0.8, -0.3],
  [-0.9, 0.06],
] as const;
const critical = (stiffness: number, ratio = 1) => 2 * ratio * Math.sqrt(stiffness);

function flight({ start, zoom = 0, progress, phase }: Props) {
  const away = start === 'moment' ? 0 : start === 'way' ? 1 - progress : 1;
  const landedAlready = start === 'way' && phase === 'arrived';
  return {
    away: new Spring(away, 26, critical(26)),
    gone: new Spring(start === 'now' ? 0 : 1, 34, critical(34, 0.9)),
    zoom: new Spring(zoom, 90, critical(90)),
    speed: new Spring(0, 9, critical(9)),
    seen: start === 'moment' || landedAlready ? 1 : 0,
    goal: start === 'way' ? progress : 0,
    shift: 0,
    launched: start === 'way',
    still: false,
    last: 0,
    raf: 0,
  };
}

/** The whole screen flies from the present back to a moment, as fast and as far as the server really is. */
export function TimeJourney(props: Props) {
  const { slot, phase, from, to, destination, present, passing = [], title, detail, corner, landed } = props;
  const live = useRef(props);
  live.current = props;
  const state = useRef<ReturnType<typeof flight> | null>(null);
  state.current ??= flight(props);
  const canvas = useRef<HTMLCanvasElement>(null);
  const target = useRef<HTMLDivElement>(null);
  const now = useRef<HTMLDivElement>(null);
  const crowd = useRef<HTMLDivElement>(null);
  const words = useRef<HTMLDivElement>(null);
  const day = useRef<HTMLSpanElement>(null);
  const clock = useRef<HTMLSpanElement>(null);
  const bead = useRef<HTMLSpanElement>(null);
  const tunnel = useRef<TimeTunnel | null>(null);
  const [down, setDown] = useState(false);
  const ended = phase === 'arrived' || phase === 'failed';

  const frame = useRef((_at: number) => undefined as undefined);
  frame.current = (at: number) => {
    const s = state.current;
    if (!s) return;
    const { slot: g, phase: doing, progress, from: begin, to: end, reduced } = live.current;
    s.raf = 0;
    const dt = frameSeconds(at, s.last);
    s.last = at;
    const back = doing === 'returning' || doing === 'failed';
    const waiting = s.away.value > 0.97 && s.gone.value < 0.03 && live.current.ready?.() !== false;
    if ((doing === 'travelling' || doing === 'arrived') && waiting) s.launched = true;
    // Without flying the picture changes once, so it fades in again.
    if (reduced && doing === 'arrived' && !s.still) s.seen = 0;
    s.still = reduced && doing === 'arrived';
    if (back) s.goal = 0;
    else if (s.launched) s.goal = reduced ? progress : Math.max(s.goal, Math.min(progress, s.goal + PACE * dt));
    s.away.target = 1 - s.goal;
    s.gone.target = s.launched && !back ? 1 : 0;
    s.zoom.target = 0;
    const pace = back
      ? -WARP * 0.8 * smooth(0.02, 0.3, Math.max(1 - s.away.value, s.gone.value))
      : s.launched
        ? doing === 'arrived'
          ? WARP * smooth(0, 0.3, s.away.value)
          : WARP
        : -WARP * smooth(0.05, 0.4, 1 - s.away.value) + 90;
    s.speed.target = reduced ? 0 : pace;
    let moving = false;
    for (const spring of [s.away, s.gone, s.zoom, s.speed]) if (spring.step(dt, reduced)) moving = true;
    s.shift += s.speed.value * dt;
    s.seen = Math.min(1, s.seen + dt / 0.5);

    const x = g.left + g.w / 2;
    const y = g.top + g.h / 2;
    const vpx = x;
    const vpy = g.vh * (g.phone ? 0.36 : 0.4);
    const place = (element: HTMLElement | null, depth: number, opacity: number, shiftX = 0, shiftY = 0, size = 1, full = 0) => {
      if (!element) return;
      const shown = opacity > 0.004;
      if (element.style.visibility !== (shown ? 'visible' : 'hidden')) element.style.visibility = shown ? 'visible' : 'hidden';
      if (!shown) return;
      const near = LENS / (LENS + depth);
      const dx = mix(vpx + (x + shiftX - vpx) * near - x, g.vw / 2 - x, full);
      const dy = mix(vpy + (y + shiftY - vpy) * near - y, g.vh / 2 - y, full);
      element.style.transform = `translate(${dx.toFixed(2)}px, ${dy.toFixed(2)}px) scale(${mix(near * size, g.vw / g.w, full).toFixed(5)})`;
      element.style.opacity = opacity >= 0.996 ? '1' : opacity.toFixed(3);
    };
    const away = clamp(s.away.value);
    const depth = away * FAR;
    place(target.current, reduced ? (doing === 'arrived' ? 0 : LENS * 1.4) : depth, s.seen, 0, 0, 1, clamp(s.zoom.value));
    const past = clamp(s.gone.value);
    place(now.current, -past * LENS * 0.7, (1 - smooth(0.25, 0.95, past)) * (reduced && doing === 'travelling' ? 0 : 1));
    const rush = smooth(0.35, 0.9, Math.abs(s.speed.value) / WARP) * smooth(0.06, 0.2, away) * past;
    [...(crowd.current?.children ?? [])].forEach((element, index, all) => {
      const loop = SPACING * all.length;
      const start = (index + 0.9) * SPACING - s.shift;
      const far = (((start % loop) + loop) % loop) - LENS * 0.72;
      const horizon = Math.max(LENS, Math.min(depth, loop - LENS));
      const opacity = rush * (1 - smooth(horizon * 0.55, horizon * 0.9, far)) * smooth(-LENS * 0.71, -LENS * 0.45, far);
      const [sideX, sideY] = SIDES[index % SIDES.length] ?? SIDES[0];
      place(element as HTMLElement, far, opacity, sideX * g.w * (g.phone ? 1.05 : 1), sideY * g.h, 0.6);
    });
    tunnel.current?.draw({ shift: s.shift, speed: s.speed.value, x: vpx, y: vpy, light: s.seen });

    if (end !== null) {
      const instant = away < 0.002 ? end : mix(end, begin, away);
      const texts = [weekdayDate(instant), time(instant)];
      if (day.current && day.current.textContent !== texts[0]) day.current.textContent = texts[0] ?? '';
      if (clock.current && clock.current.textContent !== texts[1]) clock.current.textContent = texts[1] ?? '';
    }
    if (bead.current) bead.current.style.transform = `translateX(${(away * 100).toFixed(2)}%)`;
    const over = (doing === 'arrived' && away < 0.12) || (doing === 'failed' && past < 0.2);
    if (words.current) words.current.style.opacity = over ? '0' : '1';
    if (over) setDown(true);
    if (moving || s.seen < 1 || (!reduced && !ended)) s.raf = requestAnimationFrame(frame.current);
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
    tunnel.current = new TimeTunnel(element, { width: view.vw, height: view.vh, phone: view.phone }, tint);
    const s = state.current;
    if (s) s.last = performance.now();
    frame.current(performance.now());
    return () => {
      cancelAnimationFrame(s?.raf ?? 0);
      if (s) s.raf = 0;
    };
  }, []);
  useEffect(() => {
    tunnel.current?.resize({ width: slot.vw, height: slot.vh, phone: slot.phone });
    wake.current();
  }, [slot]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: A new step or progress sets off a flight that already rests.
  useEffect(() => wake.current(), [phase, props.progress]);

  return (
    <div className="ml-journey" data-phase={phase} data-down={down && ended ? '' : undefined}>
      <div className="ml-j-space" aria-hidden="true">
        <canvas ref={canvas} />
        <span className="ml-j-glow" />
      </div>
      <div className="ml-j-crowd" ref={crowd} aria-hidden="true">
        {passing.map((shot, index) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: The places on the way are fixed.
          <div className="ml-card" key={index}>
            {shot}
          </div>
        ))}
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
