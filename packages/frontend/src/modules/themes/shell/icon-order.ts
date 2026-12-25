import { iconOrders, type IconOrder } from '@runtipi/common/schemas/theme/registry';
import type { WidgetRow } from '@runtipi/common/schemas/widgets';
import { useSyncExternalStore } from 'react';

/** How somebody ordered the icons of the desktop, for every theme in this browser. */
const key = 'orbis-theme-icons-v1';
const listeners = new Set<() => void>();
let unkept: IconOrder | undefined;
const known = (value: string | null): IconOrder => iconOrders.find((order) => order === value) ?? 'default';
function read(): IconOrder {
  if (unkept) return unkept;
  try {
    return known(localStorage.getItem(key));
  } catch {
    return 'default';
  }
}
export function setIconOrder(order: string) {
  const next = known(order);
  try {
    localStorage.setItem(key, next);
    unkept = undefined;
  } catch {
    unkept = next;
  }
  for (const listener of listeners) listener();
}
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};
export const useIconOrder = () => useSyncExternalStore(subscribe, read, read);

const words = (value: unknown) => (typeof value === 'string' ? value : '');
export function orderIcons(rows: readonly WidgetRow[], order: IconOrder): WidgetRow[] {
  if (order === 'default') return [...rows];
  const by = (row: WidgetRow) => (order === 'type' ? [words(row.category), words(row.title)] : [words(row.title)]);
  return [...rows].sort((left, right) => {
    const [one, two] = [by(left), by(right)];
    return one.reduce((found, word, at) => found || word.localeCompare(two[at] ?? '', undefined, { numeric: true }), 0);
  });
}
