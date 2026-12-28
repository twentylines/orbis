import type { WidgetSize } from '@runtipi/common/schemas/theme/registry';
import { prefersReducedMotion } from '@/desktop/motion-setting';
import { clamp, rubber, Spring } from '@/desktop/spring';
import type { HomeDraft } from '../home-content';
import { closeRow, nearestTop, resized, settle, type Tile } from '../home-layout';
import type { Frames } from './frames';
import type { HomeStage } from './home-stage';

/** `adds` is the place in Applications that opens the list of apps. */
export type Target = { id: string; app?: string; adds?: true };
/** One thing in the drawer that can stand on Home. */
export type Offer = { widget: string; size: WidgetSize };
export type HomeModel = {
  now: () => HomeDraft;
  /** Draws a state that is not decided yet. */
  show: (draft: HomeDraft, quiet?: boolean) => readonly Tile[];
  commit: (draft: HomeDraft, words: string) => void;
  sizesOf: (id: string) => readonly WidgetSize[];
  nameOf: (target: Target) => string;
  resize: (draft: HomeDraft, id: string, size: WidgetSize) => HomeDraft;
  add: (draft: HomeDraft, offer: Offer) => { draft: HomeDraft; id: string };
  pin: (draft: HomeDraft, pins: string[]) => HomeDraft;
  placeWords: (id: string) => string;
};
type Hands = {
  stage: HomeStage;
  frames: Frames;
  model: HomeModel;
  layer: HTMLElement;
  bounds: () => { top: number; bottom: number };
  /** The drawer while it covers a part of Home, and whether it does so from below. */
  drawer: () => { element: HTMLElement; sheet: boolean; fit: number } | null;
  lifted: () => void;
  tapped: (target: Target) => void;
};
type Start = { tile?: string; corner?: string; app?: string; offer?: Offer; source?: HTMLElement; tap?: () => void };
type Chip = { element: HTMLElement; x: Spring; y: Spring; scale: Spring; landed?: () => void };
type Drag = Start & {
  pointer: number;
  x: number;
  y: number;
  touch: boolean;
  timer?: number;
  on: boolean;
  id?: string;
  from: readonly Tile[];
  before: HomeDraft;
  draft: HomeDraft;
  dx: number;
  dy: number;
  vx: number;
  vy: number;
  wanted?: string;
  shown?: string;
  since: number;
  key?: string;
  good: boolean;
  home?: [number, number];
  chip?: Chip;
  pins?: string[];
  boxes: Map<WidgetSize, [number, number]>;
};

const inside = (element: Element, x: number, y: number) => {
  const box = element.getBoundingClientRect();
  return x >= box.left && x <= box.right && y >= box.top && y <= box.bottom;
};
const entriesOf = (tile: HTMLElement) => [...tile.querySelectorAll<HTMLElement>('.workspace-app-entry')];
export const entryOf = (tile: HTMLElement, { app, adds }: Omit<Target, 'id'>) =>
  adds ? tile.querySelector<HTMLElement>('.workspace-app-add') : entriesOf(tile).find(({ dataset }) => app && dataset.app === app);

