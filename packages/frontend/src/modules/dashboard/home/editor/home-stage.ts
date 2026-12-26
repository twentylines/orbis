import { prefersReducedMotion } from '@/desktop/motion-setting';
import { pageScroller } from '@/desktop/page-scroll';
import { Spring } from '@/desktop/spring';
import type { Shape } from '../home-content';
import { across, pack, type Room, type Tile } from '../home-layout';
import { contentOf, fitTiles, roomOf, tall, tilesOf } from '../home-room';
import type { Frames } from './frames';

export type Figure = ReturnType<typeof createFigure>;
type Spot = { x: number; y: number; scale?: number };

const make = (className: string, tag = 'div') => Object.assign(document.createElement(tag), { className });
const corner = () => {
  const button = make('home-corner', 'button') as HTMLButtonElement;
  button.type = 'button';
  button.tabIndex = -1;
  button.setAttribute('aria-hidden', 'true');
  button.innerHTML = '<svg viewBox="0 0 44 44"><path d="M34.5 16A24 24 0 0 1 16 34.5"/></svg>';
  return button;
};

function createFigure(id: string, element: HTMLElement) {
  const spring = () => new Spring(0, 420, 33);
  const pull = () => new Spring(0, 420, 33);
  return {
    id,
    element,
    corner: element.appendChild(corner()),
    x: spring(),
    y: spring(),
    w: spring(),
    h: spring(),
    /** In hundredths, so a spring at rest is not a visible step. */
    lift: new Spring(100, 620, 30),
    pullX: pull(),
    pullY: pull(),
    skin: null as HTMLElement | null,
    fading: 0,
    drawn: '',
  };
}
const springsOf = ({ x, y, w, h, lift, pullX, pullY }: Figure) => [x, y, w, h, lift, pullX, pullY];

