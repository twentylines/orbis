import { createPath, parsePath, resolvePath, type NavigateOptions, type RouteObject, type To } from 'react-router';
import { setOpenPages } from '@/desktop/open-pages';
import { dropWindow, raiseWindow, topWindow } from '@/desktop/window-stack';
import { createPageHistory, sameMark, type Mark, type PageHistory, type Popped } from './page-history';
import { createPageRouter, type HistoryEntry, type PageRouterHandle } from './page-router';
import { pagePath, windowTarget, type PageId, type PageLocation, type WindowTarget } from './page-registry';

export type PageWindow = WindowTarget & {
  /** `key` names what the window shows. This names the window itself: reopened, it is another one. */
  instance: string;
  handle: PageRouterHandle;
  minimised: boolean;
  maximised: boolean;
  unsaved: boolean;
  /** Counts up, so that each new window can start a little further down. */
  order: number;
};
type Navigate = (to: To | number | null, options?: NavigateOptions) => Promise<void>;
/** The router of the document. It stays where it was and lends the workspace its `navigate`. */
export type BrowserRouter = {
  navigate: Navigate;
  state: { location: PageLocation; revalidation: string };
  subscribe: (listener: (state: { revalidation: string }) => void) => () => void;
};
const desktopPlace: PageLocation = { pathname: '/dashboard', search: '', hash: '' };

export const stackId = (id: string) => `page:${id}`;
export const pageOfStack = (id: string | null) => (id?.startsWith('page:') ? id.slice(5) : null);
const placeOf = ({ pathname, search, hash }: PageLocation): PageLocation => ({ pathname, search, hash });

/**
 * The open page windows. A window's own router loads its pages and decides where it is. The address bar shows the
 * window in use, and each entry of the browser's history belongs to one place in one window.
 */
