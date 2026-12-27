import { IconAlertTriangle, IconArrowBackUp, IconChevronDown, IconChevronUp, IconX } from '@tabler/icons-react';
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { DropdownMenuBoundary } from '@/components/ui/DropdownMenu/DropdownMenu';
import { useReducedMotion } from '@/desktop/motion-preferences';
import { Spring, frameSeconds, smooth } from '@/desktop/spring';
import { appsAround, flickTarget, keyTarget, passing, wheelTravel, type Stop } from './lane-model';
import { MEMORY_LANE } from './memory-lane-name';
import { MemoryLaneTile } from './memory-lane-icon';
import { MomentActions, MomentContents, MomentFiles } from './lane-panels';
import { PutBackSheet } from './lane-sheet';
import { Galaxy, LaneShot, type ShotApp } from './lane-shot';
import { useDesktopDisplay } from '@/desktop/preferences';
import { useLook } from '@/modules/themes/active-look';
import { LaneSky } from './lane-sky';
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

const BEHIND = 3;
const AHEAD = 7;
/** Every travel in the lane uses this one spring, so taps, held keys, wheel and flicks blend into each other. */
const TRAVEL = 240;
const OPEN: [number, number] = [240, 29];
/** The page and its copy in the lane never look exactly the same, so one fades over the other where they meet. */
const SWAP_MS = 140;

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

function shotApps(stop: Stop, all: MemoryLaneController['source']['history']): ShotApp[] {
  if (stop.kind !== 'moment') return [];
  const { moment, shape } = stop;
  const own = new Map(moment.apps.map((part) => [part.urn, part]));
  const around = appsAround(moment, all?.moments ?? []);
  const apps: ShotApp[] = around.map((urn) => {
    const part = own.get(urn);
    if (!part) return { urn, state: shape.single ? 'faded' : undefined };
    if (!part.complete) return { urn, state: 'incomplete' };
    return { urn, state: shape.single ? 'saved' : undefined };
  });
  for (const urn of shape.notReached) if (!own.has(urn) && !around.includes(urn)) apps.push({ urn, state: 'ghost' });
  return shape.cutShort ? apps.map((app) => (own.has(app.urn) ? app : { ...app, state: 'ghost' })) : apps;
}

const animatedPart = (animation: Animation) => {
  const effect = animation.effect as KeyframeEffect | null;
  return `${effect?.pseudoElement ?? ''} ${(animation as CSSAnimation).animationName ?? ''}`;
};
/** A copy starts every animation again and loses what was scrolled or drawn. This puts all of it where the page has it. */
function matchPage(live: Element, copy: Element, pairs: Map<Element, Element>) {
  const playing = new Map<Element, Animation[]>();
  for (const animation of live.getAnimations?.({ subtree: true }) ?? []) {
    const target = (animation.effect as KeyframeEffect | null)?.target;
    if (target) playing.set(target, [...(playing.get(target) ?? []), animation]);
  }
  for (const animation of copy.getAnimations?.({ subtree: true }) ?? []) {
    const target = (animation.effect as KeyframeEffect | null)?.target;
    const original = target && pairs.get(target);
    const same = original && playing.get(original)?.find((entry) => animatedPart(entry) === animatedPart(animation));
    if (same) animation.currentTime = same.currentTime;
    else if (Number.isFinite(animation.effect?.getComputedTiming().endTime)) animation.finish();
  }
  const main = live.querySelector('.desktop-main');
  for (const [element, original] of pairs) {
    if (original !== main && original.scrollTop) element.scrollTop = original.scrollTop;
    if (original !== main && original.scrollLeft) element.scrollLeft = original.scrollLeft;
    if (element instanceof HTMLCanvasElement && original instanceof HTMLCanvasElement && original.width && original.height)
      element.getContext('2d')?.drawImage(original, 0, 0);
  }
}

