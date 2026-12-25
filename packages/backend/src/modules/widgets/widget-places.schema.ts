import { widgetSizes } from '@runtipi/common/schemas/theme/registry';
import { maximumPlacements } from '@runtipi/common/schemas/widgets';
import { type } from 'arktype';

/** As in widget.json. It is also the name of a folder. */
export const widgetIdSchema = type('string <= 60 & /^[a-z0-9]+(?:-[a-z0-9]+)*$/');
const placementKey = type(/^[a-z0-9]{8,32}$/);
export const widgetPlacementSchema = type({
  key: placementKey,
  widget: widgetIdSchema,
  size: type.enumerated(...widgetSizes),
}).onUndeclaredKey('reject');
export const widgetPlaceSchema = type({
  widgets: widgetPlacementSchema
    .array()
    .atMostLength(maximumPlacements)
    .narrow((items) => new Set(items.map(({ key }) => key)).size === items.length),
  'order?': type('string <= 64')
    .array()
    .atMostLength(maximumPlacements + 16)
    .narrow((items) => new Set(items).size === items.length),
}).onUndeclaredKey('reject');
export const storedWidgetPlacesSchema = type({
  version: '1',
  places: type({ 'home?': widgetPlaceSchema, 'bar?': widgetPlaceSchema, 'desktop?': widgetPlaceSchema, 'start?': widgetPlaceSchema }).onUndeclaredKey(
    'reject',
  ),
}).onUndeclaredKey('reject');
export type StoredWidgetPlaces = typeof storedWidgetPlacesSchema.infer;
