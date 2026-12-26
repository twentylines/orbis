import { deskSizes } from './theme/basics.js';

export type DesktopWidgetSize = (typeof deskSizes)[number];
/** Counted from the nearer side of the desktop, so that it stays there on a wider or narrower screen. */
export type DesktopWidgetPlace = { from: 'left' | 'right'; x: number; y: number };
/** `only` is the one disk or service it shows. Without `at` it lines up with the others at the right. */
export type DesktopWidget = { key: string; widget: string; size: DesktopWidgetSize; at?: DesktopWidgetPlace; only?: string };

export const maximumDesktopWidgets = 24;
export const furthestDesktopWidget = 16_384;
/** What a desktop shows until somebody changes its widgets. An empty list stays empty. */
export const firstDesktopWidgets: readonly DesktopWidget[] = [
  { key: 'firstclock', widget: 'clock', size: 'small' },
  { key: 'firstload', widget: 'system-load', size: 'small' },
];

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const isText = (value: unknown, most: number) => typeof value === 'string' && value.length > 0 && value.length <= most;
const isStep = (value: unknown) => typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= furthestDesktopWidget;
const isPlace = (value: unknown) => isRecord(value) && (value.from === 'left' || value.from === 'right') && isStep(value.x) && isStep(value.y);
const isDesktopWidget = (value: unknown): value is DesktopWidget =>
  isRecord(value) &&
  typeof value.key === 'string' &&
  /^[a-z0-9]{8,32}$/.test(value.key) &&
  isText(value.widget, 60) &&
  deskSizes.some((size) => size === value.size) &&
  (value.at === undefined || isPlace(value.at)) &&
  (value.only === undefined || isText(value.only, 200));
export const validDesktopWidgets = (value: unknown): value is DesktopWidget[] =>
  Array.isArray(value) &&
  value.length <= maximumDesktopWidgets &&
  value.every(isDesktopWidget) &&
  new Set(value.map(({ key }) => key)).size === value.length;

export type Box = { x: number; y: number; width: number; height: number };
type Spot = { x: number; y: number };
type Area = { width: number; height: number };
const edge = 12;
const gap = 10;

/** Places are saved in whole pixels while icons can stand between two, so one pixel does not count, the same as in `measureIcons`. */
const apart = (from: number, length: number, other: number, room: number) => from + length <= other + 1 || other + room <= from + 1;
const meet = (a: Box, b: Box) => !apart(a.x, a.width, b.x, b.width) && !apart(a.y, a.height, b.y, b.height);
const inside = (spot: Spot, { width, height }: Area, area: Area): Spot => ({
  x: Math.max(0, Math.min(spot.x, area.width - width)),
  y: Math.max(0, Math.min(spot.y, area.height - height)),
});
const steps = (values: number[], most: number) => [...new Set(values)].filter((value) => value >= 0 && value <= most);

/** The wanted spot, or the free one closest to it. Without any room it stays where it was wanted. */
export function freeSpot(wanted: Spot, size: Area, area: Area, taken: readonly Box[]): Spot {
  const start = inside(wanted, size, area);
  const free = (spot: Spot) => !taken.some((box) => meet({ ...size, ...spot }, box));
  if (free(start)) return start;
  const [right, bottom] = [area.width - size.width, area.height - size.height];
  const across = steps([start.x, 0, right, ...taken.flatMap(({ x, width }) => [x - gap - size.width, x + width + gap])], right);
  const down = steps([start.y, 0, bottom, ...taken.flatMap(({ y, height }) => [y - gap - size.height, y + height + gap])], bottom);
  const far = ({ x, y }: Spot) => Math.hypot(x - start.x, y - start.y);
  const spots = across.flatMap((x) => down.map((y) => ({ x, y }))).sort((left, other) => far(left) - far(other));
  return spots.find(free) ?? start;
}

/** The first free spot from the top right downwards, and then in the next column to the left. */
function nextSpot(size: Area, area: Area, taken: readonly Box[]): Spot {
  const [right, bottom] = [area.width - size.width - edge, area.height - size.height];
  const across = steps([right, ...taken.map(({ x }) => x - gap - size.width)], right).sort((left, other) => other - left);
  const down = steps([edge, ...taken.map(({ y, height }) => y + height + gap)], bottom).sort((left, other) => left - other);
  const around = { width: size.width + 2 * gap, height: size.height + 2 * gap };
  for (const x of across) for (const y of down) if (!taken.some((box) => meet({ x: x - gap, y: y - gap, ...around }, box))) return { x, y };
  return inside({ x: right, y: edge }, size, area);
}

/** Where every widget stands: never on an icon or on each other as long as there is room, and never out of reach. */
export function arrangeWidgets(
  widgets: readonly Pick<DesktopWidget, 'key' | 'at'>[],
  sizes: ReadonlyMap<string, Area>,
  area: Area,
  icons: readonly Box[],
): Map<string, Box> {
  const shown = new Map<string, Box>();
  const place = (key: string, size: Area, spot: Spot) => shown.set(key, { ...size, ...spot });
  const taken = () => [...icons, ...shown.values()];
  for (const { key, at } of widgets) {
    const size = sizes.get(key);
    if (at && size) place(key, size, freeSpot({ x: at.from === 'left' ? at.x : area.width - at.x - size.width, y: at.y }, size, area, taken()));
  }
  for (const { key, at } of widgets) {
    const size = sizes.get(key);
    if (!at && size) place(key, size, nextSpot(size, area, taken()));
  }
  return shown;
}

export function placeOf({ x, y, width }: Box, area: Area): DesktopWidgetPlace {
  const left = x + width / 2 < area.width / 2;
  const step = (value: number) => Math.min(furthestDesktopWidget, Math.max(0, Math.round(value)));
  return { from: left ? 'left' : 'right', x: step(left ? x : area.width - x - width), y: step(y) };
}