/** The present as it is on screen, so the lane starts exactly where you were. */
function NowShot({ lane, phone }: { lane: MemoryLaneController; phone: boolean }) {
  const host = useRef<HTMLDivElement>(null);
  const [cloned, setCloned] = useState(false);
  useLayoutEffect(() => {
    const live = document.querySelector('#root .desktop');
    const element = host.current;
    if (!live || !element) return;
    const copy = live.cloneNode(true) as HTMLElement;
    const originals = live.querySelectorAll('*');
    const pairs = new Map<Element, Element>([[copy, live]]);
    copy.querySelectorAll('*').forEach((node, at) => {
      const original = originals[at];
      if (original) pairs.set(node, original);
    });
    for (const node of copy.querySelectorAll('script, iframe, video')) node.remove();
    for (const node of copy.querySelectorAll('[id]')) node.removeAttribute('id');
    for (const node of copy.querySelectorAll('[data-ml-enter]')) node.removeAttribute('data-ml-enter');
    copy.removeAttribute('id');
    const main = document.querySelector<HTMLElement>('#root .desktop-main');
    const inner = copy.querySelector<HTMLElement>('.desktop-main');
    if (main && inner) inner.style.transform = `translateY(${-main.scrollTop}px)`;
    // The copy sits inside the lane, so it takes over what the page inherits around it and nothing from the lane.
    const around = getComputedStyle(live.parentElement ?? document.body);
    for (const name of [
      'font-family',
      'font-size',
      'line-height',
      'color',
      'letter-spacing',
      'color-scheme',
      '-webkit-font-smoothing',
      'user-select',
    ])
      element.style.setProperty(name, around.getPropertyValue(name));
    element.dataset.bsTheme = live.closest('[data-bs-theme]')?.getAttribute('data-bs-theme') ?? 'light';
    element.replaceChildren(copy);
    matchPage(live, copy, pairs);
    setCloned(true);
  }, []);
  const { source } = lane;
  return (
    <div className="ml-layer ml-now">
      <div className="ml-now-copy" ref={host} inert />
      {cloned ? null : (
        <LaneShot
          stop={{ kind: 'now' }}
          apps={source.present.map((urn) => ({ urn }))}
          phone={phone}
          line={false}
          scope={null}
          serverName={source.serverName}
          appName={source.appName}
          appIcon={source.appIcon}
        />
      )}
    </div>
  );
}

type CardProps = {
  lane: MemoryLaneController;
  source: MemoryLaneController['source'];
  scope: string | null;
  stop: Stop;
  index: number;
  phone: boolean;
  register: (index: number, element: HTMLDivElement | null) => void;
};
const tickY = (at: number, total: number, height: number) => height - 6 - (at / Math.max(1, total - 1)) * (height - 12);

const frontTransform = (geo: Geometry) => `translate(${geo.left}px, ${geo.top}px) scale(${geo.k.toFixed(5)})`;
/** The corner of the front slot, in the unscaled size of the page that shrinks into it. */
const cornerOf = (element: HTMLElement, geo: Geometry) =>
  (Number.parseFloat(getComputedStyle(element).getPropertyValue('--ml-radius')) || 14) / geo.k;

const Card = memo(
  function Card({ lane, source, scope, stop, index, phone, register }: CardProps) {
    const apps = useMemo(() => shotApps(stop, source.history), [stop, source.history]);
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
          <div className="ml-layer">
            <LaneShot
              stop={stop}
              apps={apps}
              phone={phone}
              line={false}
              scope={scope}
              serverName={source.serverName}
              appName={source.appName}
              appIcon={source.appIcon}
            />
          </div>
        )}
        <span className="ml-dim" />
        <span className="ml-rim" />
      </div>
    );
  },
  (a, b) => a.source === b.source && a.scope === b.scope && a.stop === b.stop && a.index === b.index && a.phone === b.phone,
);

function stopLabel(lane: MemoryLaneController, stop: Stop) {
  const { source } = lane;
  if (stop.kind === 'now') return `Now. ${lane.scope ? source.appName(lane.scope) : source.serverName} as it is`;
  const { moment, shape } = stop;
  const incomplete = shape.incomplete.length ? `, ${list(shape.incomplete.map(source.appName))} incomplete` : '';
  return `${dayLabel(moment.at)} ${time(moment.at)}, ${whyLabel(moment, source.appName)}, ${shapeLabel(shape, source.appName)}${incomplete}`;
}

function railLabel(stop: Stop) {
  if (stop.kind === 'now') return 'Now';
  const at = stop.moment.at;
  return `${daysAgo(at) < 2 ? dayLabel(at) : shortDate(at)} ${time(at)}`;
}

