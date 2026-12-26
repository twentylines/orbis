import { useCallback, useSyncExternalStore } from 'react';

// Negative values are disabled, with the volume preserved for the next opt-in. Only a press saves a value, so sounds stay off for nobody else.
const defaults = 25;
const listeners = new Set<() => void>();
const unpersisted = new Map<string, number>();

const notify = () => {
  for (const listener of listeners) listener();
};

function read(key: string) {
  const fallback = unpersisted.get(key);
  if (fallback !== undefined) return fallback;
  if (typeof window === 'undefined') return defaults;
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw || !/^-?\d{1,3}$/.test(raw)) return defaults;
    const value = Number(raw);
    return value >= -101 && value <= 100 ? value : defaults;
  } catch {
    return defaults;
  }
}

export function useThemeSoundPreferences(accountId: number) {
  const key = `orbis-theme-sounds-v1:${accountId}`;
  const subscribe = useCallback(
    (listener: () => void) => {
      listeners.add(listener);
      const sync = (event: StorageEvent) => {
        if (event.key && event.key !== key) return;
        try {
          if (event.storageArea === window.localStorage) {
            unpersisted.delete(key);
            listener();
          }
        } catch {
          /* The in-memory setting remains available. */
        }
      };
      window.addEventListener('storage', sync);
      return () => {
        listeners.delete(listener);
        window.removeEventListener('storage', sync);
      };
    },
    [key],
  );
  const getSnapshot = useCallback(() => read(key), [key]);
  const value = useSyncExternalStore(subscribe, getSnapshot, () => defaults);
  const save = useCallback(
    (enabled: boolean, volume: number) => {
      if (!Number.isInteger(volume) || volume < 0 || volume > 100) return;
      const next = enabled ? volume : -volume - 1;
      try {
        window.localStorage.setItem(key, String(next));
        unpersisted.delete(key);
      } catch {
        unpersisted.set(key, next);
      }
      notify();
    },
    [key],
  );
  return { enabled: value >= 0, volume: value >= 0 ? value : -value - 1, save };
}
