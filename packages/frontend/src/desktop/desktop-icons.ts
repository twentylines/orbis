export type Cell = [column: number, row: number];
/** `made` is when its app was installed, so that an app installed again starts with an icon. `gone` icons are no longer in the bin. */
export type RemovedIcon = { at: number; made?: number; gone?: true };
/** Icons are named "app:<urn>", "link:<id>" and "page:<name>". */
export type DesktopIcons = {
  /** Apps installed after this one get an icon by themselves. */
  since: number;
  places?: Record<string, Cell>;
  removed?: Record<string, RemovedIcon>;
  /** Apps from before that somebody put on the desktop. */
  added?: string[];
};
export type IconApp = { info: { urn: string }; app: { status: string; createdAt: number } };

const idOf = /^(?:app|link|page):.{1,200}$/;
const most = 1024;
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const isTime = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const isStep = (value: unknown) => typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 999;
const byIcon = (value: unknown, valid: (entry: unknown) => boolean) =>
  value === undefined ||
  (isRecord(value) && Object.keys(value).length <= most && Object.entries(value).every(([id, entry]) => idOf.test(id) && valid(entry)));
export const validDesktopIcons = (value: unknown): value is DesktopIcons =>
  isRecord(value) &&
  isTime(value.since) &&
  byIcon(value.places, (cell) => Array.isArray(cell) && cell.length === 2 && cell.every(isStep)) &&
  byIcon(
    value.removed,
    (entry) =>
      isRecord(entry) && isTime(entry.at) && (entry.made === undefined || isTime(entry.made)) && (entry.gone === undefined || entry.gone === true),
  ) &&
  (value.added === undefined ||
    (Array.isArray(value.added) && value.added.length <= most && value.added.every((id) => typeof id === 'string' && idOf.test(id))));

const settled = ({ app }: IconApp) => app.status !== 'installing' && app.status !== 'missing';
export const firstIcons = (installed: readonly IconApp[]): DesktopIcons => ({
  since: Math.max(0, ...installed.filter(settled).map(({ app }) => app.createdAt)),
});

const without = <T>(record: Record<string, T> | undefined, id: string) =>
  Object.fromEntries(Object.entries(record ?? {}).filter(([entry]) => entry !== id));

export function isRemoved(icons: DesktopIcons | undefined, id: string, made?: number) {
  const entry = icons?.removed?.[id];
  return Boolean(entry && (made === undefined || entry.made === undefined || entry.made === made));
}
/** The pinned apps first, then the others in the order they were installed. */
export function appsOnDesktop(icons: DesktopIcons | undefined, installed: readonly IconApp[], pinned: readonly string[]): string[] {
  const added = new Set(icons?.added);
  const here = installed.filter(({ info, app }) => !isRemoved(icons, `app:${info.urn}`, app.createdAt));
  const known = new Set(here.map(({ info }) => info.urn));
  const more = here.filter(
    (entry) =>
      !pinned.includes(entry.info.urn) &&
      (added.has(`app:${entry.info.urn}`) || (icons !== undefined && settled(entry) && entry.app.createdAt > icons.since)),
  );
  return [
    ...pinned.filter((urn) => known.has(urn)),
    ...more.sort((left, right) => left.app.createdAt - right.app.createdAt).map(({ info }) => info.urn),
  ];
}

export const removeIcon = (icons: DesktopIcons, id: string, at: number, made?: number): DesktopIcons => ({
  ...icons,
  removed: { ...without(icons.removed, id), [id]: { at, ...(made !== undefined && { made }) } },
});
/** Back where it was, unless another icon stands there by now. */
export function restoreIcon(icons: DesktopIcons, id: string, taken: ReadonlyMap<string, Cell> = new Map()): DesktopIcons {
  const place = icons.places?.[id];
  const blocked = place && [...taken].some(([other, cell]) => other !== id && same(cell, place));
  return { ...icons, removed: without(icons.removed, id), ...(blocked && { places: without(icons.places, id) }) };
}
export const showApp = (icons: DesktopIcons, urn: string, taken?: ReadonlyMap<string, Cell>): DesktopIcons => {
  const id = `app:${urn}`;
  return { ...restoreIcon(icons, id, taken), added: [...(icons.added ?? []).filter((entry) => entry !== id), id] };
};
/** What was thrown away stays off the desktop for as long as it exists. */
export const emptyBin = (icons: DesktopIcons, exists: (id: string) => boolean = () => true): DesktopIcons => ({
  ...icons,
  removed: Object.fromEntries(
    Object.entries(icons.removed ?? {}).flatMap(([id, entry]) => (exists(id) ? [[id, { ...entry, gone: true as const }]] : [])),
  ),
});
export const binEntries = (icons: DesktopIcons | undefined) =>
  Object.entries(icons?.removed ?? {})
    .filter(([, { gone }]) => !gone)
    .map(([id, { at, made }]) => ({ id, at, made }))
    .sort((left, right) => right.at - left.at);

