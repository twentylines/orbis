import { clamp, mix, rubber } from './spring';

export const dockGap = 10;
export const dockTile = 40;
export const dockRow = 44;
export const dockHeight = { open: 60, compact: 52 } as const;
export const dockInset = { open: 6, compact: 5 } as const;
const smallestCell = 40;
/** The button on the tile of the open page. */
export const dockAction = { size: 34, room: 42, smallestCell: 36 } as const;
const widestCell = 76;
const px = (value: number) => value.toFixed(2);

// Only the current page is named while the rest keep a comfortable target.
export function dockCells(count: number, available: number, named: number, smallest = smallestCell) {
  const rest = (available - named) / Math.max(1, count - 1);
  return rest >= smallest
    ? { named: true, current: named, rest: Math.min(widestCell, rest) }
    : { named: false, current: Math.min(widestCell, available / Math.max(1, count)), rest: Math.min(widestCell, available / Math.max(1, count)) };
}

export const dockStarts = (widths: readonly number[], gap: number) => {
  let cursor = 0;
  return widths.map((width) => {
    const start = cursor;
    cursor += width + gap;
    return start;
  });
};

// One row while every name has room, then rows as full as they can be. More
// than fits above the bar scrolls inside it.
export function dockSheet(count: number, width: number, room = Number.POSITIVE_INFINITY) {
  if (!count) return { columns: 1, height: 0, scrolls: false };
  const columns = Math.min(count, width >= 264 ? 3 : 2);
  const whole = Math.ceil(count / columns) * dockRow + 14;
  const height = Math.min(whole, Math.max(dockRow + 14, Math.floor(room)));
  return { columns, height, scrolls: height < whole };
}

// Scroll progress runs clockwise from the top of the compact bar.
export function dockTrack(width: number, height: number, radius: number) {
  const inset = 1.5;
  const right = width - inset;
  const bottom = height - inset;
  const r = Math.max(0, Math.min(radius, height / 2) - inset);
  const arc = `A${px(r)} ${px(r)} 0 0 1`;
  return `M${px(width / 2)} ${inset}L${px(right - r)} ${inset}${arc} ${px(right)} ${px(inset + r)}L${px(right)} ${px(bottom - r)}${arc} ${px(right - r)} ${px(bottom)}L${px(inset + r)} ${px(bottom)}${arc} ${inset} ${px(bottom - r)}L${inset} ${px(inset + r)}${arc} ${px(inset + r)} ${inset}Z`;
}

// The bar has less room below, where the screen ends.
export const dockRise = (distance: number) => rubber(distance, distance < 0 ? 20 : 9);

// The pulled edge travels the whole way and the far edge lags behind it.
export function dockStretch(rise: number) {
  const grow = (Math.sqrt(rise * rise + 4) - 2) * 0.6;
  return { grow, shift: rise * 0.7 };
}

export function dockTray(count: number, compact: boolean, available: number) {
  if (!count) return { width: 0, step: 0, tile: dockTile, inset: 0 };
  const height = compact ? dockHeight.compact : dockHeight.open;
  const tile = compact ? 38 : dockTile;
  const inset = (height - tile) / 2;
  const step = count < 2 ? 0 : clamp((available - inset * 2 - count * tile) / (count - 1), -30, compact ? -18 : 8);
  return { width: inset * 2 + count * tile + (count - 1) * step, step, tile, inset };
}

// Beside the corner button the tray never unfolds, so apps only overlap when
// the screen runs out.
export function dockCornerTray(count: number, available: number) {
  const tile = 34;
  const inset = (dockCorner.small - tile) / 2;
  if (!count) return { width: 0, step: 0, tile, inset };
  const step = count < 2 ? 0 : clamp((available - inset * 2 - count * tile) / (count - 1), -18, 8);
  return { width: inset * 2 + count * tile + (count - 1) * step, step, tile, inset };
}

// Item edges, interpolated so a selection can rest or travel between items.
export function dockEdge(starts: readonly number[], widths: readonly number[], position: number, trailing: boolean) {
  if (!starts.length) return 0;
  const last = starts.length - 1;
  const at = clamp(position, -0.12, last + 0.12);
  const index = clamp(Math.floor(at), 0, Math.max(0, last - 1));
  const edge = (item: number) => (starts[item] ?? 0) + (trailing ? (widths[item] ?? 0) : 0);
  return last ? mix(edge(index), edge(index + 1), at - index) : edge(0);
}

export function dockPositionAt(starts: readonly number[], widths: readonly number[], x: number) {
  const centres = starts.map((start, index) => start + (widths[index] ?? 0) / 2);
  let previous = centres[0] ?? 0;
  if (x <= previous) return 0;
  for (const [index, centre] of centres.entries()) {
    if (x <= centre) return index - 1 + (x - previous) / Math.max(1, centre - previous);
    previous = centre;
  }
  return centres.length - 1;
}

// Pages fan from beside the corner button to above it, spaced so neighbouring
// names never meet.
export const dockCorner = { button: 60, small: 48, item: 60, rim: 46, edge: { phone: 10, wide: 24 } } as const;
const fanStep = (count: number) => 90 / Math.max(1, count - 1);
export const dockFanRadius = (count: number, longest: number, room: number) =>
  Math.min(Math.max(192, (longest + 10) / (2 * Math.sin((fanStep(count) * Math.PI) / 360))), Math.max(120, room));

export function dockFanSpot(position: number, count: number, radius: number, open: number) {
  const angle = ((-180 + position * fanStep(count) - (1 - open) * 70) * Math.PI) / 180;
  return { x: Math.cos(angle) * radius * open, y: Math.sin(angle) * radius * open };
}

// Items nearest the end of the sweep set off first, then all land together.
export const dockFanLag = (index: number, count: number, open: number) =>
  open < 1 ? Math.max(0, open - (count - 1 - index) * 0.16 * (1 - open)) : open;
