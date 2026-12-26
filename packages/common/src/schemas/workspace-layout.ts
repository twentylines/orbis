import { type } from 'arktype';

export const toolbarActionIds = ['mode', 'tasks', 'battery', 'search', 'connection', 'logout'] as const;
export const toolbarOrderSchema = type
  .enumerated(...toolbarActionIds)
  .array()
  .narrow((items) => items.length === toolbarActionIds.length && new Set(items).size === items.length);
export const widgetSizeSchema = type({ columns: '2 | 3 | 4', height: '240 <= number.integer <= 960' }).onUndeclaredKey('reject');
export const workspaceLayoutSchema = type({
  version: '1',
  appView: "'cards' | 'icons'",
  widgets: type({ '[string]': widgetSizeSchema }).narrow((widgets) => {
    const keys = Object.keys(widgets);
    return keys.length <= 32 && keys.every((key) => /^[a-z][a-z0-9-]{0,63}$/.test(key) && !['constructor', 'prototype', '__proto__'].includes(key));
  }),
}).onUndeclaredKey('reject');

/** The views of Home that can stand differently: beside a column of its own, in one block, and on a phone. */
export const homeViews = ['wide', 'middle', 'phone'] as const;
export const maximumHomeTiles = 64;
export const homeTileName = /^(?:applications|activity|storage|attention|w:[a-z0-9]{8,32})$/;
/** Tiles in the order they are read. They fall up until they meet something, so only their column is kept. `w` is there for a card that is wider than its size. */
const homeTileSchema = type({ id: homeTileName, x: '0 <= number.integer <= 5', 'w?': '1 <= number.integer <= 6' }).onUndeclaredKey('delete');
const homeViewSchema = type({
  columns: '2 | 3 | 4 | 6',
  tiles: homeTileSchema
    .array()
    .atMostLength(maximumHomeTiles)
    .narrow((tiles) => new Set(tiles.map(({ id }) => id)).size === tiles.length),
}).onUndeclaredKey('delete');
/** Older versions of Orbis do not know it and drop it. They read the order, the hidden cards and the widgets, which are saved beside it. */
export const homeGridSchema = type({
  version: '1',
  'wide?': homeViewSchema,
  'middle?': homeViewSchema,
  'phone?': homeViewSchema,
  /** Cards that are shown smaller. */
  'small?': type.enumerated('applications', 'activity', 'storage').array().atMostLength(3),
  /** The one disk or service a widget shows, by the key of the widget. */
  'only?': type({ '[string]': '0 < string <= 200' }).narrow((only) => Object.keys(only).length <= maximumHomeTiles),
}).onUndeclaredKey('delete');
