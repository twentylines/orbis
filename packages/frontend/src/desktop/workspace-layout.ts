export const toolbarActionIds = ['mode', 'tasks', 'battery', 'search', 'connection', 'logout'] as const;
export type ToolbarActionId = (typeof toolbarActionIds)[number];
export type WidgetSize = { columns: 2 | 3 | 4; height: number };
export type WorkspaceLayout = { version: 1; appView: 'cards' | 'icons'; widgets: Record<string, WidgetSize> };
export type WorkspaceCapabilities = {
  toolbarOrder: boolean;
  workspaceLayout: boolean;
};
export const unavailableWorkspaceCapabilities: WorkspaceCapabilities = {
  toolbarOrder: false,
  workspaceLayout: false,
};
export const defaultWorkspaceLayout: WorkspaceLayout = { version: 1, appView: 'cards', widgets: {} };
export const workspaceEditingEvent = 'orbis-workspace-editing';
export const workspaceWidgetHeight = { min: 240, max: 960 } as const;

export function workspaceCapabilities(header: string | null): WorkspaceCapabilities {
  const capabilities = new Set(header?.split(/\s+/));
  return {
    toolbarOrder: capabilities.has('toolbar-order-v1'),
    workspaceLayout: capabilities.has('workspace-layout-v1'),
  };
}
export function validToolbarOrder(value: unknown): value is ToolbarActionId[] {
  return (
    Array.isArray(value) &&
    value.length === toolbarActionIds.length &&
    new Set(value).size === value.length &&
    value.every((id) => toolbarActionIds.includes(id))
  );
}
export function validWorkspaceLayout(value: unknown): value is WorkspaceLayout {
  if (!value || typeof value !== 'object') return false;
  const layout = value as WorkspaceLayout;
  if (Object.keys(layout).some((key) => !['version', 'appView', 'widgets'].includes(key))) return false;
  if (
    layout.version !== 1 ||
    !['cards', 'icons'].includes(layout.appView) ||
    !layout.widgets ||
    typeof layout.widgets !== 'object' ||
    Array.isArray(layout.widgets)
  )
    return false;
  const entries = Object.entries(layout.widgets);
  return (
    entries.length <= 32 &&
    entries.every(
      ([id, size]) =>
        /^[a-z][a-z0-9-]{0,63}$/.test(id) &&
        !['constructor', 'prototype', '__proto__'].includes(id) &&
        size &&
        typeof size === 'object' &&
        Object.keys(size).every((key) => ['columns', 'height'].includes(key)) &&
        [2, 3, 4].includes(size.columns) &&
        Number.isInteger(size.height) &&
        size.height >= workspaceWidgetHeight.min &&
        size.height <= workspaceWidgetHeight.max,
    )
  );
}
type CompatiblePreferencePayload<T extends { workspace: { layout?: WorkspaceLayout } }> = Omit<T, 'toolbarOrder' | 'workspace'> & {
  toolbarOrder?: ToolbarActionId[];
  workspace: Omit<T['workspace'], 'layout'> & { layout?: WorkspaceLayout };
};
export function preferencePayload<T extends { toolbarOrder?: ToolbarActionId[]; workspace: { layout?: WorkspaceLayout } }>(
  value: T,
  capabilities: WorkspaceCapabilities,
): CompatiblePreferencePayload<T> {
  const next = { ...value, workspace: { ...value.workspace } };
  if (!capabilities.toolbarOrder) delete next.toolbarOrder;
  if (!capabilities.workspaceLayout) delete next.workspace.layout;
  return next as CompatiblePreferencePayload<T>;
}

export type HomeView = 'wide' | 'middle' | 'phone';
export type SmallCard = 'applications' | 'activity' | 'storage';
/** `w` is there for a card that is wider than its size, as cards of older layouts can be. */
export type SavedTile = { id: string; x: number; w?: number };
export type SavedView = { columns: number; tiles: SavedTile[] };
/** Where the tiles of Home stand, by view. A view nobody arranged follows the order of the cards and widgets. */
export type HomeGrid = { version: 1; small?: SmallCard[]; only?: Record<string, string> } & Partial<Record<HomeView, SavedView>>;

const isSavedTile = (value: unknown): value is SavedTile => {
  const { id, x, w } = (value ?? {}) as Record<string, unknown>;
  return typeof id === 'string' && Number.isInteger(x) && (w === undefined || Number.isInteger(w));
};
const isSavedView = (value: unknown): value is SavedView => {
  const { columns, tiles } = (value ?? {}) as Record<string, unknown>;
  return [2, 3, 4, 6].includes(columns as number) && Array.isArray(tiles) && tiles.every(isSavedTile);
};
/** The server checks what it saves. This keeps a damaged copy in the browser from stopping Home. */
export function readHomeGrid(value: unknown): HomeGrid | undefined {
  const grid = value as HomeGrid | null | undefined;
  if (!grid || grid.version !== 1) return undefined;
  const { wide, middle, phone, small, only } = grid;
  return {
    version: 1,
    ...(isSavedView(wide) && { wide }),
    ...(isSavedView(middle) && { middle }),
    ...(isSavedView(phone) && { phone }),
    ...(Array.isArray(small) && small.length && { small }),
    ...(only && typeof only === 'object' && Object.keys(only).length && { only }),
  };
}

export function mergeWorkspaceOrder<T>(saved: readonly T[], movable: readonly T[], proposed: readonly T[]): T[] {
  const positions = new Set(movable);
  const order = new Set([...proposed.filter((id) => positions.has(id)), ...movable]);
  const reordered = order.values();
  return saved.map((id) => (positions.has(id) ? (reordered.next().value ?? id) : id));
}
