import { IconAlertTriangle, IconArrowBackUp, IconChevronDown, IconChevronUp, IconX } from '@tabler/icons-react';
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { DropdownMenuBoundary } from '@/components/ui/DropdownMenu/DropdownMenu';
import { useReducedMotion } from '@/desktop/motion-preferences';
import { Spring, frameSeconds, smooth } from '@/desktop/spring';
import { appsAround, flickTarget, keyTarget, wheelTravel, type Stop } from './lane-model';
import { MEMORY_LANE } from './memory-lane-name';
import { MemoryLaneTile } from './memory-lane-icon';
import { MomentActions, MomentContents, MomentFiles } from './lane-panels';
import { PutBackSheet } from './lane-sheet';
import { Galaxy, LaneShot, type ShotApp } from './lane-shot';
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

const BEHIND = 1;
const AHEAD = 5;
const BLOOM_MS = 360;

function blob(cx: number, cy: number, r: number, phase: number, n = 48) {
  const points: string[] = [];
  for (let k = 0; k < n; k++) {
    const a = (k / n) * Math.PI * 2;
    const f = 1 + 0.13 * Math.sin(3 * a + phase) + 0.08 * Math.sin(5 * a + phase * 1.7) + 0.045 * Math.sin(9 * a + phase * 2.3);
    points.push(`${(cx + Math.cos(a) * r * f).toFixed(1)}px ${(cy + Math.sin(a) * r * f).toFixed(1)}px`);
  }
  return `polygon(${points.join(',')})`;
}

/** A spring drawn as a CSS easing, for the one movement the browser plays by itself: the desktop shrinking into the lane. */
function springEasing(stiffness: number, damping: number): [string, number] {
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
    if (t > 0.2 && Math.abs(1 - x) < 0.0015 && Math.abs(v) < 0.02) break;
  }
  const steps: string[] = [];
  for (let i = 1; i < 40; i++) steps.push((points[Math.floor((i / 40) * points.length)] ?? 1).toFixed(4));
  return [`linear(0, ${steps.join(', ')}, 1)`, Math.round(t * 1000)];
}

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

/** The present as it is on screen, so the lane starts exactly where you were. */
function NowShot({ lane, phone }: { lane: MemoryLaneController; phone: boolean }) {
  const host = useRef<HTMLDivElement>(null);
  const [cloned, setCloned] = useState(false);
  useLayoutEffect(() => {
    const live = document.querySelector('#root .desktop');
    const element = host.current;
    if (!live || !element) return;
    const copy = live.cloneNode(true) as HTMLElement;
    for (const node of copy.querySelectorAll('script, iframe, video, canvas')) node.remove();
    for (const node of copy.querySelectorAll('[id]')) node.removeAttribute('id');
    for (const node of copy.querySelectorAll('[data-ml-enter]')) node.removeAttribute('data-ml-enter');
    copy.removeAttribute('id');
    const main = document.querySelector<HTMLElement>('#root .desktop-main');
    const inner = copy.querySelector<HTMLElement>('.desktop-main');
    if (main && inner) inner.style.transform = `translateY(${-main.scrollTop}px)`;
    element.replaceChildren(copy);
    setCloned(true);
  }, []);
  const { source } = lane;
  return (
    <div className="ml-layer ml-now">
      <div className="ml-now-copy" ref={host} />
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
  stop: Stop;
  index: number;
  phone: boolean;
  colour: boolean;
  register: (index: number, element: HTMLDivElement | null) => void;
};
const tickY = (at: number, total: number, height: number) => height - 6 - (at / Math.max(1, total - 1)) * (height - 12);

const frontTransform = (geo: Geometry) => `translate(${geo.left}px, ${geo.top}px) scale(${geo.k.toFixed(4)})`;

const Card = memo(function Card({ lane, stop, index, phone, colour, register }: CardProps) {
  const { source } = lane;
  const apps = useMemo(() => shotApps(stop, source.history), [stop, source.history]);
  const shot = (line: boolean) => (
    <LaneShot
      stop={stop}
      apps={apps}
      phone={phone}
      line={line}
      scope={lane.scope}
      serverName={source.serverName}
      appName={source.appName}
      appIcon={source.appIcon}
    />
  );
  return (
    <div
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
        <>
          <div className="ml-layer ml-line">{shot(true)}</div>
          {colour ? <div className="ml-layer ml-colour">{shot(false)}</div> : null}
        </>
      )}
      <span className="ml-dim" />
      <span className="ml-rim" />
    </div>
  );
});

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

