import { useLayoutEffect, useSyncExternalStore } from 'react';

/** Below menus, dialogs and messages, above the wallpaper and its icons. */
export const firstWindowDepth = 45;
/** One stacking order for pages and apps. Only the themed workspace turns it on; without it apps keep their own order. */
let order: readonly string[] | null = null;
const listeners = new Set<() => void>();
const publish = (next: readonly string[] | null) => {
  order = next;
  for (const listener of listeners) listener();
};
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

export const startWindowStack = () => {
  publish([]);
  return () => publish(null);
};
export const raiseWindow = (id: string) => {
  if (order && order.at(-1) !== id) publish([...order.filter((item) => item !== id), id]);
};
export const dropWindow = (id: string) => {
  if (order?.includes(id)) publish(order.filter((item) => item !== id));
};
/** From the lowest to the uppermost. */
export const windowOrder = () => order ?? [];
export const topWindow = () => order?.at(-1) ?? null;
export const useTopWindow = () => useSyncExternalStore(subscribe, topWindow, () => null);
export const useWindowDepth = (id: string) =>
  useSyncExternalStore(
    subscribe,
    () => (order ? order.indexOf(id) : null),
    () => null,
  );

/** An app window among page windows. Without a shared order it behaves as it always did. */
export function useStackedWindow(id: string, active: boolean, visible: boolean) {
  const depth = useWindowDepth(id);
  const top = useTopWindow() === id;
  useLayoutEffect(() => {
    if (visible && active) raiseWindow(id);
    else if (!visible) dropWindow(id);
  }, [id, active, visible]);
  useLayoutEffect(() => () => dropWindow(id), [id]);
  return {
    active: depth === null ? active : top,
    zIndex: depth === null ? (active ? 46 : 45) : firstWindowDepth + Math.max(0, depth),
    raise: (action: () => void) => () => {
      raiseWindow(id);
      action();
    },
  };
}