/** `blocked` are the cells under a widget. */
export type IconGrid = { columns: number; rows: number; blocked?: readonly Cell[] };
export const same = (left: Cell, right: Cell) => left[0] === right[0] && left[1] === right[1];
/** Where each icon is told to stand. Two never share a cell, and what lies outside of the screen flows with the rest. */
export function shownPlaces(icons: DesktopIcons | undefined, ids: readonly string[], grid: IconGrid): Map<string, Cell> {
  const used = new Set<string>();
  const shown = new Map<string, Cell>();
  for (const id of ids) {
    const cell = icons?.places?.[id];
    if (!cell || cell[0] > grid.columns || cell[1] > grid.rows || used.has(cell.join())) continue;
    used.add(cell.join());
    shown.set(id, cell);
  }
  return shown;
}
/** The wanted cell, or the free one closest to it. */
export function freeCell(wanted: Cell, taken: Iterable<Cell>, { columns, rows, blocked = [] }: IconGrid): Cell {
  const used = new Set([...taken, ...blocked].map((cell) => cell.join()));
  let best: Cell | undefined;
  let least = Number.POSITIVE_INFINITY;
  for (let column = 1; column <= columns; column += 1)
    for (let row = 1; row <= rows; row += 1) {
      const far = Math.hypot(column - wanted[0], row - wanted[1]);
      if (far < least && !used.has(`${column},${row}`)) {
        best = [column, row];
        least = far;
      }
    }
  return best ?? wanted;
}
/** Writes down where every icon stands now, so that none moves when another one does. */
export function keepPlaces(icons: DesktopIcons, now: ReadonlyMap<string, Cell>): DesktopIcons {
  const kept = Object.entries(icons.places ?? {}).filter(([id]) => now.has(id) || icons.removed?.[id]);
  return { ...icons, places: { ...Object.fromEntries(now), ...Object.fromEntries(kept) } };
}
export const moveIcon = (icons: DesktopIcons, id: string, wanted: Cell, now: ReadonlyMap<string, Cell>, grid: IconGrid): DesktopIcons => {
  const others = [...now].flatMap(([other, cell]) => (other === id ? [] : [cell]));
  const { places, ...kept } = keepPlaces(icons, now);
  return { ...kept, places: { ...places, [id]: freeCell(wanted, others, grid) } };
};
const reach = 2;
/** Moves icons together. They keep their arrangement where there is room for it close by, otherwise each takes the free cell closest to its own. */
export function moveIcons(icons: DesktopIcons, ids: readonly string[], wanted: Cell, now: ReadonlyMap<string, Cell>, grid: IconGrid): DesktopIcons {
  const group = ids.flatMap((id): [string, Cell][] => {
    const cell = now.get(id);
    return cell ? [[id, cell]] : [];
  });
  const lead = now.get(ids[0] ?? '');
  if (!lead) return icons;
  const moving = new Set(ids);
  const others = [...now].flatMap(([id, cell]) => (moving.has(id) ? [] : [cell]));
  const used = new Set([...others, ...(grid.blocked ?? [])].map((cell) => cell.join()));
  const [columns, rows] = [group.map(([, [column]]) => column), group.map(([, [, row]]) => row)];
  const [left, right] = [1 - Math.min(...columns), grid.columns - Math.max(...columns)];
  const [up, down] = [1 - Math.min(...rows), grid.rows - Math.max(...rows)];
  const across = Math.max(left, Math.min(wanted[0] - lead[0], right));
  const along = Math.max(up, Math.min(wanted[1] - lead[1], down));
  const moved = ([column, row]: Cell, x: number, y: number): Cell => [column + x, row + y];
  let best: [number, number] | undefined;
  let least = Number.POSITIVE_INFINITY;
  for (let x = Math.max(left, across - reach); x <= Math.min(right, across + reach); x += 1)
    for (let y = Math.max(up, along - reach); y <= Math.min(down, along + reach); y += 1) {
      const far = Math.hypot(x - across, y - along);
      if (far > reach || far >= least || group.some(([, cell]) => used.has(moved(cell, x, y).join()))) continue;
      best = [x, y];
      least = far;
    }
  const [x, y] = best ?? [across, along];
  const { places, ...kept } = keepPlaces(icons, now);
  const next = { ...places };
  const taken = [...others];
  const homeless: [string, Cell][] = [];
  for (const [id, cell] of group) {
    const target = moved(cell, x, y);
    if (used.has(target.join())) homeless.push([id, target]);
    else {
      next[id] = target;
      taken.push(target);
    }
  }
  for (const [id, target] of homeless) {
    const cell = freeCell(target, taken, grid);
    next[id] = cell;
    taken.push(cell);
  }
  return { ...kept, places: next };
}
export const withoutPlaces = ({ places: _places, ...icons }: DesktopIcons): DesktopIcons => icons;
