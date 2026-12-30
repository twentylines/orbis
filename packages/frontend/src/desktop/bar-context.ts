import { createContext, useContext, useSyncExternalStore, type RefObject } from 'react';
import type { DotDisplay } from './bar-dots';
import type { BarMotion } from './bar-motion';

export type BarPart = 'clock' | 'tasks' | 'battery' | 'power';
export type Bar = {
  open: BarPart | null;
  setOpen: (part: BarPart | null) => void;
  phone: boolean;
  /** While something is looked for, the time is away. */
  searching: boolean;
  setSearching: (searching: boolean) => void;
  dots: RefObject<DotDisplay | null>;
  motion: RefObject<BarMotion | null>;
};
/** The mark of the setup has landed in the bar. */
export const barArrivalEvent = 'orbis-bar-arrival';
export const BarContext = createContext<Bar | null>(null);

/** The top bar around this part. Themes put the same parts into bars of their own, which have none. */
export const useOptionalBar = () => useContext(BarContext);
export function useBar() {
  const bar = useOptionalBar();
  if (!bar) throw new Error('This part belongs in the top bar');
  return bar;
}

export function useMedia(query: string) {
  return useSyncExternalStore(
    (changed) => {
      const media = window.matchMedia(query);
      media.addEventListener('change', changed);
      return () => media.removeEventListener('change', changed);
    },
    () => window.matchMedia(query).matches,
    () => false,
  );
}

export type Words = { text: string; quiet?: boolean }[];
