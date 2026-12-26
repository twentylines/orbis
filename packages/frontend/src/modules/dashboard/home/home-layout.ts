import type { SavedTile } from '@/desktop/workspace-layout';

/** A tile and its place. `w` is there for a card that is wider than its size, as cards of older layouts can be. */
export type Tile = SavedTile & { y: number };
export type Room = {
  columns: number;
  gap: number;
  /** The side of the smallest tile. */
  unit: number;
  left: number[];
  widths: number[];
  span: (tile: SavedTile) => number;
  high: (tile: SavedTile) => number;
};

/** Beside the four columns of the page stand two of their own when there is room for them. */
export function columnsOf(width: number, columns: number, gap: number, side = 0): Pick<Room, 'columns' | 'gap' | 'unit' | 'left' | 'widths'> {
  const equal = (room: number, count: number): number[] => Array(count).fill((room - (count - 1) * gap) / count);
  const widths = columns === 6 ? [...equal(width - side - gap, 4), ...equal(side, 2)] : equal(width, columns);
  const left: number[] = [];
  for (const [at] of widths.entries()) left.push(at ? (left[at - 1] ?? 0) + (widths[at - 1] ?? 0) + gap : 0);
  return { columns, gap, unit: widths[0] ?? width, left, widths };
}
export const across = ({ left, widths }: Pick<Room, 'left' | 'widths'>, x: number, w: number) =>
  (left[x + w - 1] ?? 0) + (widths[x + w - 1] ?? 0) - (left[x] ?? 0);

const bounded = (value: number, high: number) => Math.max(0, Math.min(high, value));
const read = (a: Tile, b: Tile) => a.y - b.y || a.x - b.x;

/** Everything falls up until it meets something, so there is never a gap above a tile. One without a column takes the highest place of the page that leaves the least empty. */
export function pack(room: Room, tiles: readonly Tile[]): Tile[] {
  const sky: number[] = Array(room.columns).fill(0);
  const page = room.columns === 6 ? 4 : room.columns;
  return [...tiles].sort(read).map((tile) => {
    const w = room.span(tile);
    const top = (at: number) => Math.max(...sky.slice(at, at + w));
    let x = bounded(tile.x, room.columns - w);
    if (tile.x < 0) {
      const lost = (at: number) => sky.slice(at, at + w).reduce((sum, low) => sum + top(at) - low, 0);
      for (let at = 1; at <= page - w; at++) if ((top(at) - top(x) || lost(at) - lost(x)) < 0) x = at;
    }
    const y = top(x);
    const placed = { ...tile, x, y };
    sky.fill(y + room.high(placed) + room.gap, x, x + w);
    return placed;
  });
}

type Box = { x: number; w: number; y: number; h: number };
const boxOf = (room: Room, tile: Tile): Box => ({ x: tile.x, w: room.span(tile), y: tile.y, h: room.high(tile) });
const meet = (a: Box, b: Box) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h - 1 && b.y < a.y + a.h - 1;

/** The first of these heights where the tile meets nothing, as near to its column as possible. */
export function freeSpot(room: Room, tiles: readonly Tile[], tile: Tile, rows: readonly number[]) {
  const w = room.span(tile);
  const columns = Array.from({ length: room.columns - w + 1 }, (_, x) => x).sort((a, b) => Math.abs(a - tile.x) - Math.abs(b - tile.x));
  const others = tiles.filter(({ id }) => id !== tile.id).map((other) => boxOf(room, other));
  for (const y of rows)
    for (const x of columns) {
      const box = boxOf(room, { ...tile, x, y });
      if (!others.some((other) => meet(box, other))) return { x, y };
    }
  return null;
}

