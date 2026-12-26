import { type RefObject, useLayoutEffect, useRef, useState } from 'react';
import { useDesktopWindows } from '@/desktop/window-viewport';
import type { HomeView } from '@/desktop/workspace-layout';
import { type Shape, spanOf } from './home-content';
import { across, columnsOf, pack, type Room, type Tile } from './home-layout';

export const tilesOf = (grid: HTMLElement) =>
  new Map([...grid.querySelectorAll<HTMLElement>('[data-home-tile]')].map((element) => [element.dataset.homeTile ?? '', element]));
export const contentOf = (tile: HTMLElement) => tile.querySelector<HTMLElement>(':scope > .workspace-widget-content:not(.home-old)');
const pixels = (value: string) => Number.parseFloat(value) || 0;

/** The columns of Home on this screen, in pixels that no transform changes. Heights in `known` are not measured again. */
export function roomOf(grid: HTMLElement, columns: number, shape: (id: string) => Shape, known = new Map<string, number>()): Room {
  const style = getComputedStyle(grid);
  const rem = pixels(getComputedStyle(document.documentElement).fontSize) || 16;
  const side = Math.max(20 * rem, Math.min(window.innerWidth * 0.3, 27 * rem));
  const base = columnsOf(pixels(style.width) || grid.clientWidth, columns, pixels(style.rowGap), side);
  const elements = tilesOf(grid);
  const span = (tile: Pick<Tile, 'id' | 'w'>) => Math.min(columns, tile.w ?? spanOf(shape(tile.id), columns));
  const high = (tile: Pick<Tile, 'id' | 'x' | 'w'>) => {
    const w = span(tile);
    const width = across(base, Math.max(0, Math.min(tile.x, columns - w)), w);
    const { size, card } = shape(tile.id);
    const key = `${tile.id} ${size} ${width.toFixed(1)}`;
    const before = known.get(key);
    if (before !== undefined) return before;
    const element = elements.get(tile.id);
    const content = element && contentOf(element);
    const square = size === 'large' ? 2 * base.unit + base.gap : base.unit;
    // A size that is not drawn yet cannot be measured.
    if (!content || element.dataset.homeSize !== size) return square;
    const { width: own } = content.style;
    if (Math.abs(pixels(own) - width) > 0.05) content.style.width = `${width}px`;
    const height = pixels(getComputedStyle(content).height);
    if (content.style.width !== own) content.style.width = own;
    // Text that is larger than usual can need more than a square.
    const result = card ? height : Math.max(square, height);
    known.set(key, result);
    return result;
  };
  return { ...base, span, high };
}
export const tall = (room: Room, tiles: readonly Tile[]) => Math.max(0, ...tiles.map((tile) => tile.y + room.high(tile)));

/** Widths and the sides of the squares come first, because heights follow from them. */
export function fitTiles(grid: HTMLElement, room: Room, tiles: readonly Tile[]) {
  const elements = tilesOf(grid);
  for (const tile of tiles) {
    const element = elements.get(tile.id);
    const content = element && contentOf(element);
    if (!content) continue;
    const width = `${across(room, Math.max(0, tile.x), room.span(tile))}px`;
    element.style.setProperty('--orbis-tile', `${room.unit}px`);
    element.style.setProperty('--tile-gap', `${room.gap}px`);
    if (content.style.width !== width) content.style.width = width;
  }
}

const placed = ['left', 'top', 'width', 'height', '--orbis-tile', '--tile-gap'];
/** Puts the saved tiles of Home where they belong. Without tiles the page lays itself out. */
export function useHomePlaces(ref: RefObject<HTMLElement | null>, columns: number, tiles: readonly Tile[] | undefined, shape: (id: string) => Shape) {
  const place = useRef<() => void>(() => undefined);
  useLayoutEffect(() => {
    const grid = ref.current;
    if (!grid || !tiles) return;
    place.current = () => {
      const measured = roomOf(grid, columns, shape);
      const rough = pack({ ...measured, high: () => measured.unit }, tiles);
      fitTiles(grid, measured, rough);
      const room = roomOf(grid, columns, shape);
      const done = pack(room, tiles);
      const elements = tilesOf(grid);
      for (const tile of done) {
        const style = elements.get(tile.id)?.style;
        if (!style) continue;
        style.left = `${room.left[tile.x] ?? 0}px`;
        style.top = `${tile.y}px`;
        style.width = `${across(room, tile.x, room.span(tile))}px`;
        style.height = `${room.high(tile)}px`;
      }
      fitTiles(grid, room, done);
      grid.style.height = `${tall(room, done)}px`;
    };
    place.current();
  });
  const names = tiles?.map(({ id }) => id).join(' ');
  useLayoutEffect(() => {
    if (ref.current && names !== undefined) return watchTiles(ref.current, () => place.current());
  }, [ref, names]);
}
/** Says when the grid or something in a tile needs other room than before. */
export function watchTiles(grid: HTMLElement, changed: () => void) {
  if (typeof ResizeObserver === 'undefined') return undefined;
  const watch = new ResizeObserver(changed);
  watch.observe(grid);
  for (const element of tilesOf(grid).values()) {
    const content = contentOf(element);
    if (content) watch.observe(content);
  }
  return () => watch.disconnect();
}
/** Leaves nothing of a placed Home behind when it lays itself out again. */
export function forgetPlaces(grid: HTMLElement) {
  grid.style.removeProperty('height');
  for (const element of tilesOf(grid).values()) {
    for (const name of placed) element.style.removeProperty(name);
    contentOf(element)?.style.removeProperty('width');
  }
}

/** The tiles in the places where they stand on the screen. `placed` are those that the layout put there. */
export function tilesOnScreen(grid: HTMLElement, columns: number, shape: (id: string) => Shape, placed: readonly Tile[] | undefined): Tile[] {
  const room = roomOf(grid, columns, shape);
  if (placed) return pack(room, placed);
  const { left, widths } = room;
  const origin = grid.getBoundingClientRect();
  const nearest = (values: number[], wanted: number) =>
    values.reduce((best, value, at) => (Math.abs(value - wanted) < Math.abs((values[best] ?? 0) - wanted) ? at : best), 0);
  return [...tilesOf(grid)].map(([id, element]) => {
    // A tile that still comes in is not where it will be.
    for (const animation of element.getAnimations?.() ?? []) animation.finish();
    const box = element.getBoundingClientRect();
    const x = nearest(left, box.left - origin.left);
    const spans = widths.slice(x).map((_, more) => across({ left, widths }, x, more + 1));
    const w = nearest(spans, box.width) + 1;
    return { id, x, y: box.top - origin.top, ...(w !== spanOf(shape(id), columns) && { w }) };
  });
}

/** Two columns stand beside the page when there is room for them. On anything smaller the width decides. */
export function useHomeView(ref: RefObject<HTMLElement | null>): { view: HomeView; width: number } {
  const wide = useDesktopWindows();
  const [width, setWidth] = useState(() => document.documentElement.clientWidth);
  useLayoutEffect(() => {
    const grid = ref.current;
    if (!grid) return;
    const measure = () => setWidth(grid.clientWidth || document.documentElement.clientWidth);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const watch = new ResizeObserver(measure);
    watch.observe(grid);
    return () => watch.disconnect();
  }, [ref]);
  return { view: wide ? 'wide' : width < 600 ? 'phone' : 'middle', width };
}