/** Past desktops receding to one vanishing point. A theme gives it colours, wallpaper and parts; without one it lies in the Orbis orbit sky. */
export function LaneScene({ lane }: LaneSceneProps) {
  const theme = useLook()?.theme;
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
  const laneRef = useRef(lane);
  laneRef.current = lane;
  const reducedRef = useRef(reduced);
  reducedRef.current = reduced;
  const [trackHeight, setTrackHeight] = useState(0);
  const [hover, setHover] = useState<number | null>(null);
  const [menuHost, setMenuHost] = useState<HTMLDivElement | null>(null);
  const host = useCallback((element: HTMLDivElement | null) => {
    root.current = element;
    setMenuHost(element);
  }, []);
  const { stops, count, index, current, source } = lane;
  const motion = useRef({
    spread: new Spring(1, 170, 2 * 0.86 * Math.sqrt(170)),
    dive: new Spring(0, 170, 2 * 0.86 * Math.sqrt(170)),
    pointer: { x: 0, y: 0, cx: 0, cy: 0 },
    raf: 0,
    last: 0,
    dragging: false,
    dragAt: 0,
    near: -1,
    snapTimer: 0,
    glidedAt: Number.NEGATIVE_INFINITY,
    steppedAt: Number.NEGATIVE_INFINITY,
    sky: null as LaneSky | null,
    leaving: false,
    entering: true,
    hover: null as number | null,
    held: [] as Animation[],
    swap: null as Animation | null,
    onSettle: null as null | (() => void),
  });

  const register = useCallback((at: number, element: HTMLDivElement | null) => {
    if (element) cards.current.set(at, element);
    else cards.current.delete(at);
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
  const renderRail = useCallback((c: number) => {
    const focus = motion.current.hover ?? c;
    const key = `${focus.toFixed(3)}`;
    if (key === lastRail.current) return;
    lastRail.current = key;
    const max = geometryRef.current.phone ? 1.9 : 2.6;
    const all = track.current?.querySelectorAll<HTMLElement>('.ml-tick');
    if (!all) return;
    ticks.current = [...all];
    const from = Math.max(0, Math.floor(focus) - 7);
    const to = Math.min(ticks.current.length - 1, Math.ceil(focus) + 7);
    ticks.current.forEach((tick, at) => {
      if (at < from - 1 || at > to + 1) {
        if (tick.style.transform) tick.style.transform = '';
        return;
      }
      const distance = at - focus;
      tick.style.transform = `translateY(-50%) scaleX(${(1 + max * Math.exp(-(distance * distance) / 3.2)).toFixed(3)})`;
    });
    const cursor = track.current?.querySelector<HTMLElement>('.ml-cur');
    const height = track.current?.clientHeight ?? 0;
    if (cursor && height)
      cursor.style.transform = `translateY(${tickY(Math.max(0, Math.min(laneRef.current.count - 1, c)), laneRef.current.count, height).toFixed(2)}px)`;
  }, []);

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
      for (const [at, card] of cards.current) {
        const pass = passing(at - c, reducedRef.current ? undefined : past.current.get(card), seconds, travel.velocity);
        past.current.set(card, pass.past);
        if (pass.late) passes = true;
        const { depth } = pass;
        if (pass.past >= 1 || depth > 6.5) {
          if (card.style.visibility !== 'hidden') card.style.visibility = 'hidden';
          continue;
        }
        if (card.style.visibility) card.style.visibility = '';
        let opacity = 1;
        if (pass.past > 0) opacity = (1 - pass.past) ** 2;
        else if (depth > 4.9) opacity = Math.max(0, 1 - (depth - 4.9) / 1.6);
        const z = (pass.late * geo.P * 2.2 - depth * (depth < 0 ? geo.P * 2.2 : geo.G)) * e;
        card.style.transform = Math.abs(z) < 0.01 ? '' : `translate3d(0, 0, ${z.toFixed(2)}px)`;
        card.style.opacity = opacity >= 0.999 ? '' : opacity.toFixed(3);
        const far = Math.max(0, depth) * e;
        const dim = card.children[1] as HTMLElement | undefined;
        const rim = card.children[2] as HTMLElement | undefined;
        if (dim) dim.style.opacity = (far <= 0.001 ? 0 : Math.min(0.66, 0.05 + far * 0.12)).toFixed(3);
        if (rim) rim.style.opacity = Math.max(0, 1 - Math.abs(depth) * 2.2).toFixed(3);
      }
      if (stage.current) stage.current.style.opacity = d > 0 ? (1 - smooth(0.25, 0.6, d)).toFixed(3) : '';
      const chrome = d > 0 ? (1 - smooth(0, 0.35, d)).toFixed(3) : '';
      for (const element of root.current?.querySelectorAll<HTMLElement>('.ml-chrome') ?? []) element.style.opacity = chrome;
      renderDive(d);
      motion.current.sky?.draw(
        c,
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
        if (near !== laneRef.current.index) laneRef.current.setIndex(near);
      }
      renderRail(c);
      return passes;
    },
    [renderDive, renderRail],
  );

  // ---------- the loop: it only runs while something moves ----------
  const tick = useCallback(
    (now: number) => {
      motion.current.raf = 0;
      const dt = frameSeconds(now, motion.current.last);
      motion.current.last = now;
      const still = reducedRef.current;
      const { travel } = laneRef.current;
      let travelling = false;
      if (!motion.current.dragging && travel.step(dt, still)) travelling = true;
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
      if (root.current) root.current.dataset.moving = moving || motion.current.dragging ? '1' : '';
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

  const goTo = useCallback(
    (to: number, stiffness = TRAVEL) => {
      const { goTo: move, travel, view, back } = laneRef.current;
      if (view !== 'lane') back();
      const was = Math.round(travel.value);
      move(to, stiffness);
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
    [kick, render],
  );

  // ---------- open and leave ----------
  useLayoutEffect(() => {
    const element = root.current;
    const canvas = sky.current;
    if (!element) return;
    if (canvas) {
      const tint = getComputedStyle(element).getPropertyValue('--ml-rim-rgb').trim() || '196 220 211';
      motion.current.sky = new LaneSky(canvas, geometryRef.current, tint);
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
    app.classList.add('ml-lift');
    element.dataset.entering = '';
    motion.current.held = [
      app.animate(
        [
          { transformOrigin: '0 0', transform: 'none', clipPath: 'inset(0 round 0px)' },
          { transformOrigin: '0 0', transform: frontTransform(geo), clipPath: `inset(0 round ${cornerOf(element, geo)}px)` },
        ],
        { duration, easing, fill: 'forwards' },
      ),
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
        app.classList.remove('ml-lift');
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
      app?.classList.remove('ml-lift');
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
    closeSheet();
    if (view !== 'lane') back();
    const finish = () => {
      if (element.isConnected) laneRef.current.leave();
    };
    if (reducedRef.current || !app) {
      for (const animation of motion.current.held) animation.cancel();
      element.animate([{ opacity: getComputedStyle(element).opacity }, { opacity: 0 }], { duration: 200, fill: 'forwards' }).onfinish = finish;
      return;
    }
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
        wait = SWAP_MS;
        app.classList.add('ml-lift');
        grow = app.animate(
          [
            { transformOrigin: '0 0', transform: frontTransform(geo), clipPath: `inset(0 round ${cornerOf(element, geo)}px)` },
            { transformOrigin: '0 0', transform: 'none', clipPath: 'inset(0 round 0px)' },
          ],
          { duration, delay: wait, easing, fill: 'both' },
        );
        const swap = app.animate([{ opacity: motion.current.swap ? getComputedStyle(app).opacity : 0 }, { opacity: 1 }], {
          duration: SWAP_MS,
          fill: 'both',
        });
        for (const animation of motion.current.held) animation.cancel();
        motion.current.held = [grow, swap];
      }
      motion.current.swap = null;
      app.removeAttribute('inert');
      const fade = (part: Element | null, timing: KeyframeAnimationOptions) =>
        part?.animate([{ opacity: getComputedStyle(part).opacity }, { opacity: 0 }], { fill: 'both', ...timing });
      for (const part of element.querySelectorAll('.ml-head, .ml-rail, .ml-strip')) fade(part, { duration: 160, delay: wait });
      fade(stage.current, { duration: 120, delay: wait + 60 });
      grow.finished.then(finish, finish);
    };
    travel.target = 0;
    travel.stiffness = TRAVEL;
    travel.damping = 2 * 0.8 * Math.sqrt(TRAVEL);
    if (travel.value < 0.02 && motion.current.dive.value < 0.01) collapse();
    else {
      motion.current.onSettle = collapse;
      kick();
    }
  }, [kick]);

  // ---------- the view decides how deep we are ----------
  useEffect(() => {
    motion.current.dive.target = lane.view === 'lane' ? 0 : 1;
    if (reducedRef.current) {
      motion.current.dive.snap();
      render();
      inside.current?.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 200 });
    } else kick();
  }, [lane.view, kick, render]);

  // Cards that were just added lie in front of everything until they are drawn, so this cannot wait for the next frame.
  // biome-ignore lint/correctness/useExhaustiveDependencies: New stops, a new front or a new rail height draw at once.
  useLayoutEffect(() => {
    lastRail.current = '';
    render();
    kick();
  }, [stops, index, trackHeight, render, kick]);

  // ---------- input ----------
  useEffect(() => {
    const onResize = () => {
      const next = measure(window.innerWidth, window.innerHeight);
      setGeometry(next);
      motion.current.sky?.resize(next);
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
        if (sheet) closeSheet();
        else if (view !== 'lane') back();
        else leave();
        return;
      }
      if (event.key === 'Tab') {
        const scope = element.querySelector<HTMLElement>(sheet ? '.ml-sheet' : view === 'files' ? '.ml-files' : '.ml') ?? element;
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
  }, [goTo, leave]);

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
      if (root.current) root.current.dataset.dragging = '1';
      stage.current?.setPointerCapture(down.id);
    }
    if (!motion.current.dragging) return;
    const max = count - 1;
    let c = down.c + dy / pxPer;
    if (c < 0) c *= 0.3;
    if (c > max) c = max + (c - max) * 0.3;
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
    if (root.current) root.current.dataset.dragging = '';
    drag.current = null;
    if (was) {
      motion.current.dragAt = performance.now();
      goTo(flickTarget(lane.travel.value, lane.travel.velocity, count));
      return;
    }
    if (event?.type === 'pointerup') {
      const hit = (event.target as HTMLElement).closest?.('.ml-card');
      if (hit && !hit.hasAttribute('data-front')) goTo(Number((hit as HTMLElement).dataset.i));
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
  const from = Math.max(0, index - BEHIND);
  const to = Math.min(count - 1, index + AHEAD);
  const shown: number[] = [];
  for (let at = from; at <= to; at++) shown.push(at);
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
    '--ml-p': `${g.P}px`,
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
      style={style}
    >
      <DropdownMenuBoundary container={menuHost}>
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
          {shown.map((at) => {
            const stop = stops[at] as Stop;
            return (
              <Card key={stopKey(stop)} lane={lane} source={source} scope={lane.scope} stop={stop} index={at} phone={g.phone} register={register} />
            );
          })}
        </div>
        <button
          type="button"
          className="ml-hit"
          aria-label="Open this moment"
          onClick={() => {
            if (performance.now() - motion.current.dragAt > 250 && current.kind === 'moment') lane.openInside();
          }}
        />
        <div className="ml-inside" ref={inside} aria-hidden="true">
          <div className="ml-inside-cam" ref={insideCam}>
            {insideStop ? (
              <LaneShot
                stop={insideStop}
                apps={insideApps}
                phone={g.phone}
                line={false}
                scope={lane.scope}
                serverName={source.serverName}
                appName={source.appName}
                appIcon={source.appIcon}
              />
            ) : null}
          </div>
        </div>
        <header className="ml-head ml-chrome">
          <div className="ml-title">
            <MemoryLaneTile size={g.phone ? 26 : 28} />
            <h1 part="lane.title">{MEMORY_LANE}</h1>
            {scopeName && lane.scope ? (
              <span className="ml-scope">
                <img src={source.appIcon(lane.scope)} alt="" width={18} height={18} />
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
        <nav part="lane.timeline" className="ml-rail ml-chrome" aria-label="Timeline">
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
                renderRail(lane.travel.value);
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
              renderRail(lane.travel.value);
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
              <span className="ml-cur-text">{currentStop ? railLabel(currentStop) : ''}</span>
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
        <div className="ml-strip ml-chrome">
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
                  {restore?.status === 'running' ? <span className="ml-amber">Putting back · {restore.message}</span> : null}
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
        {lane.view === 'inside' ? <MomentContents lane={lane} phone={g.phone} /> : null}
        {lane.view === 'files' ? <MomentFiles lane={lane} phone={g.phone} /> : null}
        {lane.sheet ? (
          <>
            {/* biome-ignore lint/a11y/useKeyWithClickEvents: Escape closes the sheet as well. */}
            {/* biome-ignore lint/a11y/noStaticElementInteractions: The scrim is only a pointer shortcut for Escape. */}
            <div className="ml-scrim" onClick={() => lane.closeSheet()} />
            <PutBackSheet lane={lane} phone={g.phone} />
          </>
        ) : null}
        <p className="ml-sr" aria-live="polite">
          {currentStop ? stopLabel(lane, currentStop) : ''}
        </p>
      </DropdownMenuBoundary>
    </div>
  );
}
