import { describe, expect, it } from 'vitest';
import { defaultDesktopPreferences } from '@/desktop/preferences';
import { homeItems, plainTiles, savedHome, shapeIn, spanOf, viewTiles } from './home-content';
import { closeRow, columnsOf, nearestTop, pack, readingOrder, type Room, resized, settle, type Tile } from './home-layout';

type Sizes = Record<string, [w: number, h: number]>;
const roomWith = (sizes: Sizes, columns = 4): Room => ({
  ...columnsOf(columns * 100 + (columns - 1) * 10, columns, 10),
  span: ({ id, w }) => Math.min(columns, w ?? sizes[id]?.[0] ?? 1),
  high: ({ id }) => sizes[id]?.[1] ?? 100,
});
const tile = (id: string, x: number, y: number): Tile => ({ id, x, y });
const at = (tiles: readonly Tile[]) => Object.fromEntries(tiles.map(({ id, x, y }) => [id, [x, y]]));

it('gives the two columns beside the page a width of their own', () => {
  const { left, widths, unit } = columnsOf(1380, 6, 18, 432);
  expect(widths).toEqual([219, 219, 219, 219, 207, 207]);
  expect(unit).toBe(219);
  expect((left[5] ?? 0) + (widths[5] ?? 0)).toBe(1380);
});

it('lets tiles fall up and finds the highest place for one without a column', () => {
  const room = roomWith({ wide: [2, 100] });
  const tiles = pack(room, [tile('a', 0, 500), tile('wide', 1, 700), tile('new', -1, 900)]);
  expect(at(tiles)).toEqual({ a: [0, 0], wide: [1, 0], new: [3, 0] });
  expect(at(pack(room, [tile('wide', 9, 0)]))).toEqual({ wide: [2, 0] });
});

it('swaps two tiles of the same size', () => {
  const room = roomWith({});
  const from = pack(room, [tile('a', 0, 0), tile('b', 1, 0), tile('c', 2, 0)]);
  const [a] = from;
  expect(a && at(settle(room, from, a, { x: 2, y: 0 }, a))).toEqual({ c: [0, 0], b: [1, 0], a: [2, 0] });
});

it('moves what is in the way to a free place in its row, and down when there is none', () => {
  const room = roomWith({ big: [2, 210] });
  const from = pack(room, [tile('a', 0, 0), tile('b', 1, 0)]);
  expect(at(settle(room, from, tile('big', 0, 0), { x: 0, y: 0 }))).toEqual({ big: [0, 0], a: [2, 0], b: [3, 0] });
  const full = pack(
    room,
    ['a', 'b', 'c', 'd'].map((id, x) => tile(id, x, 0)),
  );
  const next = at(settle(room, full, tile('big', 1, 0), { x: 1, y: 0 }));
  expect(next.big).toEqual([1, 0]);
  expect([next.a, next.d]).toEqual([
    [0, 0],
    [3, 0],
  ]);
  expect([next.b?.[1], next.c?.[1]].every((y) => (y ?? 0) >= 110)).toBe(true);
});

it('never lets tiles overlap or leaves a gap above one', () => {
  let seed = 7;
  const random = (below: number) => {
    seed = (seed * 16807) % 2147483647;
    return seed % below;
  };
  const sizes: Sizes = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`t${i}`, [1 + random(3), 80 + random(4) * 60]]));
  const room = roomWith(sizes);
  let tiles = pack(
    room,
    Object.keys(sizes).map((id, y) => tile(id, -1, y)),
  );
  for (let round = 0; round < 300; round++) {
    const moved = tiles[random(tiles.length)];
    if (!moved) continue;
    const x = random(4 - room.span(moved) + 1);
    tiles = settle(room, tiles, moved, { x, y: nearestTop(room, tiles, moved, x, random(1200), moved) }, moved);
    expect(tiles).toHaveLength(12);
    expect(at(tiles)).toEqual(at(pack(room, tiles)));
    for (const a of tiles)
      for (const b of tiles)
        if (a !== b && a.x < b.x + room.span(b) && b.x < a.x + room.span(a))
          expect(a.y >= b.y + room.high(b) || b.y >= a.y + room.high(a)).toBe(true);
  }
});

it('closes the row behind a tile that goes or gets smaller', () => {
  const sizes: Sizes = { a: [2, 100] };
  const room = roomWith(sizes);
  const from = pack(room, [tile('a', 0, 0), tile('b', 2, 0), tile('c', 3, 0)]);
  expect(at(closeRow(room, from.slice(1), { x: 0, w: 2, y: 0, h: 100 }))).toEqual({ b: [0, 0], c: [1, 0] });
  sizes.a = [1, 100];
  const [a] = from;
  expect(a && at(resized(room, from, a, { x: 0, w: 2, y: 0, h: 100 }))).toEqual({ a: [0, 0], b: [1, 0], c: [2, 0] });
});

const { workspace } = defaultDesktopPreferences;
const widgets = [
  { key: 'aaaaaaaa', widget: 'clock', size: 'small' as const },
  { key: 'bbbbbbbb', widget: 'disks', size: 'large' as const },
];

