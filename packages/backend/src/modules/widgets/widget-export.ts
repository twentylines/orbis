import { SHA256, sha256Hex } from '@/common/values';
import { placeSizes, type WidgetPlace, widgetPlaces } from '@runtipi/common/schemas/widgets';
import { type } from 'arktype';
import type { StoredWidget, WidgetLibraryService } from './widget-library.service';
import { type StoredWidgetPlaces, widgetIdSchema, widgetPlacementSchema, widgetPlaceSchema } from './widget-places.schema';
import type { WidgetPlacesService } from './widget-places.service';

const pieceBytes = 4 * 1024 * 1024;
const stateSchema = type({
  /** The published build passes over 2. It would take all widgets away for a backup that has none. */
  formatVersion: '1 | 2',
  /** The contents below as JSON, cut into pieces. */
  pieces: type(SHA256).array().atMostLength(24),
  /** How many widgets and places somebody finds in there. */
  items: '0 <= number.integer <= 10000',
}).onUndeclaredKey('reject');
type WidgetsState = typeof stateSchema.infer;
/** Only the frame. Each widget and each place is judged by itself, so that one bad one is only missing. */
const contentsSchema = type({ own: { '[string]': 'unknown' }, places: { '[string]': 'unknown' }, 'desktop?': { '[string]': 'unknown' } });
type Asset = { id: string; data: Buffer };
export type SavedWidgets = { state: WidgetsState; assets: Asset[] };
export type WidgetStores = { library: WidgetLibraryService; places: WidgetPlacesService };

export const isWidgetsState = (value: unknown): value is WidgetsState => stateSchema.allows(value);

/**
 * The widgets people made here, what was approved, and where this account has put widgets. Secrets are not in it, like all other passwords.
 * `desktop` is what the published build does not know about the desktop. It refuses that in the dashboard part, and passes over it here.
 */
export async function exportWidgets(
  { library, places }: WidgetStores,
  ownerId: number,
  desktop: Record<string, unknown> = {},
): Promise<SavedWidgets | null> {
  const own: Record<string, StoredWidget> = {};
  for (const [id, { active, ...stored }] of await library.stored()) {
    if (active) {
      const { secret: _secret, ...approved } = active;
      own[id] = { ...stored, active: approved };
    } else own[id] = stored;
  }
  const placed = (await places.stored(ownerId)).places;
  const items = Object.keys(own).length + Object.values(placed).reduce((sum, content) => sum + (content?.widgets.length ?? 0), 0);
  const more = Object.keys(desktop).length > 0;
  if (!items && !more) return null;
  const all = Buffer.from(JSON.stringify({ own, places: placed, ...(more && { desktop }) }));
  const pieces: string[] = [];
  const assets = new Map<string, Buffer>();
  for (let at = 0; at < all.length; at += pieceBytes) {
    const data = all.subarray(at, at + pieceBytes);
    const id = sha256Hex(data);
    pieces.push(id);
    assets.set(id, data);
  }
  return { state: { formatVersion: items ? 1 : 2, pieces, items }, assets: [...assets].map(([id, data]) => ({ id, data })) };
}

function goodPlaces(saved: Record<string, unknown>): StoredWidgetPlaces['places'] {
  const good = (place: WidgetPlace) => {
    const { widgets, order } = (saved[place] ?? {}) as { widgets?: unknown; order?: unknown };
    if (!Array.isArray(widgets)) return [];
    const kept = widgets.filter((entry) => widgetPlacementSchema.allows(entry) && placeSizes[place].includes(entry.size));
    const content = [{ widgets: kept, order }, { widgets: kept }].find((value) => widgetPlaceSchema.allows(value));
    return content && kept.length ? [[place, content]] : [];
  };
  return Object.fromEntries(widgetPlaces.flatMap(good));
}

/**
 * The files that a restore has to write. A backup without widgets leaves those of this server alone, because older releases
 * did not save them. Widgets made here after the backup stay too.
 */
export async function importWidgets({ library, places }: WidgetStores, ownerId: number, saved?: SavedWidgets) {
  if (!saved) return { files: [], notes: [], desktop: {} };
  const pieces = new Map(saved.assets.map(({ id, data }) => [id, data]));
  const contents = contentsSchema(JSON.parse(Buffer.concat(saved.state.pieces.map((id) => pieces.get(id) ?? Buffer.alloc(0))).toString()));
  if (contents instanceof type.errors) throw new Error('The widgets in this backup are damaged.');
  const own = Object.entries(contents.own).filter(([id]) => widgetIdSchema.allows(id));
  const placed = goodPlaces(contents.places);
  const { widgets, notes } = await library.restored(own);
  const files: { relative: string; data: Buffer | null }[] = widgets.map(([id, stored]) => ({
    relative: `widgets/own/${id}.json`,
    data: Buffer.from(JSON.stringify(stored)),
  }));
  if (saved.state.items) files.push({ relative: `widgets/places/${ownerId}.json`, data: Object.keys(placed).length ? places.encode(placed) : null });
  return { files, notes, desktop: contents.desktop ?? {} };
}