/** Dragging tiles, corners, apps and what lies in the drawer, with a mouse, a finger or a pen. */
export function createHomeGestures({ stage, frames, model, layer, bounds, drawer, lifted, tapped }: Hands) {
  const { grid, columns } = stage;
  let drag: Drag | null = null;
  let last = { x: 0, y: 0, at: 0 };
  let dragged = false;
  const landing = new Set<Chip>();
  const listen = new AbortController();
  const { signal } = listen;
  const still = (event: Event) => drag?.on && event.cancelable && event.preventDefault();

  const widthOf = (tile: Tile) => stage.room.span(tile);
  const middleOf = (x: number, w: number) => {
    const { left, widths } = stage.room;
    return ((left[x] ?? 0) + (left[x + w - 1] ?? 0) + (widths[x + w - 1] ?? 0)) / 2;
  };

  const begin = (event: PointerEvent, start: Start, now = false) => {
    if (event.button || drag || !event.isPrimary) return;
    const draft = model.now();
    drag = {
      ...start,
      pointer: event.pointerId,
      x: event.clientX,
      y: event.clientY,
      touch: event.pointerType === 'touch',
      on: false,
      from: stage.tiles,
      before: draft,
      draft,
      dx: 0,
      dy: 0,
      vx: 0,
      vy: 0,
      since: 0,
      good: false,
      boxes: new Map(),
    };
    last = { x: event.clientX, y: event.clientY, at: performance.now() };
    // The drawer can be gone before the finger is, and then only what was touched still hears of it.
    if (drag.touch) event.target?.addEventListener('touchmove', still, { signal, passive: false });
    if (now) lift();
    else if (drag.touch) drag.timer = window.setTimeout(() => lift(), 220);
  };

  const lift = () => {
    const held = drag;
    if (!held) return;
    clearTimeout(held.timer);
    held.on = true;
    lifted();
    if (held.touch) navigator.vibrate?.(8);
    document.documentElement.dataset.homeDrag = held.corner ? 'corner' : 'tile';
    const [x, y] = stage.toGrid(held.x, held.y);
    if (held.app) {
      const image = (held.source ?? grid).querySelector<HTMLElement>('.app-logo');
      const box = image?.getBoundingClientRect() ?? new DOMRect(held.x - 31, held.y - 31, 62, 62);
      const element = Object.assign(document.createElement('div'), { className: 'home-chip' });
      if (image) element.append(image.cloneNode(true));
      layer.append(element);
      held.chip = {
        element,
        x: new Spring(box.left + box.width / 2 - 31, 900, 48),
        y: new Spring(box.top + box.height / 2 - 31, 900, 48),
        scale: new Spring((100 * box.width) / 62, 620, 30),
      };
      held.chip.scale.target = 106;
      if (held.offer === undefined && held.source) held.source.dataset.taken = '';
      return follow();
    }
    if (held.offer) {
      const face = held.source?.querySelector('.home-face')?.getBoundingClientRect();
      const { fit = 1, sheet = false } = drawer() ?? {};
      const added = model.add(held.before, held.offer);
      held.draft = added.draft;
      held.id = added.id;
      held.home = stage.toGrid(face?.left ?? held.x, face?.top ?? held.y);
      stage.birth(added.id, { x: held.home[0], y: held.home[1], scale: sheet ? fit * 100 : 100 });
      if (held.source) held.source.dataset.taken = '';
      stage.hold(added.id);
      model.show(added.draft);
      const figure = stage.figures.get(added.id);
      if (figure && sheet) {
        figure.x.value -= (figure.w.value * (1 - fit)) / 2;
        figure.y.value -= (figure.h.value * (1 - fit)) / 2;
      }
    } else held.id = held.tile ?? held.corner;
    const figure = held.id && stage.figures.get(held.id);
    if (!figure) return cancel();
    if (held.corner) {
      stage.hold(undefined);
      stage.giveSkin(figure);
      figure.element.dataset.chosen = '';
      held.dx = x - figure.x.value - figure.w.value;
      held.dy = y - figure.y.value - figure.h.value;
    } else {
      stage.hold(figure.id);
      figure.element.dataset.lifted = '';
      held.dx = x - figure.x.value;
      held.dy = y - figure.y.value;
    }
    follow();
  };

  const followCorner = (held: Drag, x: number, y: number) => {
    const id = held.corner ?? '';
    const figure = stage.figures.get(id);
    const tile = stage.tiles.find((one) => one.id === id);
    if (!figure || !tile) return;
    const wanted = [x - figure.x.target - held.dx, y - figure.y.target - held.dy] as const;
    const current = held.boxes.size ? held.shown : undefined;
    const sizes = model.sizesOf(id);
    const measured = (size: WidgetSize): [number, number] => {
      const known = held.boxes.get(size);
      if (known) return known;
      const next = model.resize(held.before, id, size);
      const tiles = model.show({ ...next, tiles: [...held.from] }, true);
      const room = stage.room;
      const own = tiles.find((one) => one.id === id);
      if (!own) return [0, 0];
      const w = room.span(own);
      const box: [number, number] = [(room.left[own.x + w - 1] ?? 0) + (room.widths[own.x + w - 1] ?? 0) - (room.left[own.x] ?? 0), room.high(own)];
      held.boxes.set(size, box);
      return box;
    };
    const first = current as WidgetSize | undefined;
    const ranked = sizes
      .map((size) => {
        const [w, h] = measured(size);
        return { size, w, h, far: Math.hypot(w - wanted[0], h - wanted[1]) - (size === first ? 24 : 0) };
      })
      .sort((a, b) => a.far - b.far);
    const best = ranked[0];
    if (!best) return;
    if (best.size !== first) {
      held.shown = best.size;
      const next = model.resize(held.before, id, best.size);
      held.draft = placeResized(next, held.from, id);
      held.good = true;
      model.show(held.draft, first === undefined);
    }
    figure.pullX.snap(rubber(wanted[0] - best.w, 30));
    figure.pullY.snap(rubber(wanted[1] - best.h, 30));
  };
  /** The size is drawn first, so that its height is known when the others make room. */
  const placeResized = (next: HomeDraft, from: readonly Tile[], id: string): HomeDraft => {
    const old = from.find((tile) => tile.id === id);
    const tile = next.tiles.find((one) => one.id === id);
    if (!old || !tile) return next;
    const before = { x: old.x, y: old.y, w: widthOf(old), h: stage.room.high(old) };
    model.show({ ...next, tiles: from.map((one) => (one.id === id ? { ...tile, x: old.x, y: old.y } : one)) });
    return { ...next, tiles: resized(stage.room, from, { ...tile, x: old.x, y: old.y }, before) };
  };

  const followApp = (held: Drag) => {
    const { chip, app } = held;
    if (!chip || !app) return;
    chip.x.target = last.x - 31;
    chip.y.target = last.y - 31;
    const card = stage.figures.get('applications')?.element;
    const beside = drawer();
    const over = card && inside(card, last.x, last.y) && !(beside && inside(beside.element, last.x, last.y));
    const own = held.before.workspace.pinnedApps;
    let pins = held.tile ? own : own.filter((urn) => urn !== app);
    if (over) {
      const rest = own.filter((urn) => urn !== app);
      const boxes = entriesOf(card).map((entry) => [entry.dataset.app ?? '', layoutBox(entry)] as const);
      const near = boxes.reduce<{ urn: string; past: boolean; far: number } | null>((best, [urn, [x, y]]) => {
        const far = Math.hypot(x - last.x, (y - last.y) * 1.4);
        return !best || far < best.far ? { urn, past: last.x > x, far } : best;
      }, null);
      const at = near && near.urn !== app ? rest.indexOf(near.urn) : -1;
      const shown = held.pins ?? own;
      const from = shown.indexOf(app);
      const place =
        near?.urn === app ? from : at < 0 ? rest.length : from < 0 ? at + (near?.past ? 1 : 0) : at + (shown.indexOf(near?.urn ?? '') > from ? 1 : 0);
      const to = clamp(place, 0, rest.length);
      pins = [...rest.slice(0, to), app, ...rest.slice(to)];
    }
    held.good = Boolean(over);
    if (pins.join() === (held.pins ?? own).join()) return;
    held.pins = pins;
    held.draft = model.pin(held.before, pins);
    model.show(held.draft);
    mark(app);
  };
  /** Where an app stands without the movement it may still be in. */
  const layoutBox = (entry: HTMLElement): [number, number] => {
    const list = entry.parentElement;
    const box = list?.getBoundingClientRect();
    if (!list || !box) return [0, 0];
    const at = stage.scale();
    return [
      box.left + (entry.offsetLeft - list.offsetLeft + entry.offsetWidth / 2) * at,
      box.top + (entry.offsetTop - list.offsetTop + entry.offsetHeight / 2) * at,
    ];
  };
  const mark = (urn: string | undefined) => {
    for (const entry of grid.querySelectorAll<HTMLElement>('.workspace-app-entry')) entry.toggleAttribute('data-gap', entry.dataset.app === urn);
  };

  const follow = (now = false) => {
    const held = drag;
    if (!held?.on) return;
    frames.wake();
    const [x, y] = stage.toGrid(last.x, last.y);
    if (held.app) return followApp(held);
    if (held.corner) return followCorner(held, x, y);
    const figure = stage.figures.get(held.id ?? '');
    const tile = held.draft.tiles.find(({ id }) => id === held.id);
    if (!figure || !tile) return;
    figure.x.snap(x - held.dx);
    figure.y.snap(y - held.dy);
    const beside = drawer();
    const away = held.offer && (beside && !beside.sheet ? inside(beside.element, last.x, last.y) : last.y > bounds().bottom - 4);
    let next: readonly Tile[] = held.from;
    if (!away) {
      const w = widthOf(tile);
      const middle = figure.x.value + figure.w.value / 2;
      let column = 0;
      for (let at = 1; at <= columns - w; at++) if (Math.abs(middleOf(at, w) - middle) < Math.abs(middleOf(column, w) - middle)) column = at;
      const old = held.offer ? undefined : held.from.find(({ id }) => id === held.id);
      const top = nearestTop(stage.room, held.from, tile, column, figure.y.value, old);
      const wanted = `${column},${top}`;
      const at = performance.now();
      if (wanted !== held.wanted) {
        held.wanted = wanted;
        held.since = at;
      }
      // Neighbours wait a moment, so that they do not jump about below a tile that only passes.
      if (!now && held.key !== undefined && wanted !== held.shown && at - held.since < 130) return;
      held.shown = wanted;
      next = settle(stage.room, held.from, tile, { x: column, y: top }, old);
    }
    held.good = !away;
    const key = next.map(({ id, x, y }) => `${id},${x},${y}`).join();
    if (key === held.key) return;
    const first = held.key === undefined;
    held.key = key;
    if (!away) held.draft = { ...held.draft, tiles: [...next] };
    const tiles = stage.show(next);
    stage.slotAt(away ? null : tiles.find(({ id }) => id === held.id), first);
  };

  const release = (held: Drag) => {
    clearTimeout(held.timer);
    drag = null;
    delete document.documentElement.dataset.homeDrag;
    if (held.source) delete held.source.dataset.taken;
    stage.slotAt(null);
    stage.hold(undefined);
  };
  const cancel = () => drop(false);
  const drop = (wanted = true) => {
    const held = drag;
    if (!held) return;
    if (!held.on) {
      release(held);
      if (wanted && Math.hypot(last.x - held.x, last.y - held.y) < 8) held.tap?.();
      return;
    }
    if (wanted && held.id && !held.corner) follow(true);
    release(held);
    if (held.app) return dropApp(held, wanted);
    const figure = stage.figures.get(held.id ?? '');
    const name = model.nameOf({ id: held.id ?? '' });
    if (figure) {
      figure.lift.target = 100;
      delete figure.element.dataset.lifted;
      delete figure.element.dataset.chosen;
      figure.pullX.target = 0;
      figure.pullY.target = 0;
      figure.x.velocity = held.corner ? 0 : clamp(held.vx / stage.scale(), -900, 900);
      figure.y.velocity = held.corner ? 0 : clamp(held.vy / stage.scale(), -900, 900);
    }
    if (wanted && held.good && held.id)
      model.commit(held.draft, held.corner ? `${name}, ${held.shown}.` : `${name} placed. ${model.placeWords(held.id)}`);
    else {
      if (figure && held.home) [figure.x.target, figure.y.target] = held.home;
      model.show(held.before);
    }
  };
  const dropApp = (held: Drag, wanted: boolean) => {
    const { chip, app = '', source } = held;
    const card = stage.figures.get('applications')?.element;
    const pins = held.before.workspace.pinnedApps;
    const lone = wanted && !card && !held.tile && inside(grid, last.x, last.y) && last.y < bounds().bottom;
    if (lone) model.commit(model.pin(held.before, [...pins, app]), `${model.nameOf({ id: '', app })} added.`);
    else if (wanted && held.good && held.pins) model.commit(held.draft, `${model.nameOf({ id: '', app })} placed.`);
    else model.show(held.before);
    if (!chip) return;
    const now = stage.figures.get('applications')?.element;
    const entry = (now && entryOf(now, { app })) ?? source;
    mark(app);
    const target = entry?.querySelector('.app-logo')?.getBoundingClientRect();
    if (target) {
      chip.x.target = target.left + target.width / 2 - 31;
      chip.y.target = target.top + target.height / 2 - 31;
      chip.scale.target = (100 * target.width) / 62;
    }
    for (const spring of [chip.x, chip.y]) {
      spring.stiffness = 460;
      spring.damping = 34;
    }
    chip.landed = () => {
      chip.element.remove();
      mark(undefined);
    };
    landing.add(chip);
    frames.wake();
  };

  const remove = frames.add({
    springs: () => [...landing, ...(drag?.chip ? [drag.chip] : [])].flatMap(({ x, y, scale }) => [x, y, scale]),
    before: () => {
      if (!drag?.on) return false;
      const { top, bottom } = bounds();
      const { scroller } = stage;
      const edge = last.y < top + 60 ? (last.y - top - 60) / 5 : last.y > bottom - 70 ? (last.y - bottom + 70) / 5 : 0;
      const beside = drawer();
      const before = scroller.scrollTop;
      if (edge && !(beside && inside(beside.element, last.x, last.y))) scroller.scrollTop += clamp(edge, -16, 16);
      const moved = scroller.scrollTop !== before;
      const waiting = !drag.app && !drag.corner && drag.wanted !== drag.shown;
      if (moved || waiting) follow();
      return moved || waiting;
    },
    draw: () => {
      for (const { element, x, y, scale } of [...landing, ...(drag?.chip ? [drag.chip] : [])])
        element.style.transform = `translate(${x.value}px, ${y.value}px) scale(${scale.value / 100})`;
      for (const chip of landing) {
        if (Math.abs(chip.x.value - chip.x.target) + Math.abs(chip.y.value - chip.y.target) > 1.2) continue;
        landing.delete(chip);
        chip.landed?.();
      }
    },
  });

  grid.addEventListener(
    'pointerdown',
    (event) => {
      const element = (event.target as Element).closest<HTMLElement>('[data-home-tile]');
      const id = element?.dataset.homeTile;
      if (!element || !id) return;
      if ((event.target as Element).closest('.home-corner')) {
        event.preventDefault();
        return begin(event, { corner: id }, true);
      }
      const entry = id === 'applications' ? entriesOf(element).find((one) => inside(one, event.clientX, event.clientY)) : undefined;
      const app = entry?.dataset.app;
      if (entry && app) return begin(event, { app, tile: id, source: entry, tap: () => tapped({ id, app }) });
      if (entry) return begin(event, { tile: id, tap: () => tapped({ id, adds: true }) });
      begin(event, { tile: id, tap: () => tapped({ id }) });
    },
    { signal },
  );
  window.addEventListener(
    'pointermove',
    (event) => {
      const held = drag;
      if (event.pointerId !== held?.pointer) return;
      const at = performance.now();
      const passed = Math.max(4, at - last.at);
      held.vx = 0.6 * held.vx + (0.4 * (event.clientX - last.x) * 1000) / passed;
      held.vy = 0.6 * held.vy + (0.4 * (event.clientY - last.y) * 1000) / passed;
      last = { x: event.clientX, y: event.clientY, at };
      if (held.on) return follow();
      const far = Math.hypot(event.clientX - held.x, event.clientY - held.y);
      if (!held.touch && far > 5) lift();
      else if (held.touch && far > 9) release(held);
    },
    { signal },
  );
  window.addEventListener(
    'pointerup',
    (event) => {
      if (event.pointerId !== drag?.pointer) return;
      if (performance.now() - last.at > 80) drag.vx = drag.vy = 0;
      dragged = drag.on;
      setTimeout(() => {
        dragged = false;
      });
      drop();
    },
    { signal },
  );
  window.addEventListener('pointercancel', (event) => event.pointerId === drag?.pointer && cancel(), { signal });
  window.addEventListener('blur', () => drag?.on && cancel(), { signal });
  // A browser scrolls the page under a held tile unless the touch itself is stopped.
  document.addEventListener('touchmove', still, { signal, passive: false });
  stage.scroller.addEventListener('scroll', () => drag?.on && follow(), { signal, passive: true });

  return {
    /** Something in the drawer was pressed. */
    take: (event: PointerEvent, start: Pick<Start, 'app' | 'offer' | 'source'>) => begin(event, start),
    get busy() {
      return Boolean(drag?.on);
    },
    /** The click that ends a drag does nothing of its own. */
    get dragged() {
      return dragged;
    },
    cancel,
    placeResized,
    dispose() {
      if (drag) cancel();
      listen.abort();
      remove();
      for (const chip of landing) chip.landed?.();
    },
  };
}
export type HomeGestures = ReturnType<typeof createHomeGestures>;

