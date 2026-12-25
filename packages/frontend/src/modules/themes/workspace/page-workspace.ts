import type { NavigateOptions, RouteObject, To } from 'react-router';
import { dropWindow, raiseWindow, topWindow } from '@/desktop/window-stack';
import { createPageRouter, type HistoryEntry, type PageRouterHandle } from './page-router';
import { pagePath, windowTarget, type PageId, type PageLocation, type WindowTarget } from './page-registry';

export type PageWindow = WindowTarget & {
  handle: PageRouterHandle;
  minimised: boolean;
  maximised: boolean;
  unsaved: boolean;
  /** Counts up, so that each new window can start a little further down. */
  order: number;
};
type Mark = { id: string | null; key: string };
export type MainLocation = PageLocation & { key: string; state: unknown };
type MainNavigate = (to: To, options?: NavigateOptions) => void;

export const stackId = (id: string) => `page:${id}`;
export const pageOfStack = (id: string | null) => (id?.startsWith('page:') ? id.slice(5) : null);
const pathOf = ({ pathname, search, hash }: PageLocation): To => ({ pathname, search, hash });
const samePlace = (left: PageLocation, right: PageLocation) =>
  left.pathname === right.pathname && left.search === right.search && left.hash === right.hash;
const readMark = (state: unknown) =>
  state && typeof state === 'object' && 'orbisWindow' in state ? (state as { orbisWindow: Mark }).orbisWindow : undefined;

/**
 * The open page windows and their tie to the address bar. The address shows the page window used last, and each
 * browser history entry remembers which window it belongs to, so Back returns to that window at that place.
 */
