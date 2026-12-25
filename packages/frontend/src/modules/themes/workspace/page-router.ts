import { createMemoryRouter, createPath, matchRoutes, parsePath, redirect, replace, resolvePath, type RouteObject, type To } from 'react-router';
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
type Loader = (args: { request: Request }, context?: unknown) => unknown;

/** Where a loader sends its page, when that is a place in Orbis. */
function redirectOf(value: unknown, from: string): PageLocation | null {
  if (!(value instanceof Response) || value.status < 300 || value.status > 399) return null;
  const to = value.headers.get('Location');
  return to?.startsWith('/') && !to.startsWith('//') ? resolvePath(parsePath(to), from) : null;
}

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
    /** Whether going from one place to the other takes unsaved work away. */
    holds: (from: PageLocation, to: PageLocation) => boolean;
    ask: () => Promise<boolean>;
    /** Somebody was asked before leaving, and the answer was to stay. */
    stayed: () => void;
    closed: () => void;
  },
) {
  /** A page can only be sent on to its own places. Everything else opens where it belongs. */
  const keepHome =
    (load: Loader): Loader =>
    async (args, context) => {
      const from = new URL(args.request.url).pathname;
      let answer: unknown;
      try {
        // Also what is thrown at once arrives here later, when this router exists.
        answer = await (async () => load(args, context))();
      } catch (error) {
        if (!redirectOf(error, from)) throw error;
        answer = error;
      }
      const to = redirectOf(answer, from);
      if (!to || events.belongs(to)) return answer;
      const shown = router.state.initialized && router.state.location;
      queueMicrotask(() => events.openElsewhere(to, { replace: !shown }));
      return shown ? replace(createPath(shown)) : redirect(closedPath);
    };
  const own = (route: RouteObject): RouteObject => {
    const { lazy, loader, children } = route;
    return {
      ...route,
      ...(children && { children: children.map(own) }),
      ...(typeof loader === 'function' && { loader: keepHome(loader as Loader) }),
      ...(typeof lazy === 'function' && {
        lazy: async () => {
          const page = await lazy();
          return typeof page.loader === 'function' ? { ...page, loader: keepHome(page.loader as Loader) } : page;
        },
      }),
    } as RouteObject;
  };
  const router: PageRouter = createMemoryRouter([...routes.map(own), { path: closedPath }], {
    initialEntries: [{ pathname: start.pathname, search: start.search, hash: start.hash, state: start.state ?? null }],
  });
  let history = { keys: [router.state.location.key], index: 0 };
  const places = new Map<string, PageLocation>([[router.state.location.key, router.state.location]]);
  let last = router.state.location.key;
  let forced = false;
  let disposed = false;
  /** The step that waits for an answer. A later one takes its place. */
  let waiting: (() => Promise<void>) | null = null;
  let refused = '';
  const move = router.navigate.bind(router) as (to: To | number | null, options?: object) => Promise<void>;

  /** The one gate for every step inside this window. */
  const attempt = async (to: PageLocation, step: () => Promise<void>) => {
    if (waiting) {
      waiting = step;
      return;
    }
    if (!events.holds(router.state.location, to)) return step();
    // A closed question gives the focus back to the tab that was clicked, and a tab opens when it gets the focus.
    if (createPath(to) === refused && window.event?.type.startsWith('focus')) return;
    waiting = step;
    const agreed = await events.ask();
    const next = waiting;
    waiting = null;
    if (disposed) return;
    refused = agreed ? '' : createPath(to);
    if (!agreed) return events.stayed();
    forced = true;
    try {
      await next();
    } finally {
      forced = false;
    }
  };
  const navigate = (to: To | number | null, options: Move = {}) => {
    if (typeof to === 'number') {
      events.step(to);
      return Promise.resolve();
    }
    if (to === null) return move(to, options);
    const target = resolvePath(typeof to === 'string' ? parsePath(to) : to, router.state.location.pathname);
    if (events.belongs(target) && matchRoutes(routes, target)) return attempt(target, () => move(to, options));
    events.openElsewhere(target, options);
    return Promise.resolve();
  };
  router.navigate = navigate as typeof router.navigate;
  const blocked = () => [...router.state.blockers.values()].filter(({ state }) => state === 'blocked');
  let asked = false;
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
    places.set(location.key, location);
    for (const key of places.keys()) if (!history.keys.includes(key)) places.delete(key);
    events.moved(location, historyAction);
  });
  return {
    router,
    key: () => router.state.location.key,
    keyAt: (delta: number) => history.keys[history.index + delta],
    pop: (delta: number) => {
      const to = places.get(history.keys[history.index + delta] ?? '');
      if (to) void attempt(to, () => move(delta));
    },
    /** To a place this window has been at. False when it does not know it any more. */
    follow(key: string) {
      const to = places.get(key);
      if (!to) return false;
      if (history.keys.indexOf(key) !== history.index)
        void attempt(to, async () => {
          const delta = history.keys.indexOf(key) - history.index;
          if (delta) await move(delta);
        });
      return true;
    },
    go: (location: PageLocation, options: Move = {}) => void attempt(location, () => move(location, options)),
    /** What the page showed is gone, so there is nothing left to ask about. */
    leave(location: PageLocation) {
      forced = true;
      void move(location, { replace: true }).finally(() => {
        forced = false;
      });
    },
    /** Leaving through the router lets a page ask by itself, unless the question has been answered. */
    close(answered = false) {
      forced = answered;
      void move(closedPath);
    },
    dispose() {
      disposed = true;
      unsubscribe();
      router.dispose();
    },
  };
}
export type PageRouterHandle = ReturnType<typeof createPageRouter>;
