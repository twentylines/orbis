import { endDesktopSessionEvent } from '@/components/startup/auth-session-navigation';
import type { SavedWindow, WindowStore } from './page-workspace';

const key = 'orbis-open-windows-v1';
const isPlace = (value: unknown) =>
  Boolean(value) &&
  typeof value === 'object' &&
  ['pathname', 'search', 'hash'].every((name) => typeof (value as Record<string, unknown>)[name] === 'string');
const isBounds = (value: unknown) =>
  value === undefined ||
  (Boolean(value) &&
    typeof value === 'object' &&
    ['x', 'y', 'width', 'height'].every((name) => Number.isFinite((value as Record<string, unknown>)[name])));

/** The open windows of this tab, for one account. A reload brings them back, logging out does not. */
export function createWindowStore(userId: number): WindowStore & { start: () => () => void } {
  let ended = false;
  let last = '';
  const end = () => {
    ended = true;
    try {
      sessionStorage.removeItem(key);
    } catch {
      // Nothing was kept.
    }
  };
  return {
    read() {
      try {
        const saved = JSON.parse(sessionStorage.getItem(key) ?? 'null') as { user?: unknown; windows?: unknown } | null;
        if (saved?.user !== userId || !Array.isArray(saved.windows)) return [];
        return (saved.windows as SavedWindow[])
          .filter((item) => isPlace(item?.place) && isBounds(item.bounds))
          .slice(-24)
          .map(({ place, minimised, maximised, bounds }) => ({
            place,
            minimised: minimised === true,
            maximised: maximised === true,
            ...(bounds && { bounds }),
          }));
      } catch {
        return [];
      }
    },
    write(windows) {
      if (ended) return;
      const next = JSON.stringify({ user: userId, windows });
      if (next === last) return;
      last = next;
      try {
        sessionStorage.setItem(key, next);
      } catch {
        // Without session storage a reload starts with one window.
      }
    },
    start() {
      window.addEventListener(endDesktopSessionEvent, end);
      return () => window.removeEventListener(endDesktopSessionEvent, end);
    },
  };
}

let first = true;
/** Only the first look at the document can be a reload. Signing in again later is not one. */
export function cameFromReload() {
  const [entry] = first ? performance.getEntriesByType('navigation') : [];
  first = false;
  return (entry as PerformanceNavigationTiming | undefined)?.type === 'reload';
}
