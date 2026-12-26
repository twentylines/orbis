import type { WidgetSize } from '@runtipi/common/schemas/theme/registry';
import type { WidgetPlaceContent, WidgetPlacement } from '@runtipi/common/schemas/widgets';
import type { WidgetId, WorkspacePreferences } from '@/desktop/preferences';
import { type HomeView, mergeWorkspaceOrder, type SavedView, type SmallCard, type ToolbarActionId } from '@/desktop/workspace-layout';
import { homeItem, homeOrder, isHomeCard } from '@/modules/widgets/home-cards';
import { arranged, readingOrder, savedTiles, type Tile } from './home-layout';

/** Home as it is being changed. Nothing of it is saved before somebody presses Done. */
export type HomeDraft = {
  workspace: WorkspacePreferences;
  widgets: WidgetPlacement[];
  tiles: Tile[];
  toolbar: ToolbarActionId[] | undefined;
};
export type Shape = { size: WidgetSize; card: WidgetId | undefined };

export const cardSizes: Record<WidgetId, readonly WidgetSize[]> = {
  applications: ['medium', 'large'],
  activity: ['medium', 'large'],
  storage: ['medium', 'large'],
  attention: ['large'],
};
export const shapeIn =
  ({ workspace, widgets }: Pick<HomeDraft, 'workspace' | 'widgets'>, columns: number) =>
  (id: string): Shape => {
    if (!isHomeCard(id)) return { size: widgets.find((placed) => homeItem(placed) === id)?.size ?? 'small', card: undefined };
    // On a phone the apps are icons already.
    const small = workspace.grid?.small?.includes(id as SmallCard) && !(id === 'applications' && columns === 2);
    return { size: small ? 'medium' : 'large', card: id };
  };
export const spanOf = ({ size, card }: Shape, columns: number) =>
  size === 'small' ? 1 : card === 'applications' && size === 'large' ? Math.min(4, columns) : 2;

/** The columns of a Home that is not wide enough for a second one beside the page. */
export const columnsFor = (width: number) => (width < 600 ? 2 : width < 860 ? 3 : 4);

/** The tiles of one view. With another number of columns they keep their order and find their own places. */
export function viewTiles({ columns, tiles }: SavedView, now: number, ids: readonly string[]): Tile[] {
  return arranged(columns === now ? tiles : tiles.map(({ id }) => ({ id, x: -1 })), ids);
}

/** A Home with widgets that nobody has arranged: its own order, and the widths its cards always had. */
export const plainTiles = (items: readonly string[], columns: number, wide: boolean, shape: (id: string) => Shape): Tile[] =>
  items.map((id, y) => {
    if (wide || !isHomeCard(id)) return { id, x: id === 'activity' && columns === 6 ? 4 : -1, y };
    return { id, x: 0, y, ...(spanOf(shape(id), columns) !== columns && { w: columns }) };
  });

/** What is stored of it. An older Orbis finds the order it knows, and the views nobody touched stay as they are. */
export function savedHome({ workspace, widgets, tiles }: HomeDraft, view: HomeView, columns: number, order: string[] | undefined) {
  const ids = readingOrder(tiles);
  const stands = (id: string) => ids.includes(id);
  const cards = workspace.order.filter(stands);
  const { small, only } = workspace.grid ?? {};
  const views: Partial<Record<HomeView, SavedView>> = Object.fromEntries(
    (['wide', 'middle', 'phone'] as const).flatMap((name): [HomeView, SavedView][] => {
      const saved = name === view ? { columns, tiles: savedTiles(tiles) } : workspace.grid?.[name];
      return saved ? [[name, { ...saved, tiles: saved.tiles.filter(({ id }) => stands(id)) }]] : [];
    }),
  );
  const chosen = Object.entries(only ?? {}).filter(([key]) => widgets.some((placed) => placed.key === key));
  const first = view === 'wide' || !order;
  const places: WidgetPlaceContent = { widgets, ...(first ? widgets.length && { order: ids } : { order: order.filter(stands) }) };
  return {
    places,
    workspace: {
      ...workspace,
      order: view === 'wide' ? mergeWorkspaceOrder(workspace.order, cards, ids.filter(isHomeCard)) : workspace.order,
      hidden: workspace.order.filter((id) => !stands(id)),
      grid: { version: 1 as const, ...views, ...(small?.length && { small }), ...(chosen.length && { only: Object.fromEntries(chosen) }) },
    },
  };
}

/** Cards and widgets in the order of a Home nobody has arranged. */
export const homeItems = ({ order, hidden }: WorkspacePreferences, { widgets, order: saved }: WidgetPlaceContent) =>
  homeOrder(
    order.filter((id) => !hidden.includes(id)),
    widgets,
    saved,
  );