/** What a tile frees is closed by its neighbours. */
export const without = (stage: HomeStage, id: string) => {
  const tile = stage.tiles.find((one) => one.id === id);
  if (!tile) return [...stage.tiles];
  const { room } = stage;
  return closeRow(
    room,
    stage.tiles.filter((one) => one.id !== id),
    { x: tile.x, w: room.span(tile), y: tile.y, h: room.high(tile) },
  );
};
/** Apps glide to their new places inside their card. */
export function glideApps(grid: HTMLElement) {
  const before = new Map(
    [...grid.querySelectorAll<HTMLElement>('.workspace-app-entry')].map((entry) => [entry, [entry.offsetLeft, entry.offsetTop] as const]),
  );
  return () => {
    if (prefersReducedMotion()) return;
    for (const entry of grid.querySelectorAll<HTMLElement>('.workspace-app-entry')) {
      const old = before.get(entry);
      const x = old ? old[0] - entry.offsetLeft : 0;
      const y = old ? old[1] - entry.offsetTop : 0;
      if (old && Math.abs(x) + Math.abs(y) < 1) continue;
      const frames = old
        ? [{ translate: `${x}px ${y}px` }, { translate: '0 0' }]
        : [
            { opacity: 0, scale: 0.8 },
            { opacity: 1, scale: 1 },
          ];
      entry.animate?.(frames, { duration: 460, easing: 'cubic-bezier(0.34, 1.4, 0.64, 1)' });
    }
  };
}
