import type { ModuleName, WidgetSize } from '@runtipi/common/schemas/theme/registry';
import type { WidgetPlacement } from '@runtipi/common/schemas/widgets';
import type { WidgetId } from '@/desktop/preferences';
import { mergeWorkspaceOrder } from '@/desktop/workspace-layout';

/** The cards Home always had. They are widgets of Orbis with their own drawing, and themes place them by their module name. */
export const homeCards: Record<WidgetId, { label: string; module: ModuleName }> = {
  applications: { label: 'Applications', module: 'home.applications' },
  activity: { label: 'System status', module: 'home.status' },
  storage: { label: 'Recent operations', module: 'home.operations' },
  attention: { label: 'Needs attention', module: 'home.attention' },
};

const prefix = 'w:';
/** One thing on Home: a card of Orbis, or a widget that was added. */
export type HomeItem = WidgetId | `${typeof prefix}${string}`;
export const homeItem = ({ key }: Pick<WidgetPlacement, 'key'>): HomeItem => `${prefix}${key}`;
export const isHomeCard = (item: string): item is WidgetId => Object.hasOwn(homeCards, item);

/** The cards keep the order of the workspace settings, which older versions of Orbis read too. `saved` only says where the widgets stand between them. */
export function homeOrder(cards: readonly WidgetId[], widgets: readonly WidgetPlacement[], saved: readonly string[] = []): HomeItem[] {
  const items: HomeItem[] = [...cards, ...widgets.map(homeItem)];
  const known = saved.filter((item): item is HomeItem => (items as string[]).includes(item));
  return mergeWorkspaceOrder<HomeItem>([...known, ...items.filter((item) => !known.includes(item))], cards, cards);
}

/** Eight characters are enough to tell the widgets of one account apart. */
export const newKey = () => Array.from(crypto.getRandomValues(new Uint8Array(12)), (byte) => (byte % 36).toString(36)).join('');
export const newPlacement = (widget: string, size: WidgetSize): WidgetPlacement => ({
  key: newKey(),
  widget,
  size,
});