/** Moves the tiles of Home. React draws what is in them, this only decides where they are. */
export function createHomeStage(grid: HTMLElement, columns: number, frames: Frames) {
  const scroller = grid.closest('.page-window-body') ?? pageScroller();
  const figures = new Map<string, Figure>();
  const leaving = new Set<Figure>();
  const births = new Map<string, Spot>();
  const slot = grid.appendChild(make('home-slot'));
  const slotSprings = Array.from({ length: 4 }, () => new Spring(0, 520, 40));
  const zoom = new Spring(100, 230, 29);
  let shape: (id: string) => Shape = () => ({ size: 'small', card: undefined });
  const heights = new Map<string, number>();
  let room: Room = roomOf(grid, columns, shape);
  let tiles: Tile[] = [];
  let height = 0;
  let anchor: { at: number; line: number } | null = null;
  let held: string | undefined;

  const scale = () => zoom.value / 100;
  // Measuring makes the browser lay out the page, which is too much for every step of a tile that is carried.
  const measure = () => {
    if (held === undefined) heights.clear();
    room = roomOf(grid, columns, shape, heights);
    return room;
  };

  /** New content fades in on a surface that grows by itself. */
  const giveSkin = (figure: Figure) => {
    if (figure.skin) return;
    figure.skin = make('home-skin');
    figure.element.prepend(figure.skin);
    figure.element.classList.add('home-morph');
  };
  const calm = (figure: Figure) => {
    figure.skin?.remove();
    figure.skin = null;
    figure.element.classList.remove('home-morph');
  };
  const fade = (element: HTMLElement, from: number, to: number, duration: number, delay = 0) =>
    prefersReducedMotion() || !element.animate
      ? Promise.resolve()
      : element.animate([{ opacity: from }, { opacity: to }], { duration, delay, easing: 'ease-out', fill: 'both' }).finished.then(
          (animation) => animation.cancel(),
          () => undefined,
        );

  const drawFigure = (figure: Figure) => {
    const { element, x, y, w, h, lift, pullX, pullY } = figure;
    const drawn = springsOf(figure)
      .map(({ value }) => value)
      .join();
    if (drawn === figure.drawn) return;
    figure.drawn = drawn;
    const { style } = element;
    style.left = '0px';
    style.top = '0px';
    style.translate = `${x.value}px ${y.value}px`;
    style.width = `${Math.max(20, w.value + pullX.value)}px`;
    style.height = `${Math.max(20, h.value + pullY.value)}px`;
    style.scale = lift.value === 100 ? '' : String(lift.value / 100);
  };
  const draw = () => {
    for (const figure of [...figures.values(), ...leaving]) {
      const { w, h, pullX, pullY } = figure;
      if (figure.skin && figure.id !== held && !figure.fading && w.value === w.target && h.value === h.target && !pullX.value && !pullY.value)
        calm(figure);
      drawFigure(figure);
    }
    const [x, y, w, h] = slotSprings.map(({ value }) => value);
    slot.style.translate = `${x}px ${y}px`;
    slot.style.width = `${w}px`;
    slot.style.height = `${h}px`;
    const at = scale();
    grid.style.transform = at === 1 ? '' : `scale(${at})`;
    grid.style.height = `${height}px`;
    grid.style.marginBottom = at === 1 ? '' : `${(at - 1) * height}px`;
    if (!anchor) return;
    scroller.scrollTop += grid.getBoundingClientRect().top - (anchor.line - anchor.at * at);
    if (zoom.value === zoom.target) anchor = null;
  };
  const remove = frames.add({ springs: () => [zoom, ...slotSprings, ...[...figures.values(), ...leaving].flatMap(springsOf)], draw });

  /** Takes over the tiles that React has drawn since. */
  const adopt = () => {
    const elements = tilesOf(grid);
    for (const [id, figure] of figures) if (elements.get(id) !== figure.element) figures.delete(id);
    for (const [id, element] of elements) if (!figures.has(id)) figures.set(id, createFigure(id, element));
  };

  const show = (next: readonly Tile[], { loose = false, instant = false }: { loose?: boolean; instant?: boolean } = {}) => {
    const fresh = [...tilesOf(grid).keys()].filter((id) => !figures.has(id));
    adopt();
    measure();
    fitTiles(grid, room, next);
    measure();
    tiles = loose ? [...next] : pack(room, next);
    fitTiles(grid, room, tiles);
    height = tall(room, tiles);
    for (const tile of tiles) {
      const figure = figures.get(tile.id);
      if (!figure) continue;
      const { x, y, w, h, lift, element } = figure;
      figure.drawn = '';
      w.target = across(room, tile.x, room.span(tile));
      h.target = room.high(tile);
      if (held !== tile.id) {
        x.target = room.left[tile.x] ?? 0;
        y.target = tile.y;
      }
      if (instant || fresh.includes(tile.id)) for (const spring of [x, y, w, h]) spring.snap();
      const birth = births.get(tile.id);
      if (birth || (fresh.includes(tile.id) && !instant)) {
        if (birth) {
          x.value = birth.x;
          y.value = birth.y;
        }
        lift.value = birth?.scale ?? 86;
        lift.target = 100;
        void fade(element, 0, 1, birth ? 0 : 160);
        births.delete(tile.id);
      }
    }
    if (instant) draw();
    frames.wake();
    return tiles;
  };

  /** Something in a tile needs another height than before. */
  const refresh = () => {
    const { unit } = room;
    measure();
    const wider = Math.abs(unit - room.unit) > 0.01;
    if (wider || tiles.some((tile) => Math.abs((figures.get(tile.id)?.h.target ?? 0) - room.high(tile)) > 0.5)) show(tiles, { instant: wider });
  };

  return {
    refresh,
    grid,
    columns,
    scroller,
    figures,
    zoom,
    slot,
    get tiles() {
      return tiles;
    },
    get room() {
      return room;
    },
    scale,
    measure,
    show,
    setShape(next: typeof shape) {
      shape = next;
      measure();
    },
    /** The tile somebody holds. It follows the hand, not its place. */
    hold(id: string | undefined) {
      held = id;
      if (id === undefined) return void frames.rest(() => held === undefined && grid.style.removeProperty('z-index'));
      // A smaller Home is a layer of its own, and what is carried out of the drawer must not slide below it.
      if (scale() !== 1) grid.style.zIndex = '14';
      const figure = figures.get(id);
      if (figure) figure.lift.target = 103.5;
    },
    birth: (id: string, spot: Spot) => births.set(id, spot),
    giveSkin,
    /** Copies what is about to change or go, and lets the copy fade behind the new one. */
    before(ids: Iterable<string>, gone: Iterable<string>) {
      if (prefersReducedMotion()) return () => undefined;
      const copies: (() => void)[] = [];
      for (const id of gone) {
        const figure = figures.get(id);
        if (!figure) continue;
        const element = figure.element.cloneNode(true) as HTMLElement;
        element.removeAttribute('data-home-tile');
        element.inert = true;
        for (const node of element.querySelectorAll('[id]')) node.removeAttribute('id');
        copies.push(() => {
          grid.append(element);
          const ghost = { ...figure, id: '', element, skin: null };
          ghost.lift.target = 82;
          leaving.add(ghost);
          void fade(element, 1, 0, 170).then(() => {
            leaving.delete(ghost);
            element.remove();
          });
        });
      }
      for (const id of ids) {
        const figure = figures.get(id);
        const content = figure && contentOf(figure.element);
        if (!figure || !content) continue;
        const old = content.cloneNode(true) as HTMLElement;
        old.classList.add('home-old');
        old.inert = true;
        for (const node of old.querySelectorAll('[id]')) node.removeAttribute('id');
        copies.push(() => {
          giveSkin(figure);
          figure.element.querySelector('.home-old')?.remove();
          figure.skin?.after(old);
          figure.fading += 1;
          const now = contentOf(figure.element);
          if (now) void fade(now, 0, 1, 220, 60);
          void fade(old, 1, 0, 130).then(() => {
            old.remove();
            figure.fading -= 1;
            frames.wake();
          });
        });
      }
      return () => {
        for (const copy of copies) copy();
      };
    },
    slotAt(tile: Tile | null | undefined, now = false) {
      slot.toggleAttribute('data-on', Boolean(tile));
      if (!tile) return;
      const values = [room.left[tile.x] ?? 0, tile.y, across(room, tile.x, room.span(tile)), room.high(tile)];
      for (const [at, spring] of slotSprings.entries()) {
        spring.target = values[at] ?? 0;
        if (now) spring.snap();
      }
      frames.wake();
    },
    /** Home gets smaller beside the drawer. The part that was being read stays where it is. */
    zoomTo(value: number, line: number) {
      const { top } = grid.getBoundingClientRect();
      anchor = top < line ? { at: (line - top) / scale(), line } : null;
      zoom.target = value * 100;
      frames.wake();
    },
    toGrid(x: number, y: number): [number, number] {
      const box = grid.getBoundingClientRect();
      return [(x - box.left) / scale(), (y - box.top) / scale()];
    },
    /** Where a tile is on the screen, as it is drawn now. */
    boxOf(id: string) {
      const figure = figures.get(id);
      if (!figure) return undefined;
      const box = grid.getBoundingClientRect();
      const at = scale();
      return {
        left: box.left + figure.x.value * at,
        top: box.top + figure.y.value * at,
        width: figure.w.value * at,
        height: figure.h.value * at,
      };
    },
    dispose() {
      remove();
      slot.remove();
      for (const figure of leaving) figure.element.remove();
      for (const figure of figures.values()) {
        calm(figure);
        figure.corner.remove();
        figure.element.querySelector('.home-old')?.remove();
        for (const name of ['translate', 'scale']) figure.element.style.removeProperty(name);
      }
      for (const name of ['transform', 'margin-bottom', 'z-index']) grid.style.removeProperty(name);
    },
  };
}
export type HomeStage = ReturnType<typeof createHomeStage>;
