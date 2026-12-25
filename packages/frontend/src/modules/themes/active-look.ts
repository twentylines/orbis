import { useSyncExternalStore } from 'react';
import type { CategoryView } from '@/desktop/page-frame';

export type Look = {
  id: string;
  /** Pages open as windows, several at once. Otherwise the look only paints. */
  windows: boolean;
  categories: CategoryView | Partial<Record<string, CategoryView>>;
};

let active: Look | null = null;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

export function setLook(look: Look | null) {
  active = look;
  for (const listener of listeners) listener();
}
const read = () => active;
export const currentLook = read;
const none = () => null;
export const useLook = () => useSyncExternalStore(subscribe, read, none);

const key = 'orbis-look';
/** An address with ?look=default starts without any theme, whatever is chosen. ?look=windows tries the plain window workspace in this tab. */
function readAddress() {
  if (typeof window === 'undefined') return;
  try {
    const asked = new URLSearchParams(window.location.search).get('look');
    if (asked === 'default') sessionStorage.removeItem(key);
    else if (asked === 'windows') sessionStorage.setItem(key, asked);
    if (sessionStorage.getItem(key) === 'windows') active = { id: 'windows', windows: true, categories: { settings: 'windows' } };
  } catch {
    // Without session storage there is nothing to try and nothing to leave.
  }
}
readAddress();