it('stores a changed Home so that an older Orbis shows it in the same order', () => {
  const tiles = [tile('storage', 0, 0), tile('w:bbbbbbbb', 2, 0), tile('activity', 4, 0), tile('applications', 0, 400), tile('w:aaaaaaaa', 2, 500)];
  const saved = savedHome({ workspace, widgets, tiles, toolbar: undefined }, 'wide', 6, undefined);
  expect(saved.workspace.order).toEqual(['storage', 'activity', 'applications', 'attention']);
  expect(saved.workspace.hidden).toEqual(['attention']);
  expect(homeItems(saved.workspace, saved.places)).toEqual(readingOrder(tiles));
  expect(saved.workspace.grid?.wide).toEqual({
    columns: 6,
    tiles: readingOrder(tiles).map((id) => ({ id, x: tiles.find((one) => one.id === id)?.x })),
  });
});

it('leaves the desktop as it is when the phone is arranged, except for what is gone', () => {
  const wide = {
    columns: 6,
    tiles: [
      { id: 'applications', x: 0 },
      { id: 'w:aaaaaaaa', x: 4 },
    ],
  };
  const before = { ...workspace, grid: { version: 1 as const, wide, only: { aaaaaaaa: 'x', bbbbbbbb: 'Media' } } };
  const tiles = [tile('w:bbbbbbbb', 0, 0), tile('applications', 0, 100)];
  const draft = { workspace: before, widgets: widgets.slice(1), tiles, toolbar: undefined };
  const saved = savedHome(draft, 'phone', 2, ['applications', 'w:aaaaaaaa', 'w:bbbbbbbb']);
  expect(saved.workspace.order).toEqual(workspace.order);
  expect(saved.workspace.grid?.wide?.tiles).toEqual([{ id: 'applications', x: 0 }]);
  expect(saved.workspace.grid?.phone?.tiles.map(({ id }) => id)).toEqual(['w:bbbbbbbb', 'applications']);
  expect(saved.workspace.grid?.only).toEqual({ bbbbbbbb: 'Media' });
  expect(saved.places.order).toEqual(['applications', 'w:bbbbbbbb']);
});

it('places what was added elsewhere, drops what is gone and flows into another number of columns', () => {
  const view = {
    columns: 4,
    tiles: [
      { id: 'gone', x: 0 },
      { id: 'a', x: 3 },
    ],
  };
  expect(viewTiles(view, 4, ['a', 'new'])).toEqual([
    { id: 'a', x: 3, y: 0 },
    { id: 'new', x: -1, y: 1 },
  ]);
  expect(viewTiles(view, 3, ['a'])).toEqual([{ id: 'a', x: -1, y: 0 }]);
});

it('shows apps as names on a phone, also when they are small on the desktop', () => {
  const small = { widgets, workspace: { ...workspace, grid: { version: 1 as const, small: ['applications' as const, 'storage' as const] } } };
  expect(shapeIn(small, 6)('applications').size).toBe('medium');
  expect(shapeIn(small, 2)('applications').size).toBe('large');
  expect(shapeIn(small, 2)('storage').size).toBe('medium');
  expect(shapeIn(small, 6)('w:bbbbbbbb')).toEqual({ size: 'large', card: undefined });
});

describe('a Home with widgets that nobody has arranged', () => {
  const ai = { key: 'cccccccc', widget: 'ai-usage', size: 'medium' as const };
  const home = { workspace, widgets: [ai, ...widgets] };
  const items = ['applications', 'w:cccccccc', 'storage', 'w:aaaaaaaa', 'w:bbbbbbbb', 'attention', 'activity'];
  const high: Record<string, number> = { applications: 300, storage: 450, activity: 900, attention: 300, 'w:cccccccc': 230, 'w:bbbbbbbb': 478 };
  const lay = (columns: number, wide: boolean) => {
    const shape = shapeIn(home, columns);
    const room: Room = {
      ...columnsOf(1380, columns, 18, 432),
      span: ({ id, w }) => Math.min(columns, w ?? spanOf(shape(id), columns)),
      high: ({ id }) => high[id] ?? 230,
    };
    const tiles = pack(room, plainTiles(items, columns, wide, shape));
    return { room, tiles, spans: Object.fromEntries(tiles.map((one) => [one.id, room.span(one)])) };
  };

  it('fills the space below a widget beside a taller card', () => {
    const { tiles, spans } = lay(6, true);
    expect(at(tiles)).toEqual({
      applications: [0, 0],
      activity: [4, 0],
      'w:cccccccc': [0, 318],
      storage: [2, 318],
      'w:aaaaaaaa': [0, 566],
      'w:bbbbbbbb': [2, 786],
      attention: [0, 814],
    });
    expect(spans).toMatchObject({ applications: 4, storage: 2, attention: 2, activity: 2, 'w:cccccccc': 2, 'w:aaaaaaaa': 1 });
  });

  it.each([4, 3, 2])('keeps the order and the full width of cards on %i columns', (columns) => {
    const { tiles, spans } = lay(columns, false);
    expect(readingOrder(tiles).filter((id) => !id.startsWith('w:'))).toEqual(['applications', 'storage', 'attention', 'activity']);
    expect(readingOrder(tiles)).toHaveLength(items.length);
    for (const card of ['applications', 'storage', 'attention', 'activity']) expect(spans[card]).toBe(columns);
    expect(spans['w:cccccccc']).toBe(2);
    const [below] = tiles.filter(({ id }) => id === 'storage');
    expect(below?.y).toBe(300 + 18 + 230 + 18);
  });
});
