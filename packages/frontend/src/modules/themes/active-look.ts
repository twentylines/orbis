import type { PageName } from '@runtipi/common/schemas/theme/registry';
import type { DesktopAppearance } from '@runtipi/common/schemas/desktop-appearance';
import { useSyncExternalStore } from 'react';
import type { ColourMode } from '@/desktop/colour-mode';
import type { CategoryView } from '@/desktop/page-frame';
import type { PageArrangement } from '@/desktop/page-modules';

export type ThemeOfLook = {
  name: string;
  /** Changes whenever other colours apply. */
  identity: string;
  /** Null follows the choice in Settings. */
  mode: ColourMode | null;
  /** The colour variant that was chosen of it. */
  scheme: string | null;
  /** Gives the colours of the theme to everything it does not mention. Answers how to take them back. */
  paint: (root: HTMLElement) => () => void;
  appearance: (personal: DesktopAppearance) => DesktopAppearance;
  /** Null is the plain background colour, undefined leaves the wallpaper of the account. */
  wallpaper?: string | null;
  pages: Partial<Record<PageName, PageArrangement>>;
};
export type Look = {
  id: string;
  /** Pages open as windows, several at once. Otherwise the look only paints. */
  windows: boolean;
  categories: CategoryView | Partial<Record<string, CategoryView>>;
  theme?: ThemeOfLook;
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
  if (active === look) return;
  active = look;
  for (const listener of listeners) listener();
}
const read = () => active;
export const currentLook = read;
const none = () => null;
export const useLook = () => useSyncExternalStore(subscribe, read, none);

const key = 'orbis-look';
const inTab = {
  read: () => {
    try {
      return sessionStorage.getItem(key);
    } catch {
      return null;
    }
  },
  write: (value: string | null) => {
    try {
      if (value === null) sessionStorage.removeItem(key);
      else sessionStorage.setItem(key, value);
    } catch {
      // Without session storage this only holds until the next load.
    }
  },
};
let plain = false;
/** This tab shows the look of Orbis whatever is chosen, until something else is chosen in it. */
export const staysPlain = () => plain;
export function stayPlain(value: boolean) {
  plain = value;
  if (value || inTab.read() === 'default') inTab.write(value ? 'default' : null);
}

/** An address with ?look=default starts this tab without any theme. ?look=chosen ends that. ?look=windows tries the plain window workspace. */
function readAddress() {
  if (typeof window === 'undefined') return;
  if (!window.location) return;
  const asked = new URLSearchParams(window.location.search).get('look');
  if (asked === 'default' || asked === 'windows') inTab.write(asked);
  else if (asked === 'chosen') inTab.write(null);
  const look = asked === 'default' || asked === 'windows' ? asked : inTab.read();
  plain = look !== null;
  if (look === 'windows') active = { id: 'windows', windows: true, categories: { settings: 'windows' } };
}
readAddress();
