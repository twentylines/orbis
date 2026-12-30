import { createPath, parsePath, resolvePath, type NavigateOptions, type RouteObject, type To } from 'react-router';
import type { DesktopWindowBounds } from '@runtipi/common/schemas';
import { setOpenPages } from '@/desktop/open-pages';
import type { Draft, Drafts } from '@/desktop/page-frame';
import { leaveForGood } from '@/lib/departure';
import { dropWindow, raiseWindow, topWindow, windowOrder } from '@/desktop/window-stack';
import { createPageHistory, sameMark, type Mark, type PageHistory, type Popped } from './page-history';
import { createPageRouter, type HistoryEntry, type PageRouterHandle } from './page-router';
import { pagePath, windowTarget, type PageId, type PageLocation, type WindowNames, type WindowTarget } from './page-registry';

export type PageWindow = WindowTarget & {
  /** `key` names what the window shows. This names the window itself: reopened, it is another one. */
  instance: string;
  handle: PageRouterHandle;
  minimised: boolean;
  maximised: boolean;
  unsaved: boolean;
  /** Where it was put. Without it the window chooses a place itself. */
  bounds?: DesktopWindowBounds;
  /** Set when the windows were arranged, so that this one goes there. */
  arranged?: DesktopWindowBounds;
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
/** What brings the windows back after a reload, from the lowest to the uppermost. */
export type SavedWindow = { place: PageLocation; minimised: boolean; maximised: boolean; bounds?: DesktopWindowBounds };
export type WindowStore = { read: () => SavedWindow[]; write: (windows: SavedWindow[]) => void };
const keptPages = 4;
const desktopPlace: PageLocation = { pathname: '/dashboard', search: '', hash: '' };

/** How theme.json calls this window. */
export const windowName = ({ page, category, app }: Pick<PageWindow, 'page' | 'category' | 'app'>) =>
  app ? 'app' : category ? `${page}.${category}` : page;
export const stackId = (id: string) => `page:${id}`;
export const pageOfStack = (id: string | null) => (id?.startsWith('page:') ? id.slice(5) : null);
const authPath = /^\/(?:login|register|reset-password|recovery)(?:\/|$)/;
const tabOf = ({ search }: PageLocation) => new URLSearchParams(search).get('tab');
/** Filters and other details of an address do not take an editor away. Another page or tab does. */
const survives = ({ keepsTabs, asksItself }: Draft, from: PageLocation, to: PageLocation) =>
  asksItself || (from.pathname === to.pathname && (keepsTabs || tabOf(from) === tabOf(to)));
const placeOf = ({ pathname, search, hash }: PageLocation): PageLocation => ({ pathname, search, hash });

/**
 * The open page windows. A window's own router loads its pages and decides where it is. The address bar shows the
 * window in use, and each entry of the browser's history belongs to one place in one window.
 */
export function createPageWorkspace({
  routes,
  opensInWindows,
  names = () => ({}),
  fills = () => false,
  ask,
  store,
}: {
  routes: RouteObject[];
  opensInWindows: (page: PageId) => boolean;
  /** What the theme calls its windows. */
  names?: () => WindowNames;
  /** Whether one page at a time fills the screen, so that there is always one. */
  fills?: () => boolean;
  /** Asked before windows with unsaved work go away. */
  ask: (titles: readonly string[]) => Promise<boolean>;
  store?: WindowStore;
}) {
  const targetOf = (location: PageLocation) => windowTarget(location, opensInWindows, names());
  let windows: readonly PageWindow[] = [];
  let history: PageHistory | null = null;
  let leave: Navigate = async () => undefined;
  let current: Mark = { window: null, key: '' };
  let place: PageLocation = desktopPlace;
  let opened = 0;
  /** Windows on their way to an entry the browser already shows, with the steps it took. */
  const following = new Map<string, number>();
  const drafts = new Map<string, { title: string; list: Map<string, Draft>; face: Drafts }>();
  const listeners = new Set<() => void>();

  let saving = false;
  const save = () => {
    if (saving || !store) return;
    saving = true;
    queueMicrotask(() => {
      saving = false;
      if (!history) return;
      const depth = (id: string) => windowOrder().indexOf(stackId(id));
      store.write(
        [...windows]
          .sort((left, right) => depth(left.key) - depth(right.key))
          .map(({ handle, minimised, maximised, bounds }) => ({
            place: placeOf(handle.router.state.location),
            minimised,
            maximised,
            ...(bounds && { bounds }),
          })),
      );
    });
  };
  const publish = (next = windows) => {
    windows = next;
    save();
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
    const title = targetOf(location)?.title;
    if (title && !target.app) change(id, { title });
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

  const unsavedOf = () => [...drafts].flatMap(([owner, { title, list }]) => (list.size > 0 ? [find(owner)?.title ?? title] : []));
  /** One list of unsaved work per window, whoever holds it. */
  const draftsOf = (owner: string, title: string): Drafts => {
    const known = drafts.get(owner);
    if (known) {
      known.title = title;
      return known.face;
    }
    const list = new Map<string, Draft>();
    const face: Drafts = {
      set(id, draft) {
        if (draft) list.set(id, draft);
        else list.delete(id);
        change(owner, { unsaved: list.size > 0 });
        publish();
      },
      mayDiscard: async () => !list.size || ask([find(owner)?.title ?? title]),
    };
    drafts.set(owner, { title, list, face });
    return face;
  };

  const open = (location: PageLocation & { state?: unknown }, target: WindowTarget, back: Partial<PageWindow> = {}) => {
    const id = target.key;
    const handle = createPageRouter(routes, location, {
      belongs: (next) => targetOf(next)?.key === id,
      openElsewhere: (next, options) => void navigate(next, options),
      step: (delta) => step(id, delta),
      moved: (next, action) => moved(id, next, action),
      holds: (from, to) => [...(drafts.get(id)?.list.values() ?? [])].some((draft) => !survives(draft, from, to)),
      ask: () => {
        const asking = find(id);
        if (asking) {
          bring(asking);
          // The browser may already show where it would go, and that entry has to stay as it is.
          if (!following.has(id)) show(asking);
        }
        return ask([asking?.title ?? target.title]);
      },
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
      ...back,
    };
    publish([...windows, created]);
    if (!created.minimised) raiseWindow(stackId(id));
    if (fills()) queueMicrotask(forgetOldest);
    return created;
  };

  /** Nobody closes a page that fills the screen, so only the last few stay as they were left. */
  const forgetOldest = () => {
    const depth = ({ key }: PageWindow) => windowOrder().indexOf(stackId(key));
    const idle = windows.filter(({ instance, unsaved, key }) => instance !== current.window && !unsaved && !following.has(key));
    for (const { key } of idle.sort((left, right) => depth(left) - depth(right)).slice(0, Math.max(0, windows.length - keptPages))) remove(key);
  };

  /** Goes to an address, in the window it belongs to. */
  const navigate: Navigate = async (to, options = {}) => {
    if (typeof to === 'number') return history?.go(to);
    if (to === null) return leave(to, options);
    const location = placeOf(resolvePath(typeof to === 'string' ? parsePath(to) : to, place.pathname));
    const target = targetOf(location);
    if (!target) {
      if (!authPath.test(location.pathname) && !(await mayLeave())) return;
      return leave(to, options);
    }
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
        following.set(marked.key, (following.get(marked.key) ?? 0) + delta);
        // A window forgets the places it replaced. The address then says where to go.
        if (!marked.handle.follow(mark.key)) {
          if (createPath(marked.handle.router.state.location) === createPath(next)) {
            following.delete(marked.key);
            write('replace', marked);
          } else marked.handle.go(next, { state, replace: true });
        }
      }
      publish();
      return true;
    }
    const target = targetOf(next);
    if (!target) {
      if (!unsavedOf().length || authPath.test(next.pathname)) return false;
      void mayLeave().then((agreed) => {
        if (agreed) void leave(createPath(next), { replace: true, state });
        else history?.undo(delta, () => write('replace', findInstance(current.window) ?? null));
      });
      return true;
    }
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
      following.set(existing.key, (following.get(existing.key) ?? 0) + delta);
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
    else if (fills()) void navigate(desktopPlace, { replace: true });
    else if (!windows.some(({ minimised }) => !minimised)) write('replace', null);
  };
  const minimise = (id: string) => {
    if (!find(id)) return;
    change(id, { minimised: true });
    dropWindow(stackId(id));
    focusNext();
  };
  const mayLeave = async () => {
    const unsaved = unsavedOf();
    if (!unsaved.length) return true;
    const agreed = await ask(unsaved);
    if (agreed) leaveForGood();
    return agreed;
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
    /** The window whose place the address shows. */
    front: () => findInstance(current.window)?.key ?? null,
    unsaved: () => unsavedOf().length > 0,
    /** Takes over the address and the browser's history from the document's router, until the returned call. */
    attach(browser: BrowserRouter, { reloaded = false, start: wanted }: { reloaded?: boolean; start?: PageLocation | null } = {}) {
      const navigateBrowser = browser.navigate;
      leave = (to, options) => navigateBrowser.call(browser, to, options);
      history = createPageHistory(popped);
      const { pathname, search, hash } = window.location;
      const start = wanted ?? { pathname, search, hash };
      const target = targetOf(start);
      const saved = store?.read() ?? [];
      // A reload always comes back at Home. The windows know better where it was.
      const unasked = reloaded && !wanted && saved.length > 0 && createPath(start) === desktopPlace.pathname;
      for (const { place: at, ...back } of saved) {
        const before = targetOf(at);
        if (!before || find(before.key)) continue;
        if (!unasked && before.key === target?.key) open({ ...start, state: history.state() }, before, { ...back, minimised: false });
        else open(at, before, back);
      }
      if (unasked) write('replace', find(pageOfStack(topWindow())) ?? null);
      else if (target) {
        const first = find(target.key) ?? open({ ...start, state: history.state() }, target);
        bring(first);
        write('replace', first);
      }
      browser.navigate = navigate;
      // An address with a loader would load again, and fail outside of all windows, whenever Orbis refreshes the document.
      if (pathname.split('/').filter(Boolean).length > 1)
        void leave(desktopPlace, { replace: true, preventScrollReset: true }).then(() => {
          const shown = findInstance(current.window);
          if (history && browser.navigate === navigate) write('replace', shown ?? null);
        });
      if (fills() && !current.window) void navigate(desktopPlace, { replace: true });
      const stopRefresh = browser.subscribe(({ revalidation }) => {
        if (revalidation !== 'loading') return;
        for (const { handle } of windows) if (handle.router.state.revalidation === 'idle') void handle.router.revalidate();
      });
      const stopSharing = setOpenPages({
        place: () => place,
        leave(from, to) {
          for (const window of windows) if (window.handle.router.state.location.pathname === from) window.handle.leave(resolvePath(to));
        },
        mayLeave,
        unsaved: () => unsavedOf().length > 0,
        drafts: draftsOf,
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
      if (topWindow() === stackId(id) && !fills()) minimise(id);
      else focus(id);
    },
    maximise: (id: string, maximised: boolean) => change(id, { maximised }),
    /** Lays windows out. None of them stays minimised or maximised. */
    arrange(places: ReadonlyMap<string, DesktopWindowBounds>) {
      publish(
        windows.map((item) => {
          const arranged = places.get(item.key);
          return arranged ? { ...item, arranged, minimised: false, maximised: false } : item;
        }),
      );
    },
    /** What the page of this window is about, once it is known. */
    named: (id: string, title: string) => change(id, { title }),
    /** Reads one window again, or all of them. */
    refresh(id?: string) {
      for (const { key, handle } of windows) if (id === undefined || key === id) void handle.router.revalidate();
    },
    /** The place and size a person gave it. */
    placed: (id: string, bounds: DesktopWindowBounds) => change(id, { bounds }),
    drafts: draftsOf,
    mayLeave,
    async close(id: string) {
      const target = find(id);
      if (!target) return;
      if (target.unsaved) {
        focus(id);
        if (!(await ask([target.title])) || find(id)?.instance !== target.instance) return;
        target.handle.close(true);
        return;
      }
      if (target.minimised) focus(id);
      target.handle.close();
    },
  };
}
export type PageWorkspace = ReturnType<typeof createPageWorkspace>;
