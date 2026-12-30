import {
  dockAction,
  dockCells,
  dockEdge,
  dockGap,
  dockHeight,
  dockInset,
  dockPositionAt,
  dockRise,
  dockSheet,
  dockStarts,
  dockStretch,
  dockTile,
  dockTrack,
  dockTray,
} from './dock-geometry';
import { createDockTray } from './dock-tray';
import { createDockStage, dockAtRest, dockPhone, paintDock, type DockMotionOptions, type DockMotionState } from './dock-stage';
import { clamp, mix, smooth, Spring } from './spring';
import { prefersReducedMotion } from './motion-setting';

type Item = { node: HTMLElement; icon: HTMLElement; label: HTMLElement; pop: Spring; width: Spring; name: number };
const clickGuard = 260;
const dragSlop = { grab: 4, slide: 7, pull: 14, open: 26 };
const page = { padding: 17, icon: 22, gap: 9 };
const wideGap = 4;
const calm = (stiffness: number) => 2 * Math.sqrt(stiffness);

export function createDockMotion(dock: HTMLElement, options: DockMotionOptions) {
  const stage = createDockStage(dock);
  const { find, main, glass, topOut, backOut, signal } = stage;
  const tile = find<HTMLElement>('.desktop-dock-tile');
  const ring = find<SVGElement>('.desktop-dock-scroll-ring');
  const rings = [...ring.querySelectorAll<SVGPathElement>('path')];
  const sheet = find<HTMLElement>('.desktop-dock-sheet');
  const sections = find<HTMLElement>('.desktop-dock-sections');
  const reveal = find<HTMLElement>('.desktop-dock-reveal');
  const tools = find<HTMLElement>('.desktop-dock-tools');
  const action = find<HTMLElement>('.desktop-dock-action');
  const ask = find<HTMLElement>('.desktop-dock-ask');
  const read = (node: HTMLElement): Item[] => {
    const icon = node.querySelector<HTMLElement>('.desktop-dock-icon');
    const label = node.querySelector<HTMLElement>('.desktop-dock-label');
    return icon && label ? [{ node, icon, label, name: 0, pop: new Spring(1, 420, 30), width: new Spring(60, 300, 30) }] : [];
  };
  const items = [...main.querySelectorAll<HTMLElement>('.desktop-dock-item')].flatMap(read);
  // Names the compact bar on pages outside the navigation.
  const menu = [...main.querySelectorAll<HTMLElement>('.desktop-dock-menu')].flatMap(read);

  let state = dockAtRest;
  let radius = 20;
  let edge = 24;
  let topInset = 0;
  let narrow = false;
  let cell = dockTile;
  let traySize = dockTray(0, false, 0);
  let sheetHeight = 0;
  let hot = -1;
  let origin = 0;
  /** Where the main button of a page stands in its own controls. */
  let mark = { left: 0, width: 0 };
  let expandedAt = Number.NEGATIVE_INFINITY;
  let resync: number | undefined;

  const small = new Spring(dockHeight.compact, 300, 30);
  const lead = new Spring(0, 330, calm(330));
  const trail = new Spring(0, 330, calm(330));
  const shown = new Spring(0, 260, 32);
  const fold = new Spring(0, 230, 26);
  const up = new Spring(0, 320, 30);
  const pull = new Spring(0, 260, 24);
  const rise = new Spring(0, 260, 21);
  const lent = new Spring(0, 420, 33);
  const lentWidth = new Spring(0, 420, 34);
  const acts = new Spring(0, 320, 24);
  const asking = new Spring(0, 300, 26);
  /** The other pages leave when the question needs all of the bar. */
  const alone = new Spring(0, 300, 28);
  const apart = new Spring(wideGap, 300, 30);
  const trayOut = new Spring(0, 260, 27);
  const trayWidth = new Spring(dockHeight.open, 260, 27);
  const trayPitch = new Spring(8, 260, 26);
  const trayTile = new Spring(dockTile, 260, 27);
  const springs = [
    ...items.flatMap(({ pop, width }) => [pop, width]),
    small,
    lead,
    trail,
    shown,
    fold,
    up,
    pull,
    rise,
    topOut,
    backOut,
    lent,
    lentWidth,
    acts,
    asking,
    alone,
    apart,
    trayOut,
    trayWidth,
    trayPitch,
    trayTile,
  ];

  const whole = ({ name }: Item) => page.padding * 2 + page.icon + page.gap + name;

  const place = (key: 'value' | 'target') => {
    const folded = clamp(fold[key]);
    const wide = dockInset.open * 2 + items.reduce((sum, { width }) => sum + width[key], 0) + apart[key] * Math.max(0, items.length - 1);
    const total = mix(mix(wide, small[key], clamp(fold[key], -0.04, 1.04)), lentWidth[key], lent[key]);
    const tall = mix(dockHeight.open, dockHeight.compact, folded);
    const beside = (out: Spring, size: number) => mix(-size, dockGap, out[key]);
    const topStart = total + beside(topOut, tall);
    const hasTray = trayOut[key] > 0.01;
    const trayStart = Math.max(total, topStart + tall) + beside(trayOut, tall);
    const trayEnd = trayStart + trayWidth[key];
    // Back keeps the outer edge, under a right thumb, whatever else comes out.
    const backStart = Math.max(total, topStart + tall, hasTray ? trayEnd : 0) + beside(backOut, tall);
    const right = Math.max(total, topStart + tall, hasTray ? trayEnd : 0, backStart + tall);
    const available = dock.clientWidth;
    // Wide windows keep navigation centred and hang everything else beside it.
    const left = available >= 1100 ? Math.min(Math.max((available - total) / 2, edge), available - edge - right) : (available - right) / 2;
    return { folded, wide, total, tall, topStart, trayStart, backStart, left: left + (key === 'value' ? pull.value : 0) };
  };

  const slot = (index: number) => {
    const { left, trayStart, tall } = place('target');
    const bounds = dock.getBoundingClientRect();
    const { tile: size, inset, step } = traySize;
    return new DOMRect(
      bounds.left + left + trayStart + inset + index * (size + step),
      bounds.top + dock.clientHeight - tall / 2 - size / 2,
      size,
      size,
    );
  };
  const apps = createDockTray(dock, slot, () => syncTray());

  const draw = () => {
    const { folded, wide, total, tall, topStart, trayStart, backStart, left } = place('value');
    const { grow, shift } = dockStretch(rise.value);
    const base = dock.clientHeight;
    const sheetUp = Math.max(0, up.value) * sheetHeight;
    const height = tall + grow + sheetUp;
    const bottom = base + shift + grow / 2;
    const barTop = bottom - height;
    const curve = Math.min(mix(radius, radius * 0.9, folded), tall / 2);
    const inset = mix(dockInset.open, dockInset.compact, folded);
    const button = tall - inset * 2;
    const lit = clamp(1 - folded * 2);

    ring.style.setProperty('--orbis-dock-fold', folded.toFixed(4));
    paintDock(glass[0], { left, top: barTop, width: total, height, radius: curve, opacity: 1 });
    main.style.width = `${total}px`;
    main.style.height = `${height}px`;
    main.style.borderRadius = `${curve}px`;
    main.style.transform = `translate3d(${left}px, ${barTop}px, 0)`;
    const track = dockTrack(total, height, curve);
    for (const path of rings) path.setAttribute('d', track);

    const widths = items.map(({ width }) => width.value);
    const starts = dockStarts(widths, apart.value).map((start) => start + dockInset.open);
    const middle = height - (tall + grow) / 2;
    const current = state.selected;
    // The row slides so the current page stays whole and lands in the middle.
    const home = (starts[current] ?? 0) + (widths[current] ?? 0) / 2;
    const reach = Math.min(total / 2, ((widths[current] ?? 0) + inset * 2) / 2);
    const drift = current < 0 ? (total - wide) / 2 : clamp(total * mix(home / wide, 0.5, folded), reach, total - reach) - home;
    origin = left + drift;

    const lending = lent.value;
    const from = mix(dockEdge(starts, widths, lead.value, false) + drift, mark.left, lending);
    const to = mix(dockEdge(starts, widths, trail.value, true) + drift, mark.left + mark.width, lending);
    tile.style.width = `${Math.max(0, to - from)}px`;
    tile.style.height = `${button}px`;
    tile.style.borderRadius = `${Math.max(0, curve - inset)}px`;
    tile.style.opacity = String(clamp(mix(shown.value, 1, lending)));
    tools.style.opacity = String(smooth(0.3, 1, lending));
    tools.style.height = `${height}px`;
    tile.style.transform = `translate3d(${from}px, ${middle - button / 2}px, 0)`;

    const wants = clamp(asking.value);
    const does = clamp(acts.value) * clamp(1 - lending * 2.5) * clamp(1 - wants * 3);
    ask.style.width = `${Math.max(0, to - from)}px`;
    ask.style.height = `${button}px`;
    ask.style.transform = tile.style.transform;
    ask.style.opacity = smooth(0.3, 0.9, wants).toFixed(3);
    ask.style.visibility = wants < 0.02 ? 'hidden' : 'visible';
    ask.toggleAttribute(
      'data-moving',
      Math.abs(asking.value - asking.target) > 0.01 || items.some(({ width }) => Math.abs(width.value - width.target) > 0.5),
    );
    const side = (button - dockAction.size) / 2;
    action.style.opacity = does.toFixed(3);
    action.style.visibility = does < 0.01 ? 'hidden' : 'visible';
    action.style.transform = `translate3d(${to - side - dockAction.size}px, ${middle - dockAction.size / 2}px, 0) scale(${mix(0.5, 1, acts.value)})`;

    const spot = (lead.value + trail.value) / 2;
    const show = (item: Item, start: number, opacity: number, lit: number) => {
      const name = clamp((item.width.value - cell) / Math.max(1, whole(item) - cell));
      const across = ((1 - name) * (page.gap + item.name)) / 2;
      const beside = clamp(item.width.value - whole(item), 0, dockAction.room);
      item.node.style.width = `${item.width.value}px`;
      item.node.style.height = `${button}px`;
      item.node.style.opacity = String(opacity * clamp(1 - lending * 2.5));
      item.node.style.transform = `translate3d(${start}px, ${middle - button / 2}px, 0)`;
      item.node.style.setProperty('--orbis-dock-lit', `${(lit * 100).toFixed(1)}%`);
      item.node.style.paddingInlineEnd = `${beside}px`;
      item.icon.style.transform = `translate3d(${across}px, 0, 0) scale(${item.pop.value})`;
      item.label.style.opacity = String(smooth(0.35, 0.95, name));
    };
    for (const [index, item] of items.entries()) {
      const bright = smooth(0.25, 0.75, clamp(1 - Math.abs(index - spot))) * clamp(shown.value);
      show(item, (starts[index] ?? 0) + drift, index === current ? clamp(1 - wants * 3) : lit * clamp(1 - alone.value * 1.6), bright);
    }
    for (const item of menu) show(item, (total - item.width.value) / 2, current < 0 ? smooth(0.5, 1, folded) : 0, 0);

    sheet.style.height = `${sheetUp}px`;
    sections.style.opacity = String(smooth(0.55, 1, up.value));
    sections.style.transform = `translate3d(0, ${(1 - clamp(up.value)) * 10}px, 0)`;
    reveal.style.width = `${total}px`;
    reveal.style.height = `${tall}px`;
    reveal.style.transform = `translate3d(${left}px, ${bottom - tall}px, 0)`;

    stage.drawButtons({
      top: bottom - tall - grow,
      topLeft: left + topStart - grow / 2,
      backLeft: left + backStart - grow / 2,
      size: tall + grow,
      radius: curve,
    });

    const visible = apps.size ? smooth(0.35, 1, trayOut.value) : 0;
    const box = { left: left + trayStart, top: bottom - tall - grow, width: trayWidth.value, height: tall + grow, radius: curve, opacity: visible };
    stage.drawTray(apps, box, (tall - trayTile.value) / 2, trayTile.value, trayPitch.value);
  };

  const wake = stage.animate(springs, apps, draw);

  const corners = () => {
    const value = Number.parseFloat(getComputedStyle(reveal).borderTopLeftRadius);
    return Number.isFinite(value) ? value : 20;
  };
  const measure = () => {
    const scale = stage.scale();
    narrow = dock.clientWidth <= dockPhone;
    for (const item of [...items, ...menu]) item.name = Math.ceil(item.label.getBoundingClientRect().width / scale);
    radius = corners();
    const style = getComputedStyle(dock);
    edge = Math.min(24, Number.parseFloat(style.getPropertyValue('--desktop-inset')) || 24);
    topInset = Number.parseFloat(style.scrollMarginTop) || 0;
  };

  const layout = (instant = false) => {
    const { collapsed, scrollTop, open, iconOnly } = state;
    const selected = hot >= 0 ? hot : state.selected;
    const room = dock.clientWidth - edge * 2 - (state.back ? dockHeight.open + dockGap : 0);
    traySize = dockTray(apps.size, collapsed, room * 0.42);
    const lone = items[selected] ?? menu[0];
    const asks = state.asks && selected >= 0 && !collapsed && !state.tools;
    let acting = state.action && hot < 0 && selected >= 0 && !state.tools;
    if (narrow) {
      // Every page can be named without the row changing its length.
      const longest = Math.max(0, ...items.map(whole));
      const named = lone && selected >= 0 ? whole(lone) : longest;
      const roomy = acting ? dockCells(items.length, room - dockInset.open * 2, named + dockAction.room, dockAction.smallestCell) : null;
      if (!roomy?.named) acting = false;
      const cells = roomy?.named ? roomy : dockCells(items.length, room - dockInset.open * 2, named);
      cell = cells.rest;
      for (const [index, item] of items.entries()) item.width.target = index === selected ? (collapsed ? whole(item) : cells.current) : cells.rest;
    } else for (const item of items) item.width.target = whole(item) + (acting && !collapsed && item === lone ? dockAction.room : 0);
    const most = room - dockInset.open * 2;
    const wide = () => items.reduce((sum, { width }) => sum + width.target, 0) + wideGap * (items.length - 1);
    if (!narrow && acting && !collapsed && lone && wide() > most) {
      lone.width.target = whole(lone);
      acting = false;
    }
    let covers = false;
    if (asks && lone) {
      const [text, answers] = ask.children;
      const wanted = page.padding + (text?.scrollWidth ?? 0) + page.gap + (answers instanceof HTMLElement ? answers.offsetWidth : 0) + 7;
      const own = lone.width.target;
      lone.width.target = wanted;
      covers = narrow || wide() > most;
      if (covers) {
        for (const item of items) item.width.target = 0;
        lone.width.target = Math.min(narrow ? most : wanted, most);
      }
      lone.width.target = Math.max(lone.width.target, covers ? 0 : own);
    }
    asking.target = asks ? 1 : 0;
    alone.target = covers ? 1 : 0;
    apart.target = narrow || covers ? 0 : wideGap;
    dock.closest('.desktop')?.toggleAttribute('data-dock-action', acting);
    acts.target = acting && !collapsed ? 1 : 0;
    const compact = dockHeight.compact - dockInset.compact * 2;
    if (collapsed && iconOnly && lone && selected >= 0) lone.width.target = compact;
    for (const item of menu) item.width.snap(iconOnly ? compact : whole(item));
    small.target = (iconOnly || !lone ? compact : whole(lone)) + dockInset.compact * 2;
    if (open) {
      const covered = Math.max(
        document.querySelector('.desktop-system-bar')?.getBoundingClientRect().bottom ?? 0,
        (window.visualViewport?.offsetTop ?? 0) + topInset,
      );
      const above = dock.getBoundingClientRect().bottom - covered - edge - dockHeight.open;
      const { columns, height, scrolls } = dockSheet(state.sections, room - dockInset.open * 2, above);
      sheetHeight = height;
      sections.style.height = `${height}px`;
      sections.style.setProperty('--orbis-dock-columns', String(columns));
      sections.toggleAttribute('data-scrolls', scrolls);
    }
    up.target = open ? 1 : 0;
    fold.target = collapsed ? 1 : 0;
    shown.target = state.selected < 0 ? 0 : 1;
    if (state.tools) {
      const wide = Math.min(room, 640);
      tools.style.width = narrow ? `${wide}px` : '';
      if (!lent.target && lent.value < 0.01) lentWidth.snap(place('target').total);
      lentWidth.target = narrow ? wide : tools.offsetWidth;
      const main = tools.querySelector<HTMLElement>('[data-main]');
      mark = { left: main?.offsetLeft ?? 0, width: main?.offsetWidth ?? 0 };
    }
    lent.target = state.tools ? 1 : 0;
    topOut.target = collapsed && scrollTop ? 1 : 0;
    backOut.target = state.back && !state.tools ? 1 : 0;
    trayOut.target = traySize.width && !state.tools ? 1 : 0;
    if (traySize.width) {
      trayWidth.target = traySize.width;
      trayPitch.target = traySize.step;
      trayTile.target = traySize.tile;
    }
    if (instant) for (const spring of springs) spring.snap();
    if (instant) draw();
    else wake();
  };

  const aim = (index: number, held = false) => {
    const right = index > (lead.target + trail.target) / 2;
    const [front, rear] = right ? [trail, lead] : [lead, trail];
    front.stiffness = held ? 700 : 420;
    rear.stiffness = held ? 420 : 210;
    for (const spring of [front, rear]) {
      spring.damping = calm(spring.stiffness);
      spring.target = index;
    }
  };

  const toolSizes = new ResizeObserver(() => layout());
  const update = (next: DockMotionState) => {
    const previous = state;
    const same = (Object.keys(next) as (keyof DockMotionState)[]).every((key) => previous[key] === next[key]);
    if (same) return;
    state = next;
    if (next.tools !== previous.tools) {
      if (next.tools) toolSizes.observe(tools);
      else toolSizes.disconnect();
    }
    if (previous.collapsed && !next.collapsed) expandedAt = performance.now();
    if (next.selected >= 0 && (next.selected !== previous.selected || lead.target !== next.selected)) {
      if (previous.selected < 0) {
        lead.snap(next.selected);
        trail.snap(next.selected);
      } else aim(next.selected);
    }
    layout();
  };

  const syncTray = () => {
    apps.sync();
    layout();
  };

  let drag: { x: number; y: number; id: number; held: boolean; moved: boolean; sliding: boolean; item: Item } | null = null;
  let suppress = false;
  const localX = (event: PointerEvent) => {
    const bounds = dock.getBoundingClientRect();
    return (event.clientX - bounds.left) / stage.scale() - origin;
  };
  const down = (event: PointerEvent) => {
    suppress = false;
    const node = event.target instanceof Element ? event.target.closest<HTMLElement>('.desktop-dock-item') : null;
    const item = items.find((candidate) => candidate.node === node);
    if (!item || event.button !== 0 || !event.isPrimary || state.collapsed) return;
    drag = { x: event.clientX, y: event.clientY, id: event.pointerId, held: false, moved: false, sliding: false, item };
    item.pop.target = 0.9;
    wake();
  };
  const move = (event: PointerEvent) => {
    if (!drag || drag.id !== event.pointerId || state.collapsed) return;
    const across = Math.abs(event.clientX - drag.x);
    const travel = event.clientY - drag.y;
    const along = Math.abs(travel);
    if (!drag.held) {
      if (Math.max(across, along) < dragSlop.grab) return;
      drag.held = true;
      drag.item.node.setPointerCapture(drag.id);
    }
    // Pulling the bar up or down leaves the page alone until the finger
    // clearly heads for another destination.
    drag.sliding ||= state.selected >= 0 && across >= dragSlop.slide && across > along;
    drag.moved ||= drag.sliding || along >= dragSlop.pull;
    if (!drag.sliding && along >= dragSlop.open && (travel < 0 ? state.sections > 0 && !state.open : state.open)) {
      release(event);
      options.onSections(travel < 0);
      return;
    }
    rise.target = prefersReducedMotion() ? 0 : dockRise(travel);
    wake();
    if (!drag.sliding) return;
    drag.item.pop.target = 1;
    const x = localX(event);
    const widths = items.map(({ width }) => width.target);
    const starts = dockStarts(widths, apart.target).map((start) => start + dockInset.open);
    const width = (starts.at(-1) ?? 0) + (widths.at(-1) ?? 0) + dockInset.open;
    const over = x < 24 ? x - 24 : x > width - 24 ? x - width + 24 : 0;
    pull.target = Math.sign(over) * Math.min(8, Math.abs(over) * 0.14);
    const nearest = Math.round(dockPositionAt(starts, widths, x));
    if (nearest !== hot) {
      hot = nearest;
      aim(nearest, true);
      layout();
      options.onHot(nearest);
    }
  };
  const release = (event: PointerEvent) => {
    if (!drag || drag.id !== event.pointerId) return;
    const { moved, sliding, item } = drag;
    drag = null;
    item.pop.target = 1;
    pull.target = 0;
    rise.target = 0;
    if (moved) suppress = event.type !== 'pointercancel';
    if (sliding) {
      const chosen = event.type === 'pointercancel' || hot < 0 ? state.selected : hot;
      hot = -1;
      aim(chosen);
      if (chosen !== state.selected) items[chosen]?.node.click();
      else layout();
      window.clearTimeout(resync);
      // A destination that never opens hands the selection back to the page.
      resync = window.setTimeout(() => {
        if (drag || state.selected < 0 || lead.target === state.selected) return;
        aim(state.selected);
        layout();
      }, 700);
    }
    wake();
  };
  const click = (event: MouseEvent) => {
    if (!event.detail) return;
    // Opening moves items under a stationary pointer, so the tap that opened
    // the bar must not also pick whichever destination arrives beneath it.
    if (!suppress && performance.now() - expandedAt >= clickGuard) return;
    suppress = false;
    event.preventDefault();
    event.stopPropagation();
  };
  const trayClick = (event: MouseEvent) => {
    if (!event.detail || !state.collapsed || !(event.target instanceof Element) || !event.target.closest('.orbis-app-tray')) return;
    event.preventDefault();
    event.stopPropagation();
    options.expand();
  };
  main.addEventListener('pointerdown', down, { signal });
  main.addEventListener('pointermove', move, { signal });
  main.addEventListener('pointerup', release, { signal });
  main.addEventListener('pointercancel', release, { signal });
  main.addEventListener('click', click, { capture: true, signal });
  window.addEventListener('pointerup', release, { signal });
  dock.addEventListener('click', trayClick, { capture: true, signal });
  stage.hover(items, apps, wake, { pop: () => !drag, lift: () => !state.collapsed });

  const refresh = stage.watch(
    items.map(({ label }) => label),
    () => {
      measure();
      layout(true);
    },
    syncTray,
  );
  // A keyboard or a turned phone changes how far the sections may reach.
  window.visualViewport?.addEventListener('resize', () => state.open && layout(), { signal });
  const frames = new MutationObserver(() => {
    if (corners() !== radius) refresh();
  });
  frames.observe(document.documentElement, { attributes: true, attributeFilter: ['style'] });

  return {
    update,
    start(initial: DockMotionState) {
      state = initial;
      if (initial.tools) toolSizes.observe(tools);
      if (initial.selected >= 0) {
        lead.snap(initial.selected);
        trail.snap(initial.selected);
      }
      measure();
      syncTray();
      layout(true);
      dock.toggleAttribute('data-ready', true);
    },
    dispose() {
      window.clearTimeout(resync);
      toolSizes.disconnect();
      frames.disconnect();
      apps.dispose();
      stage.clear();
    },
  };
}