export function createPageWorkspace({
  routes,
  opensInWindows,
  ask,
}: {
  routes: RouteObject[];
  opensInWindows: (page: PageId) => boolean;
  /** Asked before windows with unsaved work go away. */
  ask: (windows: readonly PageWindow[]) => Promise<boolean>;
}) {
  let windows: readonly PageWindow[] = [];
  let history: PageHistory | null = null;
  let leave: Navigate = async () => undefined;
  let current: Mark = { window: null, key: '' };
  let place: PageLocation = desktopPlace;
  let opened = 0;
  /** Windows on their way to an entry the browser already shows, with the steps it took. */
  const following = new Map<string, number>();
  const drafts = new Map<string, Set<string>>();
  const listeners = new Set<() => void>();

  const publish = (next = windows) => {
    windows = next;
    for (const listener of listeners) listener();
  };
  const find = (id: string | null) => windows.find(({ key }) => key === id);
  const findInstance = (id: string | null) => windows.find(({ instance }) => instance === id);
  const change = (id: string, values: Partial<PageWindow>) => {
    const target = find(id);
    if (!target || Object.entries(values).every(([name, value]) => target[name as keyof PageWindow] === value)) return;
    publish(windows.map((item) => (item.key === id ? { ...item, ...values } : item)));
  };
  const markOf = (target: PageWindow): Mark => ({ window: target.instance, key: target.handle.key() });
  const write = (how: 'push' | 'replace', target: PageWindow | null) => {
    const location = target?.handle.router.state.location;
    current = target ? markOf(target) : { window: null, key: '' };
    place = location ? placeOf(location) : desktopPlace;
    history?.[how](place, current, location?.state ?? null);
    publish();
  };
  const bring = (target: PageWindow) => {
    change(target.key, { minimised: false });
    raiseWindow(stackId(target.key));
  };
  const show = (target: PageWindow) => {
    if (!sameMark(current, markOf(target))) write('replace', target);
  };

  const moved = (id: string, location: HistoryEntry, action: 'PUSH' | 'REPLACE' | 'POP') => {
    const target = find(id);
    if (!target) return;
    const title = windowTarget(location, opensInWindows)?.title;
    if (title) change(id, { title });
    const arrived = following.delete(id);
    if (current.window === target.instance) write(action === 'PUSH' && !arrived ? 'push' : 'replace', target);
  };
  const remove = (id: string) => {
    const target = find(id);
    if (!target) return;
    publish(windows.filter(({ key }) => key !== id));
    following.delete(id);
    drafts.delete(id);
    dropWindow(stackId(id));
    focusNext();
    queueMicrotask(target.handle.dispose);
  };
  const step = (id: string, delta: number) => {
    const target = find(id);
    if (!target || !delta) return;
    const key = target.handle.keyAt(delta);
    const distance = key === undefined ? delta : history?.distance({ window: target.instance, key }, Math.sign(delta));
    if (distance && history?.canGo(distance)) history.go(distance);
    else if (key !== undefined) target.handle.pop(delta);
  };
  const stayed = (id: string) => {
    const target = find(id);
    const delta = following.get(id);
    following.delete(id);
    if (!target) return;
    if (delta) history?.undo(delta, () => write('replace', target));
    else if (current.window === target.instance) write('replace', target);
  };

  const open = (location: PageLocation & { state?: unknown }, target: WindowTarget) => {
    const id = target.key;
    const handle = createPageRouter(routes, location, {
      belongs: (next) => windowTarget(next, opensInWindows)?.key === id,
      openElsewhere: (next, options) => void navigate(next, options),
      step: (delta) => step(id, delta),
      moved: (next, action) => moved(id, next, action),
      stayed: () => stayed(id),
      closed: () => remove(id),
    });
    const created: PageWindow = {
      ...target,
      instance: `${id}~${Math.random().toString(36).slice(2, 10)}`,
      handle,
      minimised: false,
      maximised: false,
      unsaved: false,
      order: opened++,
    };
    publish([...windows, created]);
    raiseWindow(stackId(id));
    return created;
  };

  /** Goes to an address, in the window it belongs to. */
  const navigate: Navigate = async (to, options = {}) => {
    if (typeof to === 'number') return history?.go(to);
    if (to === null) return leave(to, options);
    const location = placeOf(resolvePath(typeof to === 'string' ? parsePath(to) : to, place.pathname));
    const target = windowTarget(location, opensInWindows);
    if (!target) return leave(to, options);
    const existing = find(target.key);
    if (!existing) return write(options.replace ? 'replace' : 'push', open({ ...location, state: options.state }, target));
    bring(existing);
    if (createPath(existing.handle.router.state.location) === createPath(location)) return show(existing);
    // From here on the window's own step is what the address follows.
    current = markOf(existing);
    existing.handle.go(location, { state: options.state, replace: options.replace });
  };

  const popped = ({ place: next, mark, state, delta }: Popped) => {
    if (mark?.window === null) {
      current = mark;
      place = next;
      publish();
      return true;
    }
    const marked = mark && findInstance(mark.window);
    if (mark && marked) {
      // Going to another window rewrites an entry, so two in a row can be the same place.
      if (sameMark(mark, current) && delta && history?.canGo(Math.sign(delta))) {
        history.go(Math.sign(delta));
        return true;
      }
      current = mark;
      place = next;
      bring(marked);
      if (marked.handle.key() !== mark.key) {
        following.set(marked.key, delta);
        marked.handle.follow(mark.key);
      }
      publish();
      return true;
    }
    const target = windowTarget(next, opensInWindows);
    if (!target) return false;
    const existing = find(target.key);
    if (!existing) {
      write('replace', open({ ...next, state }, target));
      return true;
    }
    bring(existing);
    current = markOf(existing);
    if (createPath(existing.handle.router.state.location) === createPath(next)) write('replace', existing);
    else {
      place = next;
      following.set(existing.key, delta);
      existing.handle.go(next, { state });
    }
    return true;
  };

  const focus = (id: string) => {
    const target = find(id);
    if (!target) return;
    bring(target);
    show(target);
  };
  const focusNext = () => {
    const next = pageOfStack(topWindow());
    const target = find(next) ?? (topWindow() ? undefined : [...windows].reverse().find(({ minimised }) => !minimised));
    if (target) focus(target.key);
    else if (!windows.some(({ minimised }) => !minimised)) write('replace', null);
  };
  const minimise = (id: string) => {
    if (!find(id)) return;
    change(id, { minimised: true });
    dropWindow(stackId(id));
    focusNext();
  };
  const mayLeave = async () => {
    const unsaved = windows.filter((window) => window.unsaved);
    return !unsaved.length || ask(unsaved);
  };

  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    read: () => windows,
    place: () => place,
    /** Takes over the address and the browser's history from the document's router, until the returned call. */
    attach(browser: BrowserRouter) {
      const navigateBrowser = browser.navigate;
      leave = (to, options) => navigateBrowser.call(browser, to, options);
      history = createPageHistory(popped);
      const { pathname, search, hash } = window.location;
      const start = { pathname, search, hash };
      const target = windowTarget(start, opensInWindows);
      if (target) write('replace', open({ ...start, state: history.state() }, target));
      browser.navigate = navigate;
      // An address with a loader would load again, and fail outside of all windows, whenever Orbis refreshes the document.
      if (pathname.split('/').filter(Boolean).length > 1)
        void leave(desktopPlace, { replace: true, preventScrollReset: true }).then(() => {
          const shown = findInstance(current.window);
          if (history && browser.navigate === navigate) write('replace', shown ?? null);
        });
      const stopRefresh = browser.subscribe(({ revalidation }) => {
        if (revalidation !== 'loading') return;
        for (const { handle } of windows) if (handle.router.state.revalidation === 'idle') void handle.router.revalidate();
      });
      const stopSharing = setOpenPages({
        place: () => place,
        leave(from, to) {
          for (const window of windows)
            if (window.handle.router.state.location.pathname === from) window.handle.go(resolvePath(to), { replace: true });
        },
        mayLeave,
      });
      return () => {
        stopSharing();
        stopRefresh();
        history?.dispose();
        history = null;
        browser.navigate = navigateBrowser;
        for (const { key, handle } of windows) {
          dropWindow(stackId(key));
          handle.dispose();
        }
        windows = [];
        following.clear();
        drafts.clear();
        const shown = createPath(window.location);
        if (shown !== createPath(browser.state.location)) void leave(shown, { replace: true });
      };
    },
    navigate,
    /** The page wherever it is now, or at its start when it is not open. */
    openPage(page: PageId) {
      const existing = find(page);
      if (existing) focus(page);
      else void navigate(pagePath(page));
    },
    focus,
    minimise,
    /** A click or the keyboard went into this window. */
    used(id: string) {
      const target = find(id);
      if (!target) return;
      raiseWindow(stackId(id));
      if (current.window !== target.instance && !following.has(id)) show(target);
    },
    /** What a click on its button in the bar does. */
    toggle(id: string) {
      if (topWindow() === stackId(id)) minimise(id);
      else focus(id);
    },
    maximise: (id: string, maximised: boolean) => change(id, { maximised }),
    /** Any form or editor can hold unsaved work. The window counts them. */
    setUnsaved(id: string, draft: string, unsaved: boolean) {
      const list = drafts.get(id) ?? new Set();
      if (unsaved) list.add(draft);
      else list.delete(draft);
      drafts.set(id, list);
      change(id, { unsaved: list.size > 0 });
    },
    mayLeave,
    async close(id: string) {
      const target = find(id);
      if (!target) return;
      if (target.unsaved) {
        focus(id);
        if (!(await ask([target])) || find(id)?.instance !== target.instance) return;
        target.handle.close(true);
        return;
      }
      if (target.minimised) focus(id);
      target.handle.close();
    },
  };
}
export type PageWorkspace = ReturnType<typeof createPageWorkspace>;
