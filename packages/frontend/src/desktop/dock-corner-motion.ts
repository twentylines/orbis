import { dockCorner, dockCornerTray, dockFanLag, dockFanRadius, dockFanSpot, dockGap, dockTrack } from './dock-geometry';
import { createDockStage, dockAtRest, dockPhone, paintDock, type DockMotionOptions, type DockMotionState } from './dock-stage';
import { createDockTray } from './dock-tray';
import { prefersReducedMotion } from './motion-setting';
import { clamp, mix, smooth, Spring } from './spring';

type Item = { node: HTMLElement; label: HTMLElement; pop: Spring };

const slop = 10;

// One button in the right corner that fans every page out around the thumb.
export function createDockCorner(dock: HTMLElement, options: DockMotionOptions) {
  const stage = createDockStage(dock);
  const { find, main, glass, topOut, backOut, signal } = stage;
  const tile = find<HTMLElement>('.desktop-dock-tile');
  const progress = find<SVGElement>('.desktop-dock-scroll-ring');
  const track = find<SVGPathElement>('.desktop-dock-track');
  const ring = find<SVGPathElement>('.desktop-dock-progress');
  const moon = find<SVGCircleElement>('.desktop-dock-moon');
  const orbit = find<SVGCircleElement>('.desktop-dock-orbit');
  const reveal = find<HTMLElement>('.desktop-dock-reveal');
  const face = find<HTMLElement>('.desktop-dock-corner-icon');
  const items = [...main.querySelectorAll<HTMLElement>('.desktop-dock-item')].flatMap((node): Item[] => {
    const label = node.querySelector<HTMLElement>('.desktop-dock-label');
    return label ? [{ node, label, pop: new Spring(1, 420, 30) }] : [];
  });
  const { button: rest, rim, small } = dockCorner;

  let state: DockMotionState = { ...dockAtRest, collapsed: true };
  let radius = 192;
  let cell: number = dockCorner.item;
  let edge: number = dockCorner.edge.wide;
  let traySize = dockCornerTray(0, 0);
  let hot = -1;

  const open = new Spring(0, 170, 19);
  const tuck = new Spring(0, 240, 23);
  const travel = new Spring(0, 170, 26);
  const press = new Spring(1, 460, 26);
  const swap = new Spring(1, 260, 20);
  const spot = new Spring(0, 260, 27);
  const lit = new Spring(0, 260, 32);
  const trayOut = new Spring(0, 260, 27);
  const trayWidth = new Spring(small as number, 260, 27);
  const trayPitch = new Spring(0, 260, 26);
  const springs = [open, tuck, travel, press, swap, spot, lit, topOut, backOut, trayOut, trayWidth, trayPitch, ...items.map(({ pop }) => pop)];

  const centre = () => ({ x: dock.clientWidth - edge - rest / 2, y: dock.clientHeight - rest / 2 });
  // Back sits next to the button, then Scroll to top, then open apps.
  const place = (key: 'value' | 'target') => {
    const start = centre().x - mix(rest, small, tuck[key]) / 2;
    const backLeft = start - (dockGap + small) * backOut[key];
    const topLeft = backLeft - (dockGap + small) * topOut[key];
    return { backLeft, topLeft, trayLeft: topLeft - (dockGap + trayWidth[key]) * trayOut[key] };
  };
  const slot = (index: number) => {
    const bounds = dock.getBoundingClientRect();
    const { tile: size, inset, step } = traySize;
    return new DOMRect(bounds.left + place('target').trayLeft + inset + index * (size + step), bounds.top + centre().y - size / 2, size, size);
  };
  const apps = createDockTray(dock, slot, () => syncTray());

  const draw = () => {
    const out = open.value;
    const shut = clamp(1 - out);
    const { x, y } = centre();
    const { backLeft, topLeft, trayLeft } = place('value');
    const core = mix(rest, small, tuck.value * shut) * press.value;
    const size = Math.max(core, mix(core, (radius + rim) * 2, out));
    const box = { left: x - size / 2, top: y - size / 2, width: size, height: size, radius: size / 2, opacity: 1 };
    for (const node of [main, reveal]) node.style.setProperty('--orbis-dock-fold', shut.toFixed(4));
    paintDock(glass[0], box);
    paintDock(main, box);

    // Opening lets the progress ring go: it widens into the orbit and fades.
    const around = Math.max(core, mix(core, (radius - 44) * 2, out));
    const path = dockTrack(around, around, around / 2);
    const visible = clamp(tuck.value) * (1 - smooth(0, 0.55, out));
    const offset = `translate(${(size - around) / 2}px, ${(size - around) / 2}px)`;
    for (const node of [track, ring]) {
      node.setAttribute('d', path);
      node.style.transform = offset;
    }
    const read = clamp(travel.value);
    track.style.opacity = String(visible * 0.16);
    ring.style.opacity = String(visible * smooth(0, 0.02, read));
    ring.style.strokeDashoffset = String((1 - read) * 1.01);
    const turn = (read * 360 - 90) * (Math.PI / 180);
    moon.setAttribute('cx', String(size / 2 + Math.cos(turn) * (around / 2 - 1.5)));
    moon.setAttribute('cy', String(size / 2 + Math.sin(turn) * (around / 2 - 1.5)));
    moon.setAttribute('r', String(3.5 + Math.min(1.5, Math.abs(travel.velocity) * 1.5)));
    moon.style.opacity = String(visible);

    orbit.setAttribute('cx', String(size / 2));
    orbit.setAttribute('cy', String(size / 2));
    orbit.setAttribute('r', String(Math.max(1, (radius - 44) * clamp(out, 0.3, 1.1))));
    orbit.style.opacity = String(smooth(0.5, 1, out) * 0.34);

    orbit.style.transform = `rotate(${(out - 1) * 60}deg)`;
    orbit.style.transformOrigin = `${size / 2}px ${size / 2}px`;

    const lag = (index: number) => dockFanLag(index, items.length, out);
    const position = (index: number) => dockFanSpot(index, items.length, radius, lag(index));
    const shown = (index: number) => smooth(0.3, 0.8, lag(index));
    const mark = position(spot.value);
    tile.style.width = `${cell}px`;
    tile.style.height = `${cell}px`;
    tile.style.opacity = String(clamp(lit.value) * shown(spot.value));
    tile.style.transform = `translate3d(${size / 2 + mark.x - cell / 2}px, ${size / 2 + mark.y - cell / 2}px, 0)`;
    const nearest = lit.value > 0.5 ? Math.round(spot.value) : -1;
    for (const [index, { node, pop }] of items.entries()) {
      const at = position(index);
      node.toggleAttribute('data-lit', index === nearest);
      node.style.width = `${cell}px`;
      node.style.height = `${cell}px`;
      node.style.opacity = String(shown(index));
      node.style.transform = `translate3d(${size / 2 + at.x - cell / 2}px, ${size / 2 + at.y - cell / 2}px, 0) scale(${pop.value * mix(0.4, 1, clamp(lag(index), 0, 1.1))})`;
    }
    reveal.style.width = `${core}px`;
    reveal.style.height = `${core}px`;
    reveal.style.borderRadius = `${core / 2}px`;
    reveal.style.transform = `translate3d(${x - core / 2}px, ${y - core / 2}px, 0)`;
    face.style.transform = `rotate(${(swap.value - 1) * 70}deg) scale(${mix(0.4, 1, swap.value)})`;

    stage.drawButtons({ top: y - small / 2, topLeft, backLeft, size: small, radius: small / 2 });

    const trayShown = apps.size ? smooth(0.35, 1, trayOut.value) * clamp(1 - out * 2) : 0;
    const tray = { left: trayLeft, top: y - small / 2, width: trayWidth.value, height: small, radius: small / 2, opacity: trayShown };
    stage.drawTray(apps, tray, traySize.inset, traySize.tile, trayPitch.value);
  };

  const wake = stage.animate(springs, apps, draw);
  const layout = (instant = false) => {
    const index = hot >= 0 ? hot : state.selected;
    open.target = state.collapsed ? 0 : 1;
    lit.target = index < 0 ? 0 : 1;
    if (index >= 0) {
      if (lit.value < 0.05 || open.value < 0.05) spot.snap(index);
      spot.target = index;
    }
    topOut.target = state.scrollTop ? 1 : 0;
    backOut.target = state.back ? 1 : 0;
    traySize = dockCornerTray(apps.size, centre().x - rest / 2 - edge - dockGap - (dockGap + small) * 2);
    trayOut.target = traySize.width ? 1 : 0;
    if (traySize.width) {
      trayWidth.target = traySize.width;
      trayPitch.target = traySize.step;
    }
    if (instant) {
      for (const spring of springs) spring.snap();
      draw();
    } else wake();
  };
  const measure = () => {
    const scale = stage.scale();
    edge = dock.clientWidth <= dockPhone ? dockCorner.edge.phone : dockCorner.edge.wide;
    const longest = Math.max(0, ...items.map(({ label }) => label.offsetWidth || label.getBoundingClientRect().width / scale));
    cell = clamp(longest + 10, dockCorner.item, 74);
    radius = dockFanRadius(items.length, longest, dock.clientWidth - edge - rest / 2 - rim + 8);
  };

  let drag: { x: number; y: number; id: number; target: HTMLElement; sliding: boolean; item: Item | undefined } | null = null;
  let suppress = false;
  const choose = (index: number) => {
    if (index === hot) return;
    hot = index;
    if (index >= 0) options.onHot(index);
    layout();
  };
  const down = (event: PointerEvent) => {
    suppress = false;
    if (event.button !== 0 || !event.isPrimary || !(event.target instanceof Element)) return;
    const target = event.target.closest<HTMLElement>('.desktop-dock-item, .desktop-dock-reveal');
    if (!target) return;
    const item = items.find(({ node }) => node === target);
    drag = { x: event.clientX, y: event.clientY, id: event.pointerId, target, sliding: false, item };
    if (item) item.pop.target = 0.92;
    else press.target = 0.92;
    wake();
  };
  const move = (event: PointerEvent) => {
    if (!drag || drag.id !== event.pointerId) return;
    if (!drag.sliding) {
      if (Math.hypot(event.clientX - drag.x, event.clientY - drag.y) < slop) return;
      drag.sliding = true;
      press.target = 1;
      if (drag.item) drag.item.pop.target = 1;
      drag.target.setPointerCapture(drag.id);
      if (state.collapsed) options.expand();
    }
    const bounds = dock.getBoundingClientRect();
    const scale = stage.scale();
    const x = (event.clientX - bounds.left) / scale - centre().x;
    const y = (event.clientY - bounds.top) / scale - centre().y;
    if (Math.hypot(x, y) < rest) return choose(-1);
    const turn = 180 - (Math.atan2(-y, x) * 180) / Math.PI;
    const angle = turn > 225 ? 0 : turn;
    choose(Math.round((clamp(angle, 0, 90) / 90) * (items.length - 1)));
  };
  const release = (event: PointerEvent) => {
    if (!drag || drag.id !== event.pointerId) return;
    const { sliding, item } = drag;
    const chosen = event.type === 'pointercancel' ? -1 : hot;
    drag = null;
    hot = -1;
    if (item) item.pop.target = 1;
    press.target = 1;
    suppress = sliding;
    if (chosen >= 0) items[chosen]?.node.click();
    layout();
  };
  const click = (event: MouseEvent) => {
    if (!event.detail || !suppress) return;
    suppress = false;
    event.preventDefault();
    event.stopPropagation();
  };
  dock.addEventListener('pointerdown', down, { signal });
  window.addEventListener('pointermove', move, { signal });
  window.addEventListener('pointerup', release, { signal });
  window.addEventListener('pointercancel', release, { signal });
  dock.addEventListener('click', click, { capture: true, signal });
  stage.hover(items, apps, wake, { pop: () => !drag, lift: () => true });
  const syncTray = () => {
    apps.sync();
    layout();
  };
  stage.watch(
    items.map(({ label }) => label),
    () => {
      measure();
      layout(true);
    },
    syncTray,
  );

  // The page moves the ring directly, without rendering the desktop.
  const follow = () => {
    const remaining = Number.parseFloat(progress.style.getPropertyValue('--orbis-dock-scroll-remaining'));
    tuck.target = dock.hasAttribute('data-scroll-tucked') ? 1 : 0;
    // A page that was left takes its ring with it instead of rewinding it.
    if (dock.hasAttribute('data-scroll-progress')) travel.target = Number.isFinite(remaining) ? 1 - remaining : 0;
    if (tuck.value < 0.02) travel.snap();
    wake();
  };
  const reading = new MutationObserver(follow);
  reading.observe(dock, { attributes: true, attributeFilter: ['data-scroll-progress', 'data-scroll-tucked'] });
  reading.observe(progress, { attributes: true, attributeFilter: ['style'] });

  return {
    update(next: DockMotionState) {
      if (next.selected !== state.selected && !prefersReducedMotion()) {
        swap.snap(0);
        swap.target = 1;
      }
      state = next;
      layout();
    },
    start(initial: DockMotionState) {
      state = initial;
      measure();
      apps.sync();
      follow();
      layout(true);
      dock.toggleAttribute('data-ready', true);
    },
    dispose() {
      reading.disconnect();
      apps.dispose();
      for (const { node } of items) node.removeAttribute('data-lit');
      stage.clear();
    },
  };
}