const far = 60;
/** The tile goes to its new place. What stood there takes the old place, a free one in its row, or moves down. */
export function settle(room: Room, from: readonly Tile[], tile: Tile, to: { x: number; y: number }, old?: { x: number; y: number }): Tile[] {
  const w = room.span(tile);
  const moved: Tile = { ...tile, x: bounded(to.x, room.columns - w), y: to.y };
  const here = boxOf(room, moved);
  const others = from.filter(({ id }) => id !== tile.id).map((other) => ({ ...other }));
  let met = others.filter((other) => meet(here, boxOf(room, other)));
  const touched = new Set(met.map(({ id }) => id));
  if (met.length && old) {
    const inside = met.every((other) => other.x >= moved.x && other.x + room.span(other) <= moved.x + w);
    const sameRow = meet(here, { ...here, ...old });
    const by = Math.sign(moved.x - old.x) * w;
    if (inside && !sameRow) {
      for (const other of met) {
        other.x += old.x - moved.x;
        other.y += old.y - moved.y;
      }
      met = [];
    } else if (sameRow && by) {
      const rest = others.filter(({ id }) => !touched.has(id)).map((other) => boxOf(room, other));
      const fits = met.every((other) => {
        const box = { ...boxOf(room, other), x: other.x - by };
        return box.x >= 0 && box.x + box.w <= room.columns && !meet(box, here) && !rest.some((one) => meet(box, one));
      });
      if (fits) {
        for (const other of met) other.x -= by;
        met = [];
      }
    }
  }
  for (const other of met) Object.assign(other, freeSpot(room, [...others, moved], other, [other.y]));
  let done = pack(room, [...others, { ...moved, y: moved.y - 0.5 }]);
  for (const other of [...done]) {
    const was = from.find(({ id }) => id === other.id);
    const now = done.find(({ id }) => id === other.id);
    if (!was || !now || other.id === tile.id || now.y < was.y + far) continue;
    const rows = [...new Set(done.flatMap((one) => [one.y, one.y + room.high(one) + room.gap]))].filter((y) => y < now.y - far).sort((a, b) => a - b);
    const free = freeSpot(room, done, now, rows);
    // Only what was pushed away looks for another place, or what finds one clearly nearer.
    if (free && (touched.has(now.id) || Math.abs(free.y - was.y) < 0.75 * (now.y - was.y)))
      done = pack(
        room,
        done.map((one) => (one.id === now.id ? { ...one, ...free } : one)),
      );
  }
  return done;
}

/** Neighbours of the same height move over when a place in their row becomes free. */
export function closeRow(room: Room, tiles: readonly Tile[], freed: Box): Tile[] {
  const packed = pack(room, tiles);
  if (packed.some((tile) => meet(freed, boxOf(room, tile)))) return packed;
  for (let at = freed.x + freed.w; ; ) {
    const next = packed.find((tile) => tile.x === at && Math.abs(tile.y - freed.y) < 1 && Math.abs(room.high(tile) - freed.h) < 1);
    if (!next) return pack(room, packed);
    next.x -= freed.w;
    at += room.span(next);
  }
}

/** The place in a column that a tile held at this height means. */
export function nearestTop(room: Room, tiles: readonly Tile[], tile: Tile, x: number, y: number, old?: { y: number }) {
  const w = room.span(tile);
  const tops = [0, ...(old ? [old.y] : [])];
  for (const other of tiles)
    if (other.id !== tile.id && other.x < x + w && x < other.x + room.span(other)) tops.push(other.y, other.y + room.high(other) + room.gap);
  return tops.reduce((best, top) => (Math.abs(top - y) < Math.abs(best - y) ? top : best));
}

/** Another size takes effect where the tile stands. What it frees is closed. */
export function resized(room: Room, tiles: readonly Tile[], tile: Tile, before: Box): Tile[] {
  const w = room.span(tile);
  const x = Math.min(tile.x, room.columns - w);
  const next = settle(room, tiles, tile, { x, y: tile.y });
  return w < before.w ? closeRow(room, next, { x: x + w, w: before.w - w, y: before.y, h: before.h }) : next;
}

/** Saved tiles that are still there, and behind them what was added since. */
export function arranged(saved: readonly SavedTile[], ids: readonly string[]): Tile[] {
  const known = saved.filter(({ id }) => ids.includes(id));
  const added = ids.filter((id) => !known.some((tile) => tile.id === id)).map((id): SavedTile => ({ id, x: -1 }));
  return [...known, ...added].map((tile, y) => ({ ...tile, y }));
}
export const savedTiles = (tiles: readonly Tile[]): SavedTile[] => [...tiles].sort(read).map(({ id, x, w }) => ({ id, x, ...(w && { w }) }));

/** The order the tiles are read in, for a phone and for older versions of Orbis. */
export const readingOrder = (tiles: readonly Tile[]) => [...tiles].sort((a, b) => Math.round((a.y - b.y) / 8) || a.x - b.x).map(({ id }) => id);
