import { AppPicture } from '@/components/app-logo/app-logo';
import { IconAlertTriangle, IconArrowBackUp, IconChevronDown, IconChevronUp, IconX } from '@tabler/icons-react';
import { lazy, memo, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { ErrorBoundary } from 'react-error-boundary';
import { DropdownMenuBoundary } from '@/components/ui/DropdownMenu/DropdownMenu';
import { useReducedMotion } from '@/desktop/motion-preferences';
import { carryHome } from '@/components/startup/carried-home';
import { currentOwnTheme } from '@/modules/themes/active-look';
import { leaveForGood } from '@/lib/departure';
import { clamp, Spring, frameSeconds, smooth } from '@/desktop/spring';
import { flickTarget, keyTarget, type Leap, leapTo, passing, wheelTravel, type Stop } from './lane-model';
import { MEMORY_LANE } from './memory-lane-name';
import { MemoryLaneTile } from './memory-lane-icon';
import { MomentActions, MomentContents, MomentFiles } from './lane-panels';

import { Galaxy, LaneShot } from './lane-shot';
import { useDesktopDisplay } from '@/desktop/preferences';
import { useOwnTheme } from '@/modules/themes/active-look';
import { HomeShot } from './home-shot';
import { HomeShots } from './home-shots';
import { awaited } from './journey';
import { LaneJourney } from './lane-journey';
import { RestorePopup } from './restore-popup';
import { LaneSky } from './lane-sky';
import { NowShot, shotApps } from './now-shot';
import { dayLabel, daysAgo, list, shapeLabel, shortDate, size, time, whyLabel } from './lane-words';
import type { MemoryLaneController } from './use-memory-lane';

export type LaneSceneProps = { lane: MemoryLaneController };

type Geometry = ReturnType<typeof measure>;
function measure(vw: number, vh: number) {
  const phone = vw <= 640;
  const head = phone ? 52 : 64;
  const rail = phone ? 34 : 156;
  const band = phone ? 52 : 92;
  const stripH = phone ? 118 : 52;
  const stripGap = phone ? 12 : 16;
  const foot = phone ? 16 : 24;
  const side = phone ? 12 : 24;
  const top = head + band;
  let h = vh - top - stripGap - stripH - foot;
  let w = h * (vw / vh);
  const maxW = phone ? vw - 2 * (rail + 6) : vw - 2 * (rail + side);
  if (w > maxW) {
    w = maxW;
    h = w / (vw / vh);
  }
  const cx = phone ? (vw - rail) / 2 + 2 : vw / 2;
  const P = phone ? 720 : 900;
  return {
    vw,
    vh,
    phone,
    top: Math.round(top),
    left: Math.round(cx - w / 2),
    w: Math.round(w),
    h: Math.round(h),
    k: w / vw,
    stripTop: Math.round(top + h + stripGap),
    rail,
    P,
    G: P * 0.3,
    vpx: cx,
    vpy: phone ? 30 : 44,
  };
}

const HomeStage = lazy(() => import('./home-stage').then(({ HomeStage }) => ({ default: HomeStage })));
const BEHIND = 2;
const AHEAD = 5;
/** How far away moments fade, and where nothing is left of them. */
const FADES = 3.4;
const GONE = 5;
/** Every travel in the lane uses this one spring, so taps, held keys, wheel and flicks blend into each other. */
const TRAVEL = 240;
/** Many moments at once take a little longer, so the eye can follow. */
const LEAPING = 85;
/** Where the way back to now ends. Its windows wait there, ready to be seen, while the lane rests far away. */
const HOME_CARDS = 4;
const UNSEEN = '0.002';
const OPEN: [number, number] = [240, 29];
/** The page and its copy in the lane never look exactly the same, so one fades over the other where they meet. */
const SWAP_MS = 140;
/** A browser drops the picture of a page nobody can see, so the page is there, almost invisible, before it comes back. */
const REPAINT_MS = 70;
const BARELY = 0.01;

/** A spring drawn as a CSS easing, for what the browser plays by itself: the desktop shrinking into the lane, panels and steps. */
function springEasing(stiffness: number, damping: number, most = Number.POSITIVE_INFINITY, rest = 0.0015): [string, number] {
  let x = 0;
  let v = 0;
  let t = 0;
  const dt = 1 / 240;
  const points: number[] = [];
  while (t < 1.6) {
    v += (stiffness * (1 - x) - damping * v) * dt;
    x += v * dt;
    t += dt;
    points.push(x);
    if (t > 0.2 && Math.abs(1 - x) < rest && Math.abs(v) < rest * 13) break;
  }
  const steps: string[] = [];
  for (let i = 1; i < 60; i++) steps.push(Math.min(most, points[Math.floor((i / 60) * points.length)] ?? 1).toFixed(4));
  return [`linear(0, ${steps.join(', ')}, 1)`, Math.round(t * 1000)];
}

const [PANEL_EASING, PANEL_MS] = springEasing(300, 2 * 0.78 * Math.sqrt(300));

const stopKey = (stop: Stop) => (stop.kind === 'now' ? 'now' : stop.moment.id);

type CardProps = {
  lane: MemoryLaneController;
  source: MemoryLaneController['source'];
  scope: string | null;
  stop: Stop;
  index: number;
  phone: boolean;
  /** The drawn Homes of the past, unless a theme shows moments its own way. */
  shots: HomeShots | null;
  register: (index: number, element: HTMLDivElement | null) => void;
};
const tickY = (at: number, total: number, height: number) => height - 6 - (at / Math.max(1, total - 1)) * (height - 12);

const frontTransform = (geo: Geometry) => `translate(${geo.left}px, ${geo.top}px) scale(${geo.k.toFixed(5)})`;
/** The page gets the corners of the card it turns into, at their size before the shrink. */
const liftPage = (app: HTMLElement, lane: HTMLElement, geo: Geometry) => {
  const card = lane.querySelector('.ml-card[data-now]');
  const corner = card ? Number.parseFloat(getComputedStyle(card).borderTopLeftRadius) || 0 : 0;
  app.style.setProperty('--ml-lift-corner', `${corner / geo.k}px`);
  app.classList.add('ml-lift');
};
const dropPage = (app: HTMLElement) => {
  app.classList.remove('ml-lift');
  app.style.removeProperty('--ml-lift-corner');
};

const Card = memo(
  function Card({ lane, source, scope, stop, index, phone, shots, register }: CardProps) {
    const apps = useMemo(() => shotApps(stop, source.history), [stop, source.history]);
    const shot = { stop, apps, phone, line: false, scope, serverName: source.serverName, appName: source.appName, appIcon: source.appIcon };
    return (
      <div
        part="lane.moment"
        className="ml-card"
        data-i={index}
        data-now={stop.kind === 'now' ? '' : undefined}
        ref={(element) => register(index, element)}
        aria-hidden="true"
        style={{ zIndex: 1000 - index }}
      >
        {stop.kind === 'now' ? (
          <NowShot lane={lane} phone={phone} />
        ) : (
          <div className="ml-layer">{shots ? <HomeShot {...shot} shots={shots} /> : <LaneShot {...shot} />}</div>
        )}
        <span className="ml-dim" />
        <span className="ml-rim" />
      </div>
    );
  },
  (a, b) => a.source === b.source && a.scope === b.scope && a.stop === b.stop && a.index === b.index && a.phone === b.phone && a.shots === b.shots,
);

function stopLabel(lane: MemoryLaneController, stop: Stop) {
  const { source } = lane;
  if (stop.kind === 'now') return `Now. ${lane.scope ? source.appName(lane.scope) : source.serverName} as it is`;
  const { moment, shape } = stop;
  const incomplete = shape.incomplete.length ? `, ${list(shape.incomplete.map(source.appName))} incomplete` : '';
  return `${dayLabel(moment.at)} ${time(moment.at)}, ${whyLabel(moment, source.appName)}, ${shapeLabel(shape, source.appName)}${incomplete}`;
}

function railLabel(stop: Stop, short = false) {
  if (stop.kind === 'now') return 'Now';
  const at = stop.moment.at;
  return `${daysAgo(at) < (short ? 1 : 2) ? dayLabel(at) : shortDate(at)} ${time(at)}`;
}

/** Past desktops receding to one vanishing point. A theme gives it colours, wallpaper and parts; without one it lies in the Orbis orbit sky. */
export function LaneScene({ lane }: LaneSceneProps) {
  const theme = useOwnTheme();
  const { resolvedMode } = useDesktopDisplay();
  const reduced = useReducedMotion();
  const [geometry, setGeometry] = useState<Geometry>(() => measure(window.innerWidth, window.innerHeight));
  const g = geometry;
  const root = useRef<HTMLDivElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const sky = useRef<HTMLCanvasElement>(null);
  const track = useRef<HTMLDivElement>(null);
  const inside = useRef<HTMLDivElement>(null);
  const insideCam = useRef<HTMLDivElement>(null);
  const cards = useRef(new Map<number, HTMLDivElement>());
  const past = useRef(new WeakMap<HTMLDivElement, number>());
  const places = useRef(new WeakMap<HTMLDivElement, number>());
  const laneRef = useRef(lane);
  laneRef.current = lane;
  const reducedRef = useRef(reduced);
  reducedRef.current = reduced;
  const [trackHeight, setTrackHeight] = useState(0);
  const railHeight = useRef(0);
  railHeight.current = trackHeight;
  const [hover, setHover] = useState<number | null>(null);
  const [menuHost, setMenuHost] = useState<HTMLDivElement | null>(null);
  const host = useCallback((element: HTMLDivElement | null) => {
    root.current = element;
    setMenuHost(element);
  }, []);
  const { stops, count, index, current, source } = lane;
  /** Windows change places between two sets, so those that are left behind stay as they are. */
  const [way, setWay] = useState<{ bank: 0 | 1; leap: Leap | null }>({ bank: 0, leap: null });
  const [drawn] = useState(() => new HomeShots());
  const shots = theme ? null : drawn;
  const journey = theme ? null : lane.journey;
  const wanted = lane.sheet !== null && !journey;
  const lastAsked = useRef<{ lane: MemoryLaneController } | null>(null);
  if (wanted) lastAsked.current = { lane };
  // The popup stays until it is the button again.
  const [returning, setReturning] = useState(false);
  const wasWanted = useRef(wanted);
  useLayoutEffect(() => {
    if (wasWanted.current === wanted) return;
    wasWanted.current = wanted;
    setReturning(!wanted);
    if (wanted) return;
    const timer = window.setTimeout(() => setReturning(false), 320);
    return () => window.clearTimeout(timer);
  }, [wanted]);
  const closing = !wanted;
  const asking = wanted || returning || wasWanted.current ? (lastAsked.current?.lane ?? null) : null;
  const flying = useRef(false);
  flying.current = journey !== null;
  const away = journey !== null;
  // The flight fades over what lies below it.
  const lastFlight = useRef(journey);
  if (journey) lastFlight.current = journey;
  const [fading, setFading] = useState(false);
  const [flights, setFlights] = useState(0);
  const wasAway = useRef(away);
  useLayoutEffect(() => {
    if (wasAway.current === away) return;
    wasAway.current = away;
    setFading(!away);
    if (away) return;
    const timer = window.setTimeout(() => {
      setFading(false);
      setFlights((number) => number + 1);
    }, 260);
    return () => window.clearTimeout(timer);
  }, [away]);
  // Preparing the flight takes several frames, so it is done while the popup rests.
  const [prepared, setPrepared] = useState(false);
  useEffect(() => {
    if (!wanted || theme) return;
    const timer = window.setTimeout(() => setPrepared(true), 520);
    return () => {
      window.clearTimeout(timer);
      setPrepared(false);
    };
  }, [wanted, theme]);
  const flight = journey ?? (fading || wasAway.current ? lastFlight.current : prepared ? awaited(lane.sheet, stops) : null);
  const motion = useRef({
    spread: new Spring(1, 170, 2 * 0.86 * Math.sqrt(170)),
    dive: new Spring(0, 170, 2 * 0.86 * Math.sqrt(170)),
    /** Where the timeline is. Only on a leap that is somewhere else than the windows. */
    mark: new Spring(0, TRAVEL, 25),
    leap: null as Leap | null,
    sky: { at: 0, view: null as LaneSky | null },
    pointer: { x: 0, y: 0, cx: 0, cy: 0 },
    raf: 0,
    last: 0,
    /** Moments came or went, so the cards have other places without having moved. */
    recount: false,
    dragging: false,
    near: -1,
    snapTimer: 0,
    glidedAt: Number.NEGATIVE_INFINITY,
    steppedAt: Number.NEGATIVE_INFINITY,
    leaving: false,
    entering: true,
    hover: null as number | null,
    /** The stop a restore passes on its way, instead of the one in front. */
    passed: null as number | null,
    /** How many moments the timeline has. A new one makes room for itself. */
    ticks: 0,
    held: [] as Animation[],
    swap: null as Animation | null,
    onSettle: null as null | (() => void),
  });

  const register = useCallback((at: number, element: HTMLDivElement | null) => {
    if (!element) {
      cards.current.delete(at);
      return;
    }
    cards.current.set(at, element);
    // A card that left the lane at one end comes back at the other with another moment.
    if (places.current.get(element) === at) return;
    places.current.set(element, at);
    past.current.delete(element);
    element.toggleAttribute('data-front', at === motion.current.near);
  }, []);

  const geometryRef = useRef(g);
  geometryRef.current = g;

  /** Opening a moment is one zoom: the front desktop grows from its slot to the whole screen, and back. */
  const renderDive = useCallback((d: number) => {
    const element = inside.current;
    const cam = insideCam.current;
    if (!element || !cam) return;
    if (d <= 0.001) {
      if (element.style.visibility !== 'hidden') {
        element.style.visibility = 'hidden';
        cam.style.transform = '';
      }
      return;
    }
    if (element.style.visibility !== 'visible') element.style.visibility = 'visible';
    const geo = geometryRef.current;
    const settled = d >= 0.9995;
    const scale = settled ? 1 : geo.k + (1 - geo.k) * d;
    const tx = settled ? 0 : geo.left * (1 - d);
    const ty = settled ? 0 : geo.top * (1 - d);
    cam.style.transform = settled ? 'none' : `translate(${tx.toFixed(2)}px, ${ty.toFixed(2)}px) scale(${scale.toFixed(5)})`;
    element.style.setProperty('--ml-dive', Math.min(1, d).toFixed(4));
  }, []);

  const ticks = useRef<HTMLElement[]>([]);
  const lastRail = useRef('');
  const curText = useRef<HTMLSpanElement>(null);
  const renderRail = useCallback((front: number) => {
    const { passed } = motion.current;
    const c = passed ?? front;
    const focus = passed ?? motion.current.hover ?? c;
    const key = `${focus.toFixed(3)}${passed === null ? '' : 'p'}`;
    if (key === lastRail.current) return;
    lastRail.current = key;
    const max = geometryRef.current.phone ? 1.9 : 2.6;
    const all = track.current?.querySelectorAll<HTMLElement>('.ml-tick');
    if (!all) return;
    ticks.current = [...all];
    const from = Math.max(0, Math.floor(focus) - 7);
    const to = Math.min(ticks.current.length - 1, Math.ceil(focus) + 7);
    ticks.current.forEach((tick, at) => {
      tick.toggleAttribute('data-passed', passed !== null && at <= passed + 0.02);
      if (at < from - 1 || at > to + 1) {
        if (tick.style.transform) tick.style.transform = '';
        return;
      }
      const distance = at - focus;
      tick.style.transform = `translateY(-50%) scaleX(${(1 + max * Math.exp(-(distance * distance) / 3.2)).toFixed(3)})`;
    });
    const cursor = track.current?.querySelector<HTMLElement>('.ml-cur');
    const height = railHeight.current;
    const { count: total } = laneRef.current;
    motion.current.ticks = passed === null ? total : (motion.current.ticks || total) + (total - (motion.current.ticks || total)) * 0.12;
    if (cursor && height)
      cursor.style.transform = `translateY(${tickY(Math.max(0, Math.min(total - 1, c)), motion.current.ticks, height).toFixed(2)}px)`;
  }, []);

  const onPass = useCallback(
    (at: number | null) => {
      motion.current.passed = at;
      renderRail(motion.current.mark.value);
      const stop = at === null ? undefined : laneRef.current.stops[Math.round(at)];
      const label = stop ? railLabel(stop, true) : '';
      if (curText.current && curText.current.textContent !== label) curText.current.textContent = label;
    },
    [renderRail],
  );

  // ---------- one frame ----------
  const render = useCallback(
    (seconds = 0) => {
      const geo = geometryRef.current;
      const { travel } = laneRef.current;
      const c = travel.value;
      const e = motion.current.spread.value;
      const d = motion.current.dive.value;
      if (motion.current.swap && (c > 0.01 || d > 0.001)) motion.current.swap.finish();
      let passes = false;
      const { leap, mark } = motion.current;
      if (!leap) mark.snap(c);
      const left = leap && new Set(leap.cards);
      const landing = motion.current.dragging ? null : travel.target;
      for (const [at, card] of cards.current) {
        const behind = left?.has(at) === true;
        if (leap && !behind && (leap.back ? at < leap.edge : at > leap.edge)) {
          card.style.visibility = 'hidden';
          continue;
        }
        const pass = passing(
          at - (behind && leap ? leap.shift : 0) - c,
          reducedRef.current ? undefined : past.current.get(card),
          seconds,
          travel.velocity,
          at === landing,
        );
        past.current.set(card, pass.past);
        if (pass.late) passes = true;
        const { depth } = pass;
        const unseen = pass.past >= 1 || depth >= GONE;
        card.style.pointerEvents = unseen ? 'none' : '';
        card.style.visibility = unseen && reducedRef.current ? 'hidden' : '';
        // Drawing a window takes longer than a frame, so one that comes next is drawn before it can be seen.
        if (unseen) {
          card.style.transform = '';
          card.style.opacity = UNSEEN;
          continue;
        }
        let opacity = 1;
        if (pass.past > 0) opacity = 1 - pass.past;
        else if (depth > FADES) opacity = Math.max(0, 1 - (depth - FADES) / (GONE - FADES));
        const z = (pass.late - depth) * geo.G * e;
        // The browser squares the round corners of what has a real perspective, so its scale is worked out here.
        card.style.transform = Math.abs(z) < 0.01 ? '' : `scale(${(geo.P / (geo.P - z)).toFixed(5)})`;
        card.style.opacity = opacity >= 0.999 ? '' : opacity.toFixed(3);
        const far = Math.max(0, depth) * e;
        const dim = card.children[1] as HTMLElement | undefined;
        const rim = card.children[2] as HTMLElement | undefined;
        if (dim) dim.style.opacity = (far <= 0.001 ? 0 : Math.min(0.66, 0.05 + far * 0.12)).toFixed(3);
        if (rim) {
          const lit = Math.max(0, 1 - Math.abs(depth) * 2.2);
          rim.style.visibility = lit > 0 ? '' : 'hidden';
          rim.style.opacity = lit.toFixed(3);
        }
      }
      if (stage.current) stage.current.style.opacity = d > 0 ? (1 - smooth(0.25, 0.6, d)).toFixed(3) : '';
      const chrome = d > 0 ? (1 - smooth(0, 0.35, d)).toFixed(3) : '';
      for (const element of root.current?.querySelectorAll<HTMLElement>('.ml-chrome') ?? []) element.style.opacity = chrome;
      renderDive(d);
      motion.current.sky.view?.draw(
        c + motion.current.sky.at,
        travel.velocity + motion.current.dive.velocity * 4,
        e,
        { x: motion.current.pointer.cx, y: motion.current.pointer.cy },
        reducedRef.current,
      );
      const vp = root.current?.querySelector<HTMLElement>('.ml-vp-in');
      if (vp)
        vp.style.transform = `translate(${(motion.current.pointer.cx * (geo.phone ? 2 : 5.5)).toFixed(2)}px, ${(motion.current.pointer.cy * (geo.phone ? 1.5 : 3.5)).toFixed(2)}px)`;
      const near = Math.max(0, Math.min(laneRef.current.count - 1, Math.round(c)));
      if (near !== motion.current.near) {
        const was = motion.current.near;
        motion.current.near = near;
        cards.current.get(was)?.removeAttribute('data-front');
        cards.current.get(near)?.setAttribute('data-front', '');
      }
      const reached = Math.max(0, Math.min(laneRef.current.count - 1, Math.round(mark.value)));
      if (reached !== laneRef.current.index) laneRef.current.setIndex(reached);
      renderRail(mark.value);
      return passes;
    },
    [renderDive, renderRail],
  );

  // ---------- the loop: it only runs while something moves ----------
  const tick = useCallback(
    (now: number) => {
      motion.current.raf = 0;
      motion.current.recount = false;
      const dt = frameSeconds(now, motion.current.last);
      motion.current.last = now;
      const still = reducedRef.current;
      const { travel } = laneRef.current;
      let travelling = false;
      if (!motion.current.dragging && travel.step(dt, still)) travelling = true;
      // Nothing lies beyond now and the oldest moment.
      const inside = clamp(travel.value, 0, laneRef.current.count - 1);
      if (inside !== travel.value) {
        travel.value = inside;
        travel.velocity = 0;
      }
      const { leap, mark } = motion.current;
      if (leap) {
        [mark.target, mark.stiffness, mark.damping] = [travel.target, travel.stiffness, travel.damping];
        if (mark.step(dt, still)) travelling = true;
        if (!travelling) {
          motion.current.leap = null;
          if (!motion.current.leaving) setWay(({ bank }) => ({ bank, leap: null }));
        }
      }
      if (motion.current.dive.step(dt, still)) travelling = true;
      let moving = travelling;
      if (motion.current.spread.step(dt, still)) moving = true;
      const p = motion.current.pointer;
      if (!still && (Math.abs(p.x - p.cx) > 0.002 || Math.abs(p.y - p.cy) > 0.002)) {
        const f = 1 - Math.exp(-dt * 3.2);
        p.cx += (p.x - p.cx) * f;
        p.cy += (p.y - p.cy) * f;
        moving = true;
      }
      if (render(dt)) moving = true;
      if (root.current) root.current.dataset.mlMoving = moving || motion.current.dragging ? '1' : '';
      // Leaving waits for the travel and the dive only; the pointer may still drift.
      if (!travelling && !motion.current.dragging && motion.current.onSettle) {
        const settle = motion.current.onSettle;
        motion.current.onSettle = null;
        settle();
      }
      if ((moving || motion.current.dragging) && !motion.current.raf) motion.current.raf = requestAnimationFrame(tick);
    },
    [render],
  );
  const kick = useCallback(() => {
    if (!motion.current.raf) {
      motion.current.last = performance.now();
      motion.current.raf = requestAnimationFrame(tick);
    }
  }, [tick]);

  /** Leaves out the middle of a long way, before the lane sets off. */
  const leap = useCallback((to: number) => {
    const { travel, count: total } = laneRef.current;
    const before = motion.current.leap;
    const next = reducedRef.current ? null : leapTo(travel.value, to, total, before);
    if (next) {
      const { at, kept, ...rest } = next;
      if (!before) {
        motion.current.mark.snap(travel.value);
        motion.current.mark.velocity = travel.velocity;
      }
      motion.current.sky.at += travel.value - at;
      travel.value = at;
      travel.stiffness = LEAPING;
      travel.damping = 2 * 0.92 * Math.sqrt(LEAPING);
      motion.current.leap = rest;
      setWay(({ bank }) => ({ bank: kept ? bank : bank ? 0 : 1, leap: rest }));
    } else if (before) {
      const beyond = before.back ? to < before.edge : to > before.edge;
      const longer = beyond
        ? null
        : { ...before, first: Math.min(before.first, Math.max(0, to - BEHIND)), last: Math.max(before.last, Math.min(total - 1, to + AHEAD)) };
      motion.current.leap = longer;
      setWay(({ bank }) => ({ bank, leap: longer }));
    }
  }, []);
  const goTo = useCallback(
    (to: number, stiffness = TRAVEL) => {
      if (!motion.current.leaving) motion.current.onSettle = null;
      const { goTo: move, travel, view, back } = laneRef.current;
      if (view !== 'lane') back();
      const was = Math.round(travel.value);
      leap(move(to, stiffness));
      if (reducedRef.current) {
        travel.snap();
        render();
        if (was === Math.round(travel.target)) return;
        const now = performance.now();
        // One soft change per movement. At every step of a scroll it would strobe.
        if (now - motion.current.steppedAt > 400) stage.current?.animate([{ opacity: 0.35 }, { opacity: 1 }], { duration: 180, easing: 'ease-out' });
        motion.current.steppedAt = now;
        return;
      }
      kick();
    },
    [kick, render, leap],
  );

  // ---------- open and leave ----------
  useLayoutEffect(() => {
    const element = root.current;
    const canvas = sky.current;
    if (!element) return;
    if (canvas) {
      const tint = getComputedStyle(element).getPropertyValue('--ml-rim-rgb').trim() || '196 220 211';
      motion.current.sky.view = new LaneSky(canvas, geometryRef.current, tint);
    }
    const app = document.getElementById('root');
    document.documentElement.dataset.mlOpen = '';
    const geo = geometryRef.current;
    motion.current.near = -1;
    if (reducedRef.current || !app) {
      motion.current.entering = false;
      render();
      element.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 220, easing: 'ease-out' });
      if (app) motion.current.held = [app.animate([{ opacity: 0 }, { opacity: 0 }], { duration: 1, delay: 220, fill: 'forwards' })];
      app?.setAttribute('inert', '');
      element.focus({ preventScroll: true });
      if (laneRef.current.start) goTo(laneRef.current.start);
      return;
    }
    motion.current.spread.snap(0);
    render();
    const [easing, duration] = springEasing(...OPEN, 1, 0.0003);
    liftPage(app, element, geo);
    element.dataset.entering = '';
    motion.current.held = [
      // Anything but the transform in here makes the browser draw the whole page again in every frame.
      app.animate([{ transform: 'none' }, { transform: frontTransform(geo) }], { duration, easing, fill: 'forwards' }),
    ];
    const starting = [
      ...motion.current.held,
      ...[...element.querySelectorAll('.ml-head, .ml-rail, .ml-strip')].map((part) =>
        part.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 280, delay: duration * 0.55, easing: 'ease-out', fill: 'backwards' }),
      ),
    ];
    let open = true;
    let spreadTimer = 0;
    // The first frame of the lane takes long. A shrink that already runs meanwhile would start with a jump.
    for (const animation of starting) animation.pause();
    requestAnimationFrame(() =>
      requestAnimationFrame(() => {
        if (!open || motion.current.leaving) return;
        for (const animation of starting) animation.play();
        spreadTimer = window.setTimeout(() => {
          if (motion.current.leaving) return;
          motion.current.spread.target = 1;
          kick();
        }, duration * 0.42);
      }),
    );
    const lift = motion.current.held[0];
    const done = () => {
      if (!open || motion.current.leaving || !lift) return;
      delete element.dataset.entering;
      app.setAttribute('inert', '');
      motion.current.entering = false;
      const swap = app.animate([{ opacity: 1 }, { opacity: 0 }], { duration: SWAP_MS, fill: 'forwards' });
      motion.current.swap = swap;
      motion.current.held = [lift, swap];
      const swapped = () => {
        motion.current.swap = null;
        if (!open || motion.current.leaving) return;
        lift.cancel();
        motion.current.held = [swap];
        dropPage(app);
        if (laneRef.current.start) goTo(laneRef.current.start);
      };
      swap.finished.then(swapped, () => undefined);
      kick();
    };
    lift?.finished.then(done, () => undefined);
    element.focus({ preventScroll: true });
    return () => {
      open = false;
      window.clearTimeout(spreadTimer);
    };
  }, [render, kick, goTo]);

  useEffect(
    () => () => {
      cancelAnimationFrame(motion.current.raf);
      motion.current.raf = 0;
      for (const animation of motion.current.held) animation.cancel();
      const app = document.getElementById('root');
      if (app) dropPage(app);
      app?.removeAttribute('inert');
      delete document.documentElement.dataset.mlOpen;
    },
    [],
  );

  const leave = useCallback(() => {
    const element = root.current;
    const app = document.getElementById('root');
    if (motion.current.leaving || !element) return;
    motion.current.leaving = true;
    const { travel, closeSheet, back, view } = laneRef.current;
    // After a flight the restored Home stays in front until the page grows out of it.
    const landed = flying.current;
    if (!landed) closeSheet();
    if (view !== 'lane') back();
    const finish = () => {
      if (element.isConnected) laneRef.current.leave();
    };
    if (reducedRef.current || !app) {
      for (const animation of motion.current.held) animation.cancel();
      element.animate([{ opacity: getComputedStyle(element).opacity }, { opacity: 0 }], { duration: 200, fill: 'forwards' }).onfinish = finish;
      return;
    }
    let ready = false;
    /** The page is drawn again before the way back, not at its end. */
    const prepare = () => {
      ready = true;
      liftPage(app, element, geometryRef.current);
      const before = motion.current.held;
      const there = { transform: frontTransform(geometryRef.current), opacity: BARELY };
      motion.current.held = [app.animate([there, there], { duration: 1, fill: 'both' })];
      for (const animation of before) animation.cancel();
    };
    const collapse = () => {
      const [lift] = motion.current.held;
      // Reversing an animation that has not moved yet would play it from its end.
      if (motion.current.entering && !Number(lift?.currentTime)) return finish();
      motion.current.spread.target = 0;
      kick();
      const geo = geometryRef.current;
      const [easing, duration] = springEasing(...OPEN, 1, 0.0003);
      element.dataset.leaving = '';
      let grow: Animation;
      let wait = 0;
      if (motion.current.entering && lift) {
        grow = lift;
        grow.reverse();
      } else {
        const repaint = ready ? 0 : REPAINT_MS;
        wait = repaint + SWAP_MS;
        liftPage(app, element, geo);
        grow = app.animate([{ transform: frontTransform(geo) }, { transform: 'none' }], { duration, delay: wait, easing, fill: 'both' });
        const swap = app.animate([{ opacity: Math.max(BARELY, motion.current.swap ? Number(getComputedStyle(app).opacity) : 0) }, { opacity: 1 }], {
          duration: SWAP_MS,
          delay: repaint,
          fill: 'both',
        });
        for (const animation of motion.current.held) animation.cancel();
        motion.current.held = [grow, swap];
      }
      motion.current.swap = null;
      if (!wait) app.removeAttribute('inert');
      const fade = (part: Element | null, timing: KeyframeAnimationOptions) =>
        part?.animate([{ opacity: getComputedStyle(part).opacity }, { opacity: 0 }], { fill: 'both', ...timing });
      for (const part of element.querySelectorAll('.ml-head, .ml-rail, .ml-strip')) fade(part, { duration: 160, delay: wait });
      fade(stage.current, { duration: 120, delay: wait + 60 });
      grow.finished.then(finish, finish);
    };
    if (landed) return collapse();
    travel.target = 0;
    travel.stiffness = TRAVEL;
    travel.damping = 2 * 0.8 * Math.sqrt(TRAVEL);
    leap(0);
    if (travel.value < 0.02 && motion.current.dive.value < 0.01) collapse();
    else {
      motion.current.onSettle = collapse;
      prepare();
      const { target } = travel;
      travel.target = travel.value;
      requestAnimationFrame(() =>
        requestAnimationFrame(() => {
          travel.target = target;
          kick();
        }),
      );
    }
  }, [kick, leap]);

  // ---------- a put back flies ----------
  const stay = useCallback(() => {
    const { closeSheet, travel, setIndex } = laneRef.current;
    travel.snap(0);
    setIndex(0);
    closeSheet();
    stage.current?.animate?.([{ opacity: 0 }, { opacity: 1 }], { duration: 260, easing: 'ease-out' });
    root.current?.focus({ preventScroll: true });
  }, []);
  useEffect(() => {
    if (!away) return;
    if (laneRef.current.view !== 'lane') laneRef.current.back();
    root.current?.focus({ preventScroll: true });
  }, [away]);

  // ---------- the view decides how deep we are ----------
  useEffect(() => {
    motion.current.dive.target = lane.view === 'lane' ? 0 : 1;
    if (reducedRef.current) {
      motion.current.dive.snap();
      render();
      inside.current?.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 200 });
    } else kick();
  }, [lane.view, kick, render]);

  const [spare, setSpare] = useState(0);
  const farAway = !way.leap && !reduced && index > HOME_CARDS + BEHIND + 1;
  useEffect(() => {
    if (!farAway) return setSpare(0);
    if (spare === HOME_CARDS) return;
    // A new window makes the browser work out the styles of every other one again, so it waits until the lane rests.
    let timer = 0;
    const add = (wait: number) => {
      timer = window.setTimeout(() => {
        const { travel } = laneRef.current;
        if (motion.current.dragging || travel.value !== travel.target) add(350);
        else setSpare(spare + 1);
      }, wait);
    };
    add(spare ? 90 : 350);
    return () => window.clearTimeout(timer);
  }, [farAway, spare]);

  const drawnStops = useRef(stops);
  // Cards that were just added lie in front of everything until they are drawn, so this cannot wait for the next frame.
  // biome-ignore lint/correctness/useExhaustiveDependencies: New windows, a new front or a new rail height draw at once.
  useLayoutEffect(() => {
    lastRail.current = '';
    if (drawnStops.current !== stops) {
      drawnStops.current = stops;
      motion.current.recount = true;
      if (motion.current.leap) {
        motion.current.leap = null;
        setWay(({ bank }) => ({ bank, leap: null }));
      }
    }
    if (motion.current.recount) past.current = new WeakMap();
    render();
    kick();
  }, [stops, index, way, spare, trackHeight, render, kick]);

  // Another Orbis is running now, so the page is loaded again. The restored Home fills the screen until it is there.
  const reopen = useCallback(() => {
    const element = root.current;
    if (motion.current.leaving || !element) return;
    motion.current.leaving = true;
    const open = () => {
      leaveForGood();
      window.location.replace('/');
    };
    const frame = element.querySelector<HTMLElement>('.ml-j-frame');
    if (reducedRef.current || !frame || laneRef.current.journey?.phase !== 'arrived') return open();
    const { left, top, k } = geometryRef.current;
    const [easing, duration] = springEasing(...OPEN, 1, 0.0003);
    const home = [...frame.querySelectorAll('.ml-j-window')].at(-1)?.querySelector('.ml-now-copy');
    const carried = home && !currentOwnTheme() ? carryHome(home) : undefined;
    element.dataset.leaving = '';
    for (const part of element.querySelectorAll('.ml-head, .ml-rail, .ml-j-strip'))
      part.animate([{ opacity: getComputedStyle(part).opacity }, { opacity: 0 }], { duration: 160, fill: 'both' });
    frame.style.transformOrigin = '0 0';
    frame
      .animate([{ transform: 'none' }, { transform: `translate(${-left}px, ${-top}px) scale(${1 / k})`, borderRadius: '0' }], {
        duration,
        easing,
        fill: 'both',
      })
      .finished.then(() => carried)
      .then(open, open);
  }, []);
  const whole = lane.server !== null;
  const over = lane.server?.over === true;
  useEffect(() => {
    if (over) reopen();
  }, [over, reopen]);

  const leaveFlight = useCallback(() => {
    const { journey: flown, stopAdding, server } = laneRef.current;
    if (server) {
      if (flown?.phase === 'arrived' || flown?.phase === 'failed') reopen();
    } else if (flown?.phase === 'saving') void stopAdding();
    else if (flown?.phase === 'arrived') leave();
    else stay();
  }, [leave, stay, reopen]);

  // ---------- input ----------
  useEffect(() => {
    const onResize = () => {
      const next = measure(window.innerWidth, window.innerHeight);
      setGeometry(next);
      motion.current.sky.view?.resize(next);
      kick();
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [kick]);

  useLayoutEffect(() => {
    const element = track.current;
    if (!element) return;
    const observer = new ResizeObserver(() => setTrackHeight(element.clientHeight));
    observer.observe(element);
    setTrackHeight(element.clientHeight);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const element = root.current;
    if (!element) return;
    const onWheel = (event: WheelEvent) => {
      const { sheet, view, travel, count: total } = laneRef.current;
      if (sheet || view !== 'lane') return;
      event.preventDefault();
      const gliding = event.timeStamp - motion.current.glidedAt < 200;
      const { target, notch } = wheelTravel({ y: event.deltaY, x: event.deltaX, mode: event.deltaMode }, travel.target, total, gliding);
      if (!notch) motion.current.glidedAt = event.timeStamp;
      window.clearTimeout(motion.current.snapTimer);
      if (notch || reducedRef.current) {
        goTo(Math.round(target));
        return;
      }
      laneRef.current.goTo(Math.round(target), TRAVEL);
      travel.target = target;
      motion.current.snapTimer = window.setTimeout(() => goTo(Math.round(travel.target)), 130);
      kick();
    };
    const onPointer = (event: PointerEvent) => {
      if (event.pointerType !== 'mouse' || reducedRef.current) return;
      const geo = geometryRef.current;
      motion.current.pointer.x = Math.max(-1, Math.min(1, (event.clientX - geo.vw / 2) / (geo.vw / 2)));
      motion.current.pointer.y = Math.max(-1, Math.min(1, (event.clientY - geo.vh / 2) / (geo.vh / 2)));
      kick();
    };
    element.addEventListener('wheel', onWheel, { passive: false });
    element.addEventListener('pointermove', onPointer);
    return () => {
      element.removeEventListener('wheel', onWheel);
      element.removeEventListener('pointermove', onPointer);
    };
  }, [goTo, kick]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const element = root.current;
      if (!element || motion.current.leaving) return;
      const { sheet, view, back, closeSheet, travel, count: total, openInside } = laneRef.current;
      if (element.querySelector('[role="menu"]')) return;
      if (event.key === 'Escape') {
        event.preventDefault();
        if (flying.current) leaveFlight();
        else if (sheet) closeSheet();
        else if (view !== 'lane') back();
        else leave();
        return;
      }
      if (event.key === 'Tab') {
        const scope =
          element.querySelector<HTMLElement>(flying.current ? '.ml-journey' : sheet ? '.ml-ask' : view === 'files' ? '.ml-files' : '.ml') ?? element;
        const focusable = [...scope.querySelectorAll<HTMLElement>('button:not([disabled]), input:not([disabled]), [tabindex="0"]')].filter(
          (node) => (node.offsetParent !== null || node === document.activeElement) && !node.closest('[inert]'),
        );
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        if (first && last) {
          if (event.shiftKey && document.activeElement === first) {
            event.preventDefault();
            last.focus();
          } else if (!event.shiftKey && document.activeElement === last) {
            event.preventDefault();
            first.focus();
          }
        }
        return;
      }
      if (sheet || view === 'files') return;
      if (event.target instanceof HTMLInputElement) return;
      if (view === 'inside') return;
      const to = keyTarget(event.key, travel.target, total);
      if (to !== null) {
        event.preventDefault();
        goTo(to);
        return;
      }
      if ((event.key === 'Enter' || event.key === ' ') && (event.target === element || event.target === track.current)) {
        event.preventDefault();
        openInside();
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [goTo, leave, leaveFlight]);

  /** One press shows what a moment holds, also when it lies further back. */
  const look = (at: number) => {
    if (at !== lane.travel.target || at !== lane.travel.value) goTo(at);
    if (at === 0) return;
    if (reducedRef.current || at === lane.travel.value) return laneRef.current.openInside();
    motion.current.onSettle = () => {
      if (laneRef.current.travel.target === at) laneRef.current.openInside();
    };
  };

  const drag = useRef<{ x: number; y: number; c: number; id: number; samples: [number, number][] } | null>(null);
  const pxPer = g.phone ? 64 : 88;
  const onStageDown = (event: React.PointerEvent) => {
    if (lane.view !== 'lane' || lane.sheet || event.button > 0) return;
    drag.current = {
      x: event.clientX,
      y: event.clientY,
      c: lane.travel.value,
      id: event.pointerId,
      samples: [[performance.now(), lane.travel.value]],
    };
  };
  const onStageMove = (event: React.PointerEvent) => {
    const down = drag.current;
    if (!down) return;
    const dy = event.clientY - down.y;
    if (!motion.current.dragging && Math.hypot(event.clientX - down.x, dy) > 6) {
      motion.current.dragging = true;
      if (root.current) root.current.dataset.mlDragging = '1';
      stage.current?.setPointerCapture(down.id);
    }
    if (!motion.current.dragging) return;
    const max = count - 1;
    const c = clamp(down.c + dy / pxPer, 0, max);
    const now = performance.now();
    down.samples.push([now, c]);
    if (down.samples.length > 6) down.samples.shift();
    const [t0, c0] = down.samples[0] as [number, number];
    lane.travel.velocity = now > t0 ? (c - c0) / ((now - t0) / 1000) : 0;
    lane.travel.value = c;
    lane.travel.target = c;
    kick();
  };
  const onStageUp = (event?: React.PointerEvent) => {
    const down = drag.current;
    if (!down) return;
    const was = motion.current.dragging;
    motion.current.dragging = false;
    if (root.current) root.current.dataset.mlDragging = '';
    drag.current = null;
    if (was) {
      goTo(flickTarget(lane.travel.value, lane.travel.velocity, count));
      return;
    }
    if (event?.type === 'pointerup') {
      const hit = (event.target as HTMLElement).closest?.('.ml-card');
      if (hit) look(Number((hit as HTMLElement).dataset.i));
    }
  };

  const indexAt = (clientY: number) => {
    const element = track.current;
    if (!element) return 0;
    const rect = element.getBoundingClientRect();
    return Math.max(0, Math.min(count - 1, ((rect.height - 6 - (clientY - rect.top)) / (rect.height - 12)) * (count - 1)));
  };
  const scrub = useRef(false);

  // ---------- what is drawn ----------
  // Now is a copy of the whole page, so it is made once and stays.
  const slots = BEHIND + AHEAD + 1;
  const left = way.leap?.cards ?? [];
  const shown = new Map<number, number>([[0, 0]]);
  const show = (at: number, bank: number) => at > 0 && shown.set(1 + bank * slots + (at % slots), at);
  for (const at of left) show(at, 1 - way.bank);
  // As many windows at the ends of the lane as in between, because making a new one takes longer than changing one.
  const newest = clamp(index - BEHIND, 1, Math.max(1, count - slots));
  for (let at = way.leap?.first ?? newest; at <= Math.min(count - 1, way.leap?.last ?? newest + slots - 1); at++)
    if (!left.includes(at)) show(at, way.bank);
  for (let at = HOME_CARDS; at > HOME_CARDS - spare; at--) if (!way.leap && index - BEHIND > at) show(at, 1 - way.bank);
  const labels = useMemo(() => {
    const out: { at: number; text: string }[] = [];
    let week = '';
    stops.forEach((stop, at) => {
      if (stop.kind === 'now') {
        out.push({ at, text: 'Now' });
        return;
      }
      const date = new Date(stop.moment.at);
      date.setDate(date.getDate() - ((date.getDay() + 6) % 7));
      const monday = date.toDateString();
      if (monday !== week && at > 1) out.push({ at, text: daysAgo(stop.moment.at) < 2 ? dayLabel(stop.moment.at) : shortDate(stop.moment.at) });
      week = monday;
    });
    return out;
  }, [stops]);
  const insideStop = current.kind === 'moment' ? current : null;
  const insideApps = useMemo(() => (insideStop ? shotApps(insideStop, source.history) : []), [insideStop, source.history]);
  const insideShot = (stop: Stop) => ({
    stop,
    apps: insideApps,
    phone: g.phone,
    line: false,
    scope: lane.scope,
    serverName: source.serverName,
    appName: source.appName,
    appIcon: source.appIcon,
  });
  const style = {
    ...(theme?.wallpaper ? { '--ml-wallpaper': `url("${theme.wallpaper}")` } : undefined),
    '--ml-top': `${g.top}px`,
    '--ml-left': `${g.left}px`,
    '--ml-w': `${g.w}px`,
    '--ml-h': `${g.h}px`,
    '--ml-k': g.k.toFixed(5),
    '--ml-vw': `${g.vw}px`,
    '--ml-vh': `${g.vh}px`,
    '--ml-strip-top': `${g.stripTop}px`,
    '--ml-vpx': `${g.vpx}px`,
    '--ml-vpy': `${g.vpy}px`,
    '--ml-rail': `${g.rail}px`,
    '--ml-spring': PANEL_EASING,
    '--ml-spring-ms': `${PANEL_MS}ms`,
  } as CSSProperties;
  const scopeName = lane.scope ? source.appName(lane.scope) : null;
  const restore = source.history?.restore;
  const currentStop = stops[index];
  return (
    <div
      part="lane"
      className="ml"
      data-themed={theme ? '' : undefined}
      ref={host}
      role="dialog"
      aria-modal="true"
      aria-label={scopeName ? `${MEMORY_LANE}, ${scopeName}` : MEMORY_LANE}
      tabIndex={-1}
      data-phone={g.phone ? '1' : undefined}
      data-reduced={reduced ? '' : undefined}
      data-bs-theme={theme ? resolvedMode : 'dark'}
      data-now={index === 0 ? '1' : undefined}
      data-view={lane.view}
      data-journey={journey ? '' : undefined}
      style={style}
    >
      <DropdownMenuBoundary container={menuHost}>
        {shots ? (
          <ErrorBoundary fallback={null} onError={() => shots.fail()}>
            <Suspense>
              <HomeStage
                source={source}
                stops={stops}
                index={index}
                shots={shots}
                travel={lane.travel}
                flying={() => motion.current.leap !== null}
                only={journey?.moment.id}
              />
            </Suspense>
          </ErrorBoundary>
        ) : null}
        <div className="ml-space" aria-hidden="true">
          {theme ? null : (
            <>
              <canvas className="ml-sky" ref={sky} />
              <span className="ml-haze" />
              <span className="ml-vp">
                <span className="ml-vp-in">
                  <Galaxy size={g.phone ? 44 : 60} />
                </span>
              </span>
            </>
          )}
        </div>
        <div
          className="ml-stage"
          ref={stage}
          onPointerDown={onStageDown}
          onPointerMove={onStageMove}
          onPointerUp={onStageUp}
          onPointerCancel={() => onStageUp()}
          onLostPointerCapture={() => onStageUp()}
          aria-hidden="true"
        >
          {/* In the order of their slots, because a card that moves inside the page is drawn again with everything in it. */}
          {[...shown]
            .sort(([a], [b]) => a - b)
            .map(([slot, at]) => {
              const stop = stops[at];
              if (!stop) return null;
              return (
                <Card
                  key={slot}
                  lane={lane}
                  source={source}
                  scope={lane.scope}
                  stop={stop}
                  index={at}
                  phone={g.phone}
                  shots={shots}
                  register={register}
                />
              );
            })}
        </div>
        <button type="button" className="ml-hit" aria-label="Open this moment" onClick={() => lane.openInside()} />
        <div className="ml-inside" ref={inside} aria-hidden="true">
          <div className="ml-inside-cam" ref={insideCam}>
            {insideStop ? shots ? <HomeShot {...insideShot(insideStop)} shots={shots} /> : <LaneShot {...insideShot(insideStop)} /> : null}
          </div>
        </div>
        <header className="ml-head ml-chrome">
          <div className="ml-title">
            <MemoryLaneTile size={g.phone ? 26 : 28} />
            <h1 part="lane.title">{MEMORY_LANE}</h1>
            {scopeName && lane.scope ? (
              <span className="ml-scope">
                <AppPicture src={source.appIcon(lane.scope)} width={18} height={18} />
                <span>{scopeName}</span>
                <button type="button" className="ml-scope-x" aria-label="Show the whole server" onClick={() => lane.rescope(null)}>
                  <IconX size={14} aria-hidden="true" />
                </button>
              </span>
            ) : g.phone ? null : (
              <span part="lane.text" className="ml-sub">
                {source.serverName} · <span className="ml-num">{count - 1}</span> {count === 2 ? 'moment' : 'moments'}
              </span>
            )}
          </div>
          {g.phone ? (
            <button part="button" type="button" className="ml-ibtn ml-glass" aria-label="Back to now" onClick={leave}>
              <IconArrowBackUp size={18} aria-hidden="true" />
            </button>
          ) : (
            <button part="button" type="button" className="ml-btn ml-glass" onClick={leave}>
              <IconArrowBackUp size={16} aria-hidden="true" />
              <span>Back to now</span>
            </button>
          )}
        </header>
        <nav part="lane.timeline" className="ml-rail ml-chrome" aria-label="Timeline" inert={away}>
          <button
            part="button"
            type="button"
            className="ml-ibtn ml-chev"
            aria-label="Older"
            disabled={index >= count - 1}
            onClick={() => goTo(Math.round(lane.travel.target) + 1)}
          >
            <IconChevronUp size={18} aria-hidden="true" />
          </button>
          <div
            className="ml-track"
            ref={track}
            role="slider"
            tabIndex={0}
            aria-label="Moment"
            aria-orientation="vertical"
            aria-valuemin={0}
            aria-valuemax={count - 1}
            aria-valuenow={index}
            aria-valuetext={currentStop ? stopLabel(lane, currentStop) : ''}
            onPointerDown={(event) => {
              scrub.current = true;
              track.current?.setPointerCapture(event.pointerId);
              goTo(indexAt(event.clientY), 700);
            }}
            onPointerMove={(event) => {
              if (event.pointerType === 'mouse' || scrub.current) {
                motion.current.hover = indexAt(event.clientY);
                setHover(Math.round(motion.current.hover));
                lastRail.current = '';
                renderRail(motion.current.mark.value);
              }
              if (scrub.current) {
                lane.travel.target = indexAt(event.clientY);
                lane.travel.stiffness = 700;
                lane.travel.damping = 2 * 0.8 * Math.sqrt(700);
                kick();
              }
            }}
            onPointerLeave={() => {
              if (scrub.current) return;
              motion.current.hover = null;
              setHover(null);
              lastRail.current = '';
              renderRail(motion.current.mark.value);
            }}
            onPointerUp={() => {
              if (!scrub.current) return;
              scrub.current = false;
              goTo(Math.round(lane.travel.target));
            }}
            onPointerCancel={() => {
              scrub.current = false;
            }}
          >
            {trackHeight
              ? stops.map((stop, at) => (
                  <i
                    key={stopKey(stop)}
                    className="ml-tick"
                    style={{ top: `${Math.round(tickY(at, count, trackHeight))}px` }}
                    data-on={at === index ? '' : undefined}
                    data-amber={stop.kind === 'moment' && (stop.shape.incomplete.length || stop.shape.cutShort) ? '' : undefined}
                    data-small={stop.kind === 'moment' && stop.shape.single ? '' : undefined}
                  />
                ))
              : null}
            {trackHeight && !g.phone
              ? labels.map(({ at, text }) => {
                  const away = Math.min(Math.abs(at - index), hover === null ? 99 : Math.abs(at - hover));
                  return (
                    <span
                      key={`${at}-${text}`}
                      className="ml-lab"
                      style={{ top: `${Math.round(tickY(at, count, trackHeight))}px`, opacity: away < 1.6 ? 0 : away < 2.6 ? away - 1.6 : 1 }}
                    >
                      {text}
                    </span>
                  );
                })
              : null}
            <span className="ml-cur">
              {flight && flight.phase !== 'waiting' ? (
                <span className="ml-cur-text" key="passed" ref={curText} />
              ) : (
                <span className="ml-cur-text">{currentStop ? railLabel(currentStop) : ''}</span>
              )}
            </span>
            {hover !== null && hover !== index && trackHeight && stops[hover] ? (
              <span className="ml-hov" style={{ transform: `translateY(${Math.round(tickY(hover, count, trackHeight))}px)` }}>
                {railLabel(stops[hover] as Stop)}
              </span>
            ) : null}
          </div>
          <button
            part="button"
            type="button"
            className="ml-ibtn ml-chev"
            aria-label="Newer"
            disabled={index <= 0}
            onClick={() => goTo(Math.round(lane.travel.target) - 1)}
          >
            <IconChevronDown size={18} aria-hidden="true" />
          </button>
        </nav>
        <div className="ml-strip ml-chrome" inert={away}>
          {current.kind === 'now' ? (
            <>
              <div className="ml-strip-text">
                <p part="lane.title" className="ml-when">
                  <b>Now</b>
                  <span>{scopeName ? `${scopeName} as it is` : `${source.serverName} as it is`}</span>
                </p>
                <p part="lane.text" className="ml-facts">
                  {count > 1 ? (
                    <span>
                      {count - 1} {count === 2 ? 'moment' : 'moments'} behind you
                    </span>
                  ) : (
                    <span>No moments yet</span>
                  )}
                  {restore?.status === 'running' ? <span className="ml-amber">Restoring · {restore.message}</span> : null}
                </p>
              </div>
              <div className="ml-actions">
                {count > 1 ? (
                  <span className="ml-hint">
                    {g.phone ? (
                      'Swipe down to go back'
                    ) : (
                      <>
                        Scroll or press <kbd>↑</kbd> to go back
                      </>
                    )}
                  </span>
                ) : null}
              </div>
            </>
          ) : (
            <>
              <div className="ml-strip-text">
                <p part="lane.title" className="ml-when">
                  <b>
                    {dayLabel(current.moment.at)} at <span className="ml-num">{time(current.moment.at)}</span>
                  </b>
                  <span>{whyLabel(current.moment, source.appName)}</span>
                </p>
                <p part="lane.text" className="ml-facts">
                  {lane.scope ? (
                    <span>{scopeName}</span>
                  ) : current.shape.cutShort ? (
                    <span className="ml-amber">
                      <IconAlertTriangle size={14} aria-hidden="true" />
                      {shapeLabel(current.shape, source.appName)}
                    </span>
                  ) : (
                    <span>{shapeLabel(current.shape, source.appName)}</span>
                  )}
                  {current.moment.addedBytes !== null && !lane.scope ? (
                    <>
                      <span className="ml-dot" aria-hidden="true" />
                      <span>
                        <span className="ml-num">{size(current.moment.addedBytes)}</span> added
                      </span>
                    </>
                  ) : null}
                  {current.shape.incomplete.length && (!lane.scope || current.shape.incomplete.includes(lane.scope)) ? (
                    <>
                      <span className="ml-dot" aria-hidden="true" />
                      <span className="ml-amber">
                        <IconAlertTriangle size={14} aria-hidden="true" />
                        {list(current.shape.incomplete.map(source.appName))} incomplete
                      </span>
                    </>
                  ) : null}
                </p>
              </div>
              <MomentActions lane={lane} />
            </>
          )}
        </div>
        {/* What comes and goes has its own box, or the browser works out the styles of the whole lane again. */}
        <div className="ml-over">
          {lane.view === 'inside' && !journey ? <MomentContents lane={lane} phone={g.phone} /> : null}
          {lane.view === 'files' && !journey ? <MomentFiles lane={lane} phone={g.phone} /> : null}
        </div>
        <div className="ml-over">
          {flight ? (
            <LaneJourney
              key={flights}
              lane={lane}
              journey={flight}
              slot={g}
              reduced={reduced}
              shots={shots}
              fading={!journey && flight.phase !== 'waiting'}
              ready={() => !motion.current.entering && motion.current.dive.value < 0.01}
              pointer={() => [motion.current.pointer.cx, motion.current.pointer.cy]}
              onPass={onPass}
              onArrive={whole ? reopen : leave}
              onStay={whole ? reopen : stay}
            />
          ) : null}
        </div>
        <div className="ml-over">
          {asking ? (
            <>
              {/* biome-ignore lint/a11y/useKeyWithClickEvents: Escape closes the popup as well. */}
              {/* biome-ignore lint/a11y/noStaticElementInteractions: The scrim is only a pointer shortcut for Escape. */}
              <div className="ml-scrim" data-state={closing ? 'closed' : 'open'} onClick={() => lane.closeSheet()} />
              <RestorePopup lane={asking} phone={g.phone} themed={Boolean(theme)} closing={closing} />
            </>
          ) : null}
        </div>
        <p className="ml-sr" aria-live="polite">
          {currentStop ? stopLabel(lane, currentStop) : ''}
        </p>
      </DropdownMenuBoundary>
    </div>
  );
}
