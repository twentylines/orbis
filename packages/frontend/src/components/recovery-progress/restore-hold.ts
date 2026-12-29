import { useSyncExternalStore } from 'react';

let flights = 0;
const listeners = new Set<() => void>();
const tell = () => {
  for (const listener of listeners) listener();
};

/** While Memory Lane shows a restore of the whole server, no other screen may take its place. */
export function holdRestoreFlight() {
  flights += 1;
  tell();
  return () => {
    flights -= 1;
    tell();
  };
}
export const restoreFlies = () => flights > 0;
export const useRestoreFlies = () =>
  useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    restoreFlies,
    () => false,
  );