export function createPageWorkspace({
  routes,
  opensInWindows,
  ask,
}: {
  routes: RouteObject[];
  opensInWindows: (page: PageId) => boolean;
  /** Asked before a window with unsaved work closes. */
  ask: (window: PageWindow) => Promise<boolean>;
}) {
  let windows: readonly PageWindow[] = [];
  let navigateMain: MainNavigate = () => undefined;
  let main: MainLocation | null = null;
  let current: Mark = { id: null, key: '' };
  let opened = 0;
  const marks = new Map<string, Mark>();
  /** Windows that are on their way to a place the main address already shows. */
  const following = new Map<string, string>();
  const listeners = new Set<() => void>();

  const publish = (next: readonly PageWindow[]) => {
    windows = next;
    for (const listener of listeners) listener();
  };
  const find = (id: string | null) => windows.find(({ key }) => key === id);
  const change = (id: string, values: Partial<PageWindow>) => {
    const target = find(id);
    if (!target || Object.entries(values).every(([name, value]) => target[name as keyof PageWindow] === value)) return;
    publish(windows.map((item) => (item.key === id ? { ...item, ...values } : item)));
  };
  const show = (mark: Mark, location: PageLocation, replace: boolean) => {
    current = mark;
    navigateMain(pathOf(location), { replace, preventScrollReset: true, state: { orbisWindow: mark } });
  };
  const showWindow = (target: PageWindow, replace = true) => {
    const { location } = target.handle.router.state;
    if (current.id === target.key && current.key === location.key) return;
    show({ id: target.key, key: location.key }, location, replace);
  };

  const returnTo = (target: PageWindow, replace: boolean) => {
    const { location } = target.handle.router.state;
    show({ id: target.key, key: location.key }, location, replace);
  };

  const moved = (id: string, location: HistoryEntry, action: 'PUSH' | 'REPLACE' | 'POP') => {
    const target = find(id);
    if (!target) return;
    const title = windowTarget(location, opensInWindows)?.title;
    if (title) change(id, { title });
    const mainKey = following.get(id);
    following.delete(id);
    if (mainKey) {
      marks.set(mainKey, { id, key: location.key });
      if (main?.key === mainKey) current = { id, key: location.key };
      return;
    }
    if (current.id === id) showWindow(target, action !== 'PUSH');
  };

  const remove = (id: string) => {
    const target = find(id);
    if (!target) return;
    publish(windows.filter(({ key }) => key !== id));
    following.delete(id);
    dropWindow(stackId(id));
    focusNext();
    queueMicrotask(target.handle.dispose);
  };

  const open = (location: PageLocation & { state?: unknown }, target: WindowTarget) => {
    const id = target.key;
    const handle = createPageRouter(routes, location, {
      belongs: (next) => windowTarget(next, opensInWindows)?.key === id,
      openElsewhere: (next, state) => navigateMain(pathOf(next), { state }),
      moved: (next, action) => moved(id, next, action),
      stayed: () => {
        const mainKey = following.get(id);
        following.delete(id);
        const window = find(id);
        if (window && current.id === id) returnTo(window, mainKey !== undefined);
      },
      closed: () => remove(id),
    });
    publish([...windows, { ...target, handle, minimised: false, maximised: false, unsaved: false, order: opened++ }]);
    raiseWindow(stackId(id));
    return handle;
  };

  const focus = (id: string) => {
    const target = find(id);
    if (!target) return;
    change(id, { minimised: false });
    raiseWindow(stackId(id));
    showWindow(target);
  };
  const focusNext = () => {
    const next = pageOfStack(topWindow());
    const target = find(next) ?? (topWindow() ? undefined : [...windows].reverse().find(({ minimised }) => !minimised));
    if (target) focus(target.key);
    else if (!windows.some(({ minimised }) => !minimised)) show({ id: null, key: '' }, { pathname: '/dashboard', search: '', hash: '' }, true);
  };
  const minimise = (id: string) => {
    if (!find(id)) return;
    change(id, { minimised: true });
    dropWindow(stackId(id));
    focusNext();
  };

  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    read: () => windows,
    setNavigate(navigate: MainNavigate) {
      navigateMain = navigate;
    },
    /** The address changed: by a window, by Back and Forward, or by a link outside of all windows. */
    mainMoved(location: MainLocation) {
      if (main?.key === location.key) return;
      main = location;
      const mark = readMark(location.state) ?? marks.get(location.key);
      if (mark?.id === null) {
        current = mark;
        return;
      }
      const marked = find(mark?.id ?? null);
      if (mark && marked) {
        current = mark;
        if (marked.handle.key() !== mark.key) marked.handle.follow(location, mark.key);
        change(marked.key, { minimised: false });
        raiseWindow(stackId(marked.key));
        return;
      }
      const target = windowTarget(location, opensInWindows);
      if (!target) return;
      const existing = find(target.key);
      if (!existing) {
        const key = open(location, target).key();
        current = { id: target.key, key };
        marks.set(location.key, current);
        return;
      }
      const place = existing.handle.router.state.location;
      change(existing.key, { minimised: false });
      raiseWindow(stackId(existing.key));
      current = { id: existing.key, key: place.key };
      if (samePlace(place, location)) marks.set(location.key, current);
      // The plain address of a page means "that window", wherever it is now.
      else if (location.pathname === pagePath(target.page) && !location.search && !location.hash) returnTo(existing, true);
      else {
        following.set(existing.key, location.key);
        existing.handle.go(location, location.state);
      }
    },
    open: (location: PageLocation) => navigateMain(pathOf(location)),
    focus,
    minimise,
    /** A click or the keyboard went into this window. */
    used(id: string) {
      const target = find(id);
      if (target && current.id !== id && !following.has(id)) showWindow(target);
    },
    /** What a click on its button in the bar does. */
    toggle(id: string) {
      if (topWindow() === stackId(id)) minimise(id);
      else focus(id);
    },
    maximise: (id: string, maximised: boolean) => change(id, { maximised }),
    setUnsaved: (id: string, unsaved: boolean) => change(id, { unsaved }),
    async close(id: string) {
      const target = find(id);
      if (!target) return;
      if (target.unsaved) {
        focus(id);
        if (!(await ask(target)) || !find(id)) return;
      } else if (target.minimised) focus(id);
      target.handle.close();
    },
    dispose() {
      for (const { handle } of windows) handle.dispose();
      windows = [];
      listeners.clear();
    },
  };
}
export type PageWorkspace = ReturnType<typeof createPageWorkspace>;
