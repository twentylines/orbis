import { useLayoutEffect, useRef } from 'react';
import { createDockOffers } from './dock-offers';

type BackEntry = { label: string; run: () => void };

const phone = { narrowest: 300, widest: 760 };
const entries = createDockOffers<BackEntry>();
const hosts = createDockOffers<object>();

// Phone-width bars take Back and the sections of a page.
export const useDockPhone = () => hosts.useLatest() !== null;

export function useDockBackEntry() {
  const entry = entries.useLatest();
  return useDockPhone() ? entry : null;
}

// A theme may leave navigation out, so pages keep their own button unless the
// bar is really there to take it.
export function useDockBackHost(dock: { readonly current: HTMLElement | null }, enabled: boolean) {
  useLayoutEffect(() => {
    const element = dock.current;
    if (!enabled || !element) return;
    let release: (() => void) | null = null;
    const measure = () => {
      const next = element.clientWidth >= phone.narrowest && element.clientWidth <= phone.widest;
      if (next) release ??= hosts.lend({});
      else {
        release?.();
        release = null;
      }
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => {
      observer.disconnect();
      release?.();
    };
  }, [dock, enabled]);
}

// Phones offer Back in the menu bar. Returns true once the bar has it.
export function useDockBack(label: string | null, back: () => void) {
  const latest = useRef(back);
  latest.current = back;
  useLayoutEffect(() => {
    if (!label) return;
    return entries.lend({ label, run: () => latest.current() });
  }, [label]);
  const docked = useDockPhone();
  return docked && label !== null;
}
