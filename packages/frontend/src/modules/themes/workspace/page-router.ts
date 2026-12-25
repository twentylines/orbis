import { createMemoryRouter, matchRoutes, parsePath, resolvePath, type RouteObject, type To } from 'react-router';
import type { PageLocation } from './page-registry';

export type PageRouter = ReturnType<typeof createMemoryRouter>;
export type HistoryEntry = PageLocation & { key: string; state?: unknown };
const closedPath = '/closed';

export function historyKeys(keys: readonly string[], index: number, action: string, key: string) {
  if (action === 'PUSH') return { keys: [...keys.slice(0, index + 1), key], index: index + 1 };
  const known = keys.indexOf(key);
  if (action === 'POP') return known < 0 ? { keys: [key], index: 0 } : { keys: [...keys], index: known };
  return { keys: keys.map((value, at) => (at === index ? key : value)), index };
}

type Move = { replace?: boolean; state?: unknown };

/** One window's own router: its history, its scroll keys and its loaders, over the pages every window shares. */
export function createPageRouter(
  routes: RouteObject[],
  start: PageLocation & { state?: unknown },
  events: {
    belongs: (location: PageLocation) => boolean;
    openElsewhere: (location: PageLocation, options: Move) => void;
    /** A page goes back or forward by itself. The browser's history has to go with it. */
    step: (delta: number) => void;
    moved: (location: HistoryEntry, action: 'PUSH' | 'REPLACE' | 'POP') => void;
    /** A page asked before leaving, and the answer was to stay. */
    stayed: () => void;
    closed: () => void;
  },
) {
  const router = createMemoryRouter([...routes, { path: closedPath }], {
    initialEntries: [{ pathname: start.pathname, search: start.search, hash: start.hash, state: start.state ?? null }],
  });
  let history = { keys: [router.state.location.key], index: 0 };
  let last = router.state.location.key;
  const move = router.navigate.bind(router) as (to: To | number | null, options?: object) => Promise<void>;
  const navigate = (to: To | number | null, options: Move = {}) => {
    if (typeof to === 'number') {
      events.step(to);
      return Promise.resolve();
    }
    if (to === null) return move(to, options);
    const target = resolvePath(typeof to === 'string' ? parsePath(to) : to, router.state.location.pathname);
    if (events.belongs(target) && matchRoutes(routes, target)) return move(to, options);
    events.openElsewhere(target, options);
    return Promise.resolve();
  };
  router.navigate = navigate as typeof router.navigate;
  const blocked = () => [...router.state.blockers.values()].filter(({ state }) => state === 'blocked');
  let asked = false;
  let forced = false;
  const unsubscribe = router.subscribe((state) => {
    const { location, historyAction } = state;
    if (location.key === last) {
      const asking = blocked();
      if (forced && asking.length) {
        for (const blocker of asking) blocker.proceed?.();
        return;
      }
      const held = asked;
      asked = asking.length > 0;
      if (held && [...state.blockers.values()].every((blocker) => blocker.state === 'unblocked') && state.navigation.state === 'idle')
        events.stayed();
      return;
    }
    asked = false;
    last = location.key;
    if (location.pathname === closedPath) return events.closed();
    history = historyKeys(history.keys, history.index, historyAction, location.key);
    events.moved(location, historyAction);
  });
  return {
    router,
    key: () => router.state.location.key,
    keyAt: (delta: number) => history.keys[history.index + delta],
    pop: (delta: number) => void move(delta),
    /** To a place this window has been at. False when it does not know it. */
    follow(key: string) {
      const at = history.keys.indexOf(key);
      if (at >= 0 && at !== history.index) void move(at - history.index);
      return at >= 0;
    },
    go: (location: PageLocation, options: Move = {}) => void move(location, options),
    /** Leaving through the router lets a page ask about unsaved work first, unless that has been answered. */
    close(answered = false) {
      forced = answered;
      void move(closedPath);
    },
    dispose() {
      unsubscribe();
      router.dispose();
    },
  };
}
export type PageRouterHandle = ReturnType<typeof createPageRouter>;
