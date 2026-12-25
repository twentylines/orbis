import { maximumPlacements, widgetId, widgetSizes } from '@runtipi/common/schemas/widgets';
import { type } from 'arktype';

const placementKey = type(/^[a-z0-9]{8,32}$/);
export const widgetPlacementSchema = type({
  key: placementKey,
  widget: type('string <= 48').narrow((id) => widgetId.test(id)),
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
