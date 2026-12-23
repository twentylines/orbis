import { useSyncExternalStore } from 'react';

// Pages lend something to the menu bar; the one opened last is offered.
export function createDockOffers<T extends object>() {
  const listeners = new Set<() => void>();
  let entries: T[] = [];
  const notify = () => {
    for (const listener of listeners) listener();
  };
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };
  const latest = () => entries.at(-1) ?? null;
  return {
    lend(entry: T) {
      entries = [...entries, entry];
      notify();
      return () => {
        entries = entries.filter((other) => other !== entry);
        notify();
      };
    },
    useLatest: () => useSyncExternalStore(subscribe, latest, () => null),
  };
}