/** The default look of Memory Lane: past desktops receding to one vanishing point in the Orbis orbit sky. */
export function LaneScene({ lane }: LaneSceneProps) {
  const reduced = useReducedMotion();
  const [geometry, setGeometry] = useState<Geometry>(() => measure(window.innerWidth, window.innerHeight));
  const g = geometry;
  const root = useRef<HTMLDivElement>(null);
  const stage = useRef<HTMLDivElement>(null);
  const sky = useRef<HTMLCanvasElement>(null);
  const track = useRef<HTMLDivElement>(null);
  const inside = useRef<HTMLDivElement>(null);
  const insideCam = useRef<HTMLDivElement>(null);
  const insideTilt = useRef<HTMLDivElement>(null);
  const cards = useRef(new Map<number, HTMLDivElement>());
  const laneRef = useRef(lane);
  laneRef.current = lane;
  const reducedRef = useRef(reduced);
  reducedRef.current = reduced;
  const [trackHeight, setTrackHeight] = useState(0);
  const [hover, setHover] = useState<number | null>(null);
  const [menuHost, setMenuHost] = useState<HTMLDivElement | null>(null);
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
    bloomed: -1,
    blooms: [] as Animation[],
    snapTimer: 0,
    sky: null as LaneSky | null,
    leaving: false,
    entering: true,
    hover: null as number | null,
    held: [] as Animation[],
    onSettle: null as null | (() => void),
  });

  const register = useCallback((at: number, element: HTMLDivElement | null) => {
    if (element) cards.current.set(at, element);
    else cards.current.delete(at);
  }, []);

  const geometryRef = useRef(g);
  geometryRef.current = g;

  const renderDive = useCallback((d: number) => {
    const element = inside.current;
    const cam = insideCam.current;
    const tilt = insideTilt.current;
    if (!element || !cam || !tilt) return;
    if (d <= 0.001) {
      if (element.style.visibility !== 'hidden') element.style.visibility = 'hidden';
      return;
    }
    if (element.style.visibility !== 'visible') element.style.visibility = 'visible';
    const geo = geometryRef.current;
    const ease = smooth(0, 1, Math.min(1, d));
    const end = 1.04;
    const scale = geo.k + (end - geo.k) * d;
    const tx = geo.left + ((geo.vw - geo.vw * end) / 2 - geo.left) * d;
    const ty = geo.top + ((geo.vh - geo.vh * end) / 2 - geo.top) * d;
    cam.style.transform = `translate(${tx.toFixed(1)}px, ${ty.toFixed(1)}px) scale(${scale.toFixed(4)})`;
    const lift = smooth(0.55, 1, d);
    const gap = geo.phone ? 14 : 30;
    tilt.style.transform = `rotateX(${(-motion.current.pointer.cy * 3 * lift).toFixed(2)}deg) rotateY(${(motion.current.pointer.cx * 4 * lift).toFixed(2)}deg)`;
    tilt.querySelectorAll<HTMLElement>('.ml-ly').forEach((layer, at) => {
      layer.style.transform = `translateZ(${(at * gap * lift).toFixed(1)}px)`;
    });
    element.style.setProperty('--ml-dive', ease.toFixed(3));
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
      cursor.style.transform = `translateY(${tickY(Math.max(0, Math.min(laneRef.current.count - 1, c)), laneRef.current.count, height).toFixed(1)}px)`;
  }, []);

  const stopBlooms = useCallback(() => {
    for (const animation of motion.current.blooms) animation.cancel();
    motion.current.blooms = [];
  }, []);
  const bloom = useCallback(
    (at: number) => {
      const card = cards.current.get(at);
      motion.current.bloomed = at;
      if (!card) return;
      const colourLayer = card.querySelector<HTMLElement>('.ml-colour');
      const lineLayer = card.querySelector<HTMLElement>('.ml-line');
      stopBlooms();
      card.setAttribute('data-alive', '');
      if (!colourLayer || !lineLayer || reducedRef.current) return;
      const geo = geometryRef.current;
      const rect = card.getBoundingClientRect();
      const inside = motion.current.pointer.x !== 0 || motion.current.pointer.y !== 0;
      const px = inside ? Math.min(1, Math.max(0, ((motion.current.pointer.x + 1) / 2) * geo.vw - rect.left) / rect.width) : 0.28;
      const py = inside ? Math.min(1, Math.max(0, ((motion.current.pointer.y + 1) / 2) * geo.vh - rect.top) / rect.height) : 0.3;
      const ox = px * geo.vw;
      const oy = py * geo.vh;
      const far = Math.max(
        ...[
          [0, 0],
          [geo.vw, 0],
          [0, geo.vh],
          [geo.vw, geo.vh],
        ].map(([x, y]) => Math.hypot((x as number) - ox, (y as number) - oy)),
      );
      const radius = far / 0.72;
      const phase = (at * 1.37) % 6.28;
      motion.current.blooms = [
        colourLayer.animate(
          [
            { clipPath: blob(ox, oy, 3, phase) },
            { clipPath: blob(ox, oy, radius * 0.42, phase + 0.9), offset: 0.5 },
            { clipPath: blob(ox, oy, radius, phase + 1.8) },
          ],
          { duration: BLOOM_MS, easing: 'cubic-bezier(.33,.3,.3,1)' },
        ),
        lineLayer.animate([{ opacity: 1 }, { opacity: 0.55, offset: 0.4 }, { opacity: 0.55, offset: 0.62 }, { opacity: 0 }], {
          duration: BLOOM_MS * 2.3,
          easing: 'linear',
        }),
      ];
    },
    [stopBlooms],
  );
  const drain = useCallback(
    (at: number) => {
      const card = cards.current.get(at);
      motion.current.bloomed = -1;
      stopBlooms();
      if (!card) return;
      card.removeAttribute('data-alive');
      if (reducedRef.current) return;
      const colourLayer = card.querySelector<HTMLElement>('.ml-colour');
      const lineLayer = card.querySelector<HTMLElement>('.ml-line');
      if (colourLayer && lineLayer)
        motion.current.blooms = [
          colourLayer.animate(
            [
              { opacity: 1, visibility: 'visible' },
              { opacity: 0, visibility: 'visible' },
            ],
            { duration: 150, easing: 'ease-out' },
          ),
          lineLayer.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 150, easing: 'ease-out' }),
        ];
    },
    [stopBlooms],
  );

  // ---------- the colour of a moment arrives once it is in front ----------
  const alive = useCallback(() => {
    const { travel, view } = laneRef.current;
    const near = Math.round(travel.target);
    const settled =
      !motion.current.dragging &&
      !motion.current.entering &&
      !motion.current.leaving &&
      view === 'lane' &&
      Math.abs(travel.target - travel.value) < 0.06 &&
      near === motion.current.near;
    if (motion.current.bloomed !== -1 && (motion.current.bloomed !== motion.current.near || Math.abs(travel.value - motion.current.bloomed) > 0.12))
      drain(motion.current.bloomed);
    if (settled && motion.current.bloomed !== motion.current.near) bloom(motion.current.near);
  }, [bloom, drain]);
  // ---------- one frame ----------
  const render = useCallback(() => {
    const geo = geometryRef.current;
    const { travel } = laneRef.current;
    const c = travel.value;
    const e = motion.current.spread.value;
    const d = motion.current.dive.value;
    for (const [at, card] of cards.current) {
      const depth = at - c;
      if (depth < -0.4 || depth > 6.5) {
        if (card.style.visibility !== 'hidden') card.style.visibility = 'hidden';
        continue;
      }
      if (card.style.visibility) card.style.visibility = '';
      let opacity = 1;
      if (depth < 0) opacity = Math.max(0, 1 + depth / 0.34);
      else if (depth > 4.9) opacity = Math.max(0, 1 - (depth - 4.9) / 1.6);
      card.style.transform = `translate3d(0, 0, ${(-depth * geo.G * e).toFixed(2)}px)`;
      card.style.opacity = opacity.toFixed(3);
      const dim = card.lastElementChild?.previousElementSibling as HTMLElement | null;
      if (dim) dim.style.opacity = (depth <= 0 ? 0 : Math.min(0.72, depth * 0.13 + (depth > 0.05 ? 0.06 : 0)) * e).toFixed(3);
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
    alive();
  }, [renderDive, renderRail, alive]);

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
      render();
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
    (to: number, stiffness = 300) => {
      const { goTo: move, travel, view, back } = laneRef.current;
      if (view !== 'lane') back();
      const was = Math.round(travel.value);
      move(to, stiffness);
      if (reducedRef.current) {
        travel.snap();
        render();
        if (was !== Math.round(travel.target)) stage.current?.animate([{ opacity: 0.35 }, { opacity: 1 }], { duration: 180, easing: 'ease-out' });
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
    if (!element || !canvas) return;
    const tint = getComputedStyle(element).getPropertyValue('--ml-rim-rgb').trim() || '196 220 211';
    motion.current.sky = new LaneSky(canvas, geometryRef.current, tint);
    const app = document.getElementById('root');
    document.documentElement.dataset.mlOpen = '';
    const geo = geometryRef.current;
    motion.current.near = -1;
    if (reducedRef.current || !app) {
      motion.current.entering = false;
      render();
      element.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 220, easing: 'ease-out' });
      if (app) motion.current.held = [app.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 220, fill: 'forwards' })];
      app?.setAttribute('inert', '');
      element.focus({ preventScroll: true });
      if (laneRef.current.start) goTo(laneRef.current.start);
      return;
    }
    motion.current.spread.snap(0);
    render();
    const [easing, duration] = springEasing(240, 29);
    app.classList.add('ml-lift');
    element.dataset.entering = '';
    motion.current.held = [
      app.animate(
        [
          { transformOrigin: '0 0', transform: 'none' },
          { transformOrigin: '0 0', transform: frontTransform(geo) },
        ],
        { duration, easing, fill: 'forwards' },
      ),
    ];
    element.querySelector('.ml-space')?.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 420, easing: 'ease-out' });
    for (const part of element.querySelectorAll('.ml-head, .ml-rail, .ml-strip'))
      part.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 280, delay: duration * 0.55, easing: 'ease-out', fill: 'backwards' });
    const spreadTimer = window.setTimeout(() => {
      motion.current.spread.target = 1;
      kick();
    }, duration * 0.42);
    let open = true;
    const done = () => {
      if (!open) return;
      app.classList.remove('ml-lift');
      delete element.dataset.entering;
      for (const animation of motion.current.held) animation.cancel();
      motion.current.held = [app.animate([{ opacity: 0 }, { opacity: 0 }], { duration: 1, fill: 'forwards' })];
      app.setAttribute('inert', '');
      motion.current.entering = false;
      if (laneRef.current.start) goTo(laneRef.current.start, 220);
      else kick();
    };
    motion.current.held[0]?.finished.then(done, () => undefined);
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
    const finish = () => laneRef.current.leave();
    if (reducedRef.current || !app) {
      for (const animation of motion.current.held) animation.cancel();
      app?.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 200 });
      element.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 200, fill: 'forwards' }).onfinish = finish;
      return;
    }
    const collapse = () => {
      motion.current.spread.target = 0;
      kick();
      window.setTimeout(() => {
        const geo = geometryRef.current;
        const [easing, duration] = springEasing(240, 29);
        for (const animation of motion.current.held) animation.cancel();
        app.removeAttribute('inert');
        app.classList.add('ml-lift');
        motion.current.held = [
          app.animate(
            [
              { transformOrigin: '0 0', transform: frontTransform(geo) },
              { transformOrigin: '0 0', transform: 'none' },
            ],
            { duration, easing, fill: 'forwards' },
          ),
        ];
        for (const part of element.querySelectorAll('.ml-head, .ml-rail, .ml-strip'))
          part.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 160, fill: 'forwards' });
        element
          .querySelector('.ml-space')
          ?.animate([{ opacity: 1 }, { opacity: 0 }], { duration: duration * 0.8, easing: 'ease-in', fill: 'forwards' });
        stage.current?.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 120, delay: 60, fill: 'forwards' });
        motion.current.held[0]?.finished.then(finish, finish);
      }, 140);
    };
    if (travel.value > 4) travel.snap(3);
    travel.target = 0;
    travel.stiffness = 420;
    travel.damping = 2 * 0.8 * Math.sqrt(420);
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

  // biome-ignore lint/correctness/useExhaustiveDependencies: New stops, a new front or a new rail height draw at once.
  useEffect(() => {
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
      const { target, notch } = wheelTravel({ y: event.deltaY, x: event.deltaX, mode: event.deltaMode }, travel.target, total);
      window.clearTimeout(motion.current.snapTimer);
      if (notch || reducedRef.current) {
        goTo(Math.round(target), 300);
        return;
      }
      laneRef.current.goTo(Math.round(target), 520);
      travel.target = target;
      motion.current.snapTimer = window.setTimeout(() => goTo(Math.round(travel.target), 300), 130);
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
          (node) => node.offsetParent !== null || node === document.activeElement,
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
        goTo(to, event.repeat ? 420 : 300);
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
      goTo(flickTarget(lane.travel.value, lane.travel.velocity, count), 280);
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
  } as CSSProperties;
  const scopeName = lane.scope ? source.appName(lane.scope) : null;
  const restore = source.history?.restore;
  const currentStop = stops[index];
  return (
    <div
      className="ml"
      ref={(element) => {
        root.current = element;
        setMenuHost(element);
      }}
      role="dialog"
      aria-modal="true"
      aria-label={scopeName ? `${MEMORY_LANE}, ${scopeName}` : MEMORY_LANE}
      tabIndex={-1}
      data-phone={g.phone ? '1' : undefined}
      data-reduced={reduced ? '' : undefined}
      data-bs-theme="dark"
      data-now={index === 0 ? '1' : undefined}
      data-view={lane.view}
      style={style}
    >
      <DropdownMenuBoundary container={menuHost}>
        <div className="ml-space" aria-hidden="true">
          <canvas className="ml-sky" ref={sky} />
          <span className="ml-haze" />
          <span className="ml-vp">
            <span className="ml-vp-in">
              <Galaxy size={g.phone ? 44 : 60} />
            </span>
          </span>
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
              <Card key={stopKey(stop)} lane={lane} stop={stop} index={at} phone={g.phone} colour={Math.abs(at - index) <= 1} register={register} />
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
            <div className="ml-inside-tilt" ref={insideTilt}>
              {insideStop
                ? (['wall', 'panels', 'icons', 'bars'] as const).map((name) => (
                    <div className="ml-ly" data-l={name} key={name}>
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
                    </div>
                  ))
                : null}
            </div>
          </div>
        </div>
        <header className="ml-head ml-chrome">
          <div className="ml-title">
            <MemoryLaneTile size={g.phone ? 26 : 28} />
            <h1>{MEMORY_LANE}</h1>
            {scopeName && lane.scope ? (
              <span className="ml-scope">
                <img src={source.appIcon(lane.scope)} alt="" width={18} height={18} />
                <span>{scopeName}</span>
                <button type="button" className="ml-scope-x" aria-label="Show the whole server" onClick={() => lane.rescope(null)}>
                  <IconX size={14} aria-hidden="true" />
                </button>
              </span>
            ) : g.phone ? null : (
              <span className="ml-sub">
                {source.serverName} · <span className="ml-num">{count - 1}</span> {count === 2 ? 'moment' : 'moments'}
              </span>
            )}
          </div>
          {g.phone ? (
            <button type="button" className="ml-ibtn ml-glass" aria-label="Back to now" onClick={leave}>
              <IconArrowBackUp size={18} aria-hidden="true" />
            </button>
          ) : (
            <button type="button" className="ml-btn ml-glass" onClick={leave}>
              <IconArrowBackUp size={16} aria-hidden="true" />
              <span>Back to now</span>
            </button>
          )}
        </header>
        <nav className="ml-rail ml-chrome" aria-label="Timeline">
          <button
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
              goTo(Math.round(lane.travel.target), 320);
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
                    style={{ top: `${tickY(at, count, trackHeight).toFixed(1)}px` }}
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
                      style={{ top: `${tickY(at, count, trackHeight).toFixed(1)}px`, opacity: away < 1.6 ? 0 : away < 2.6 ? away - 1.6 : 1 }}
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
              <span className="ml-hov" style={{ transform: `translateY(${tickY(hover, count, trackHeight).toFixed(1)}px)` }}>
                {railLabel(stops[hover] as Stop)}
              </span>
            ) : null}
          </div>
          <button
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
                <p className="ml-when">
                  <b>Now</b>
                  <span>{scopeName ? `${scopeName} as it is` : `${source.serverName} as it is`}</span>
                </p>
                <p className="ml-facts">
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
                <p className="ml-when">
                  <b>
                    {dayLabel(current.moment.at)} at <span className="ml-num">{time(current.moment.at)}</span>
                  </b>
                  <span>{whyLabel(current.moment, source.appName)}</span>
                </p>
                <p className="ml-facts">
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
