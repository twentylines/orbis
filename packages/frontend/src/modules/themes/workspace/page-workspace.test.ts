import { createBrowserRouter, redirect, type RouteObject, type To } from 'react-router';
import { afterEach, expect, it, vi } from 'vitest';
import { discardThen, openPages } from '@/desktop/open-pages';
import type { Draft } from '@/desktop/page-frame';
import { leavingForGood } from '@/lib/departure';
import { startWindowStack, topWindow } from '@/desktop/window-stack';
import type { WindowNames } from './page-registry';
import { createPageWorkspace, type BrowserRouter, type SavedWindow } from './page-workspace';

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
let stop: (() => void) | undefined;
afterEach(async () => {
  stop?.();
  stop = undefined;
  await settle();
});

type Ask = (titles: readonly string[]) => Promise<boolean>;
type Extra = { saved?: SavedWindow[]; reloaded?: boolean; first?: string; names?: WindowNames; sends?: Record<string, string>; fills?: boolean };
async function start(
  at = '/dashboard',
  ask: Ask = async () => true,
  { saved = [], reloaded, first, names = {}, sends = {}, fills = false }: Extra = {},
) {
  const loads: string[] = [];
  const documentLoads: string[] = [];
  const failing = new Set<string>();
  const kept: SavedWindow[] = [];
  const load =
    (list: string[]) =>
    ({ request }: { request: Request }) => {
      const { pathname, search } = new URL(request.url);
      if (failing.has(pathname)) throw new Error('The server is away.');
      list.push(pathname + search);
      const to = sends[pathname];
      if (to) throw redirect(to);
      return null;
    };
  const routes: RouteObject[] = [{ path: '*', element: null, loader: load(loads) }];
  window.history.pushState(null, '', at);
  const browser = createBrowserRouter([{ path: '*', element: null, loader: load(documentLoads) }]);
  await settle();
  const endStack = startWindowStack();
  const workspace = createPageWorkspace({
    routes,
    opensInWindows: (page) => page === 'settings',
    ask,
    names: () => names,
    fills: () => fills,
    store: { read: () => saved, write: (windows) => kept.splice(0, kept.length, ...windows) },
  });
  const detach = workspace.attach(browser as unknown as BrowserRouter, {
    reloaded,
    start: first ? { pathname: first, search: '', hash: '' } : null,
  });
  stop = () => {
    detach();
    endStack();
    browser.dispose();
  };
  await settle();
  if (!first) loads.length = 0;
  documentLoads.length = 0;
  const window_ = (key: string) => workspace.read().find((item) => item.key === key);
  const after = async (action: unknown) => {
    await action;
    await settle();
  };
  return {
    workspace,
    browser,
    loads,
    documentLoads,
    failing,
    kept,
    detach,
    draft: (key: string, id: string, draft: Draft | null = {}) => workspace.drafts(key, key).set(id, draft),
    place: () => window.location.pathname + window.location.search,
    keys: () => workspace.read().map(({ key }) => key),
    window: window_,
    go: (to: string, options?: object) => after(browser.navigate(to, options)),
    back: (steps = -1) => after(window.history.go(steps)),
    inside: (key: string, to: To | number, options?: object) => after(window_(key)?.handle.router.navigate(to as To, options)),
    openPage: (page: 'store' | 'apps') => after(workspace.openPage(page)),
    at: (key: string) => {
      const location = window_(key)?.handle.router.state.location;
      return location && location.pathname + location.search;
    },
  };
}

it('opens each page once and brings it back where it was', async () => {
  const desk = await start('/app-store');
  await desk.inside('store', '/app-store/store/immich');
  expect(desk.place()).toBe('/app-store/store/immich');
  await desk.go('/monitor');
  expect(desk.keys()).toEqual(['store', 'monitor']);
  await desk.openPage('store');
  expect(desk.keys()).toEqual(['store', 'monitor']);
  expect(desk.at('store')).toBe('/app-store/store/immich');
  expect(desk.place()).toBe('/app-store/store/immich');
  expect(topWindow()).toBe('page:store');
});

it('always shows one page where pages fill the screen, and forgets those left longest ago', async () => {
  const desk = await start('/dashboard', undefined, { fills: true });
  expect(desk.workspace.front()).toBe('home');
  for (const place of ['/app-store', '/apps', '/monitor', '/settings']) await desk.go(place);
  expect(desk.workspace.front()).toBe('settings');
  expect(desk.keys()).toEqual(['store', 'apps', 'monitor', 'settings']);
  desk.workspace.toggle('settings');
  expect(desk.window('settings')?.minimised).toBe(false);
  await desk.back();
  expect(desk.workspace.front()).toBe('monitor');
});

it('keeps unsaved work of a page that is out of sight', async () => {
  const desk = await start('/settings', undefined, { fills: true });
  desk.draft('settings', 'form');
  for (const place of ['/app-store', '/apps', '/monitor', '/dashboard']) await desk.go(place);
  expect(desk.keys()).toContain('settings');
});

it('goes to the list when something asks for the list', async () => {
  const desk = await start('/apps/removed');
  await desk.go('/apps', { replace: true });
  expect(desk.at('apps')).toBe('/apps');
  expect(desk.place()).toBe('/apps');
});

it('takes a window away from an app that was removed, also in the background', async () => {
  const desk = await start('/apps/removed');
  await desk.go('/monitor');
  openPages()?.leave('/apps/removed', '/apps');
  await settle();
  expect(desk.at('apps')).toBe('/apps');
  expect(desk.place()).toBe('/monitor');
  expect(topWindow()).toBe('page:monitor');
});

it('opens a link to another page in its own window', async () => {
  const desk = await start('/dashboard');
  await desk.inside('home', '/apps/store/immich');
  expect(desk.keys()).toEqual(['home', 'apps']);
  expect(desk.at('home')).toBe('/dashboard');
  expect(desk.at('apps')).toBe('/apps/store/immich');
});

it('gives categories their own windows where the look asks for it', async () => {
  const desk = await start('/settings');
  await desk.inside('settings', '/settings?tab=security');
  await desk.inside('settings', '/settings?tab=general');
  await desk.go('/monitor?section=usage');
  expect(desk.keys()).toEqual(['settings', 'settings.security', 'settings.general', 'monitor']);
  expect(desk.workspace.read().map(({ title }) => title)).toEqual(['Settings', 'Security', 'General', 'Monitor']);
});

it('loads each page once and never because the address follows a window', async () => {
  const desk = await start('/app-store');
  await desk.inside('store', '/app-store/store/immich');
  await desk.go('/monitor');
  desk.workspace.used('store');
  await settle();
  desk.workspace.toggle('monitor');
  await desk.back();
  expect(desk.loads).toEqual(['/app-store/store/immich', '/monitor']);
  expect(desk.documentLoads).toEqual([]);
});

it('keeps a page that cannot load inside its window', async () => {
  const desk = await start('/apps/store/immich/edit');
  await desk.go('/monitor');
  desk.failing.add('/apps/store/immich/edit');
  desk.workspace.focus('apps');
  await settle();
  expect(desk.browser.state.errors).toBeNull();
  await desk.browser.revalidate();
  await settle();
  expect(desk.browser.state.errors).toBeNull();
  expect(desk.keys()).toEqual(['apps', 'monitor']);
  expect(desk.place()).toBe('/apps/store/immich/edit');
});

it('goes back to the window and place a history entry belongs to', async () => {
  const desk = await start('/app-store');
  await desk.inside('store', '/app-store/store/immich');
  await desk.go('/monitor');
  await desk.back();
  expect(topWindow()).toBe('page:store');
  expect(desk.at('store')).toBe('/app-store/store/immich');
  await desk.back();
  expect(desk.at('store')).toBe('/app-store');
  expect(desk.place()).toBe('/app-store');
  expect(desk.keys()).toEqual(['store', 'monitor']);
  await desk.back(2);
  expect(topWindow()).toBe('page:monitor');
});

it('never shows one app under the address of another', async () => {
  const desk = await start('/dashboard');
  await desk.inside('home', '/apps/store/a');
  await desk.inside('apps', '/apps/store/a?tab=logs');
  await desk.workspace.close('apps');
  await settle();
  await desk.inside('home', '/apps/store/b');
  const seen: (string | undefined)[] = [];
  for (let step = 0; step < 2; step++) {
    await desk.back();
    const top = desk.workspace.read().find(({ key }) => `page:${key}` === topWindow());
    seen.push(top && desk.at(top.key));
    expect(top && desk.at(top.key)).toBe(desk.place());
  }
  expect(seen).toContain('/apps/store/a');
});

it('takes the browser along when a page goes back by itself', async () => {
  const desk = await start('/apps');
  await desk.inside('apps', '/apps/store/immich');
  await desk.inside('apps', '/apps/store/immich?tab=logs');
  await desk.inside('apps', -2);
  expect(desk.at('apps')).toBe('/apps');
  expect(desk.place()).toBe('/apps');
  await desk.back(1);
  expect(desk.at('apps')).toBe('/apps/store/immich');
  await desk.back(1);
  expect(desk.at('apps')).toBe('/apps/store/immich?tab=logs');
});

it('shows the address of the window that was used last', async () => {
  const desk = await start('/app-store');
  await desk.go('/monitor');
  desk.workspace.used('store');
  await settle();
  expect(desk.place()).toBe('/app-store');
  desk.workspace.toggle('monitor');
  await settle();
  expect(desk.place()).toBe('/monitor');
});

it('minimises without closing and falls back to the next window, then to the empty desktop', async () => {
  const desk = await start('/app-store');
  await desk.go('/monitor');
  desk.workspace.toggle('monitor');
  await settle();
  expect(topWindow()).toBe('page:store');
  desk.workspace.minimise('store');
  await settle();
  expect(desk.keys()).toEqual(['store', 'monitor']);
  expect(desk.place()).toBe('/dashboard');
  await desk.go('/dashboard');
  expect(desk.keys()).toEqual(['store', 'monitor', 'home']);
});

it('asks once before it closes unsaved work, also when the page would ask too', async () => {
  const ask = vi.fn(async (_titles: readonly string[]) => false);
  const desk = await start('/settings', ask);
  desk.draft('settings', 'form');
  desk.draft('settings', 'editor');
  desk.draft('settings', 'form', null);
  expect(desk.window('settings')?.unsaved).toBe(true);
  desk.window('settings')?.handle.router.getBlocker('draft', () => true);
  await desk.workspace.close('settings');
  await settle();
  expect(ask).toHaveBeenCalledOnce();
  expect(desk.keys()).toEqual(['settings']);
  ask.mockResolvedValue(true);
  await desk.workspace.close('settings');
  await settle();
  expect(desk.keys()).toEqual([]);
});

it('asks about all unsaved work before the session ends', async () => {
  const ask = vi.fn(async (titles: readonly string[]) => titles.length > 5);
  const desk = await start('/apps', ask);
  expect(await openPages()?.mayLeave()).toBe(true);
  await desk.go('/settings?tab=general');
  desk.draft('settings.general', 'form');
  desk.draft('apps', 'editor');
  expect(await openPages()?.mayLeave()).toBe(false);
  expect([...(ask.mock.calls[0]?.[0] ?? [])].sort()).toEqual(['Apps', 'General']);
});

it('puts the address back when a page refuses to leave', async () => {
  const desk = await start('/apps');
  await desk.inside('apps', '/apps/create');
  const router = desk.window('apps')?.handle.router;
  router?.getBlocker('draft', () => true);
  await desk.back();
  const held = router?.state.blockers.get('draft');
  expect(held?.state).toBe('blocked');
  held?.reset?.();
  await settle();
  expect(desk.at('apps')).toBe('/apps/create');
  expect(desk.place()).toBe('/apps/create');
  await desk.back();
  router?.state.blockers.get('draft')?.proceed?.();
  await settle();
  expect(desk.at('apps')).toBe('/apps');
  expect(desk.place()).toBe('/apps');
});

it('leaves other addresses to the document and hands the page back at the end', async () => {
  const desk = await start('/app-store');
  await desk.go('/monitor?section=usage');
  desk.detach();
  await settle();
  expect(desk.browser.state.location.pathname + desk.browser.state.location.search).toBe('/monitor?section=usage');
  expect(openPages()).toBeNull();
  await desk.go('/login');
  expect(desk.place()).toBe('/login');
});

it('asks once before any step takes unsaved work away, and stays when told to', async () => {
  const ask = vi.fn(async (_titles: readonly string[]) => false);
  const desk = await start('/apps', ask);
  await desk.inside('apps', '/apps/store/immich');
  await desk.inside('apps', '/apps/store/immich?tab=user-config');
  const here = '/apps/store/immich?tab=user-config';
  desk.draft('apps', 'compose');
  const steps = [
    () => desk.inside('apps', '/apps/store/immich?tab=logs', { replace: true }),
    () => desk.inside('apps', '/apps/store/other'),
    () => desk.go('/apps'),
    () => desk.back(),
    () => desk.inside('apps', -1),
  ];
  for (const [index, step] of steps.entries()) {
    await step();
    expect(ask).toHaveBeenCalledTimes(index + 1);
    expect(desk.at('apps')).toBe(here);
    expect(desk.place()).toBe(here);
  }
  await desk.inside('apps', `${here}&filter=x`, { replace: true });
  expect(ask).toHaveBeenCalledTimes(steps.length);
  ask.mockResolvedValue(true);
  await desk.back();
  expect(desk.at('apps')).toBe('/apps/store/immich');
  expect(desk.place()).toBe('/apps/store/immich');
});

it('lets notes stay on the page while only its tab changes', async () => {
  const ask = vi.fn(async (_titles: readonly string[]) => false);
  const desk = await start('/apps/store/immich', ask);
  desk.draft('apps', 'notes', { keepsTabs: true });
  await desk.inside('apps', '/apps/store/immich?tab=logs');
  expect(desk.at('apps')).toBe('/apps/store/immich?tab=logs');
  expect(ask).not.toHaveBeenCalled();
  await desk.inside('apps', '/apps');
  expect(ask).toHaveBeenCalledOnce();
  expect(desk.at('apps')).toBe('/apps/store/immich?tab=logs');
});

it('asks once although several steps come while the question is open, and takes the last', async () => {
  let answer: (agreed: boolean) => void = () => undefined;
  const ask = vi.fn(
    () =>
      new Promise<boolean>((resolve) => {
        answer = resolve;
      }),
  );
  const desk = await start('/apps/store/immich', ask);
  desk.draft('apps', 'form');
  await desk.go('/apps/store/other');
  await desk.go('/apps');
  expect(ask).toHaveBeenCalledOnce();
  answer(true);
  await settle();
  expect(desk.at('apps')).toBe('/apps');
  expect(desk.place()).toBe('/apps');
});

it('asks before the browser goes back out of the workspace, but never on the way to sign in', async () => {
  const ask = vi.fn(async (_titles: readonly string[]) => false);
  const desk = await start('/playground', ask);
  await desk.go('/apps');
  desk.draft('apps', 'form');
  await desk.back();
  expect(ask).toHaveBeenCalledOnce();
  expect(desk.place()).toBe('/apps');
  expect(desk.browser.state.location.pathname).toBe('/playground');
  await desk.go('/login');
  expect(ask).toHaveBeenCalledOnce();
  expect(desk.browser.state.location.pathname).toBe('/login');
});

it('never asks when the page is gone because its app was removed', async () => {
  const ask = vi.fn(async (_titles: readonly string[]) => false);
  const desk = await start('/apps/removed', ask);
  desk.draft('apps', 'form');
  openPages()?.leave('/apps/removed', '/apps');
  await settle();
  expect(ask).not.toHaveBeenCalled();
  expect(desk.at('apps')).toBe('/apps');
});

it('guards the settings of an app window with the same list', async () => {
  const ask = vi.fn(async (_titles: readonly string[]) => false);
  const desk = await start('/dashboard', ask);
  const close = vi.fn();
  discardThen([{ urn: 'a:store', name: 'Immich' }], close);
  await settle();
  expect(close).toHaveBeenCalledOnce();
  openPages()?.drafts('app:a:store', 'Immich').set('form', {});
  expect(desk.workspace.unsaved()).toBe(true);
  discardThen([{ urn: 'a:store', name: 'Immich' }], close);
  await settle();
  expect(ask).toHaveBeenCalledWith(['Immich']);
  expect(close).toHaveBeenCalledOnce();
  expect(leavingForGood()).toBe(false);
  ask.mockResolvedValue(true);
  expect(await openPages()?.mayLeave()).toBe(true);
  expect(leavingForGood()).toBe(true);
});

it('shows the address of an entry whose place the window has replaced', async () => {
  const desk = await start('/apps');
  await desk.inside('apps', '/apps/store/a');
  await desk.go('/monitor');
  await desk.inside('apps', '/apps/store/b', { replace: true });
  expect(desk.at('apps')).toBe('/apps/store/b');
  await desk.back();
  expect(topWindow()).toBe('page:apps');
  expect(desk.at('apps')).toBe(desk.place());
  await desk.back();
  expect(desk.at('apps')).toBe('/apps');
  expect(desk.place()).toBe('/apps');
});

it('opens the page a loader sends to in the window it belongs to', async () => {
  const desk = await start('/app-store', undefined, { sends: { '/app-store/store/immich': '/apps/store/immich' } });
  await desk.inside('store', '/app-store/store/immich');
  expect(desk.at('store')).toBe('/app-store');
  expect(desk.at('apps')).toBe('/apps/store/immich');
  expect(desk.place()).toBe('/apps/store/immich');
  await desk.workspace.close('store');
  await settle();
  await desk.go('/app-store/store/immich');
  expect(desk.keys()).toEqual(['apps']);
  expect(topWindow()).toBe('page:apps');
});

const saved = (pathname: string, more: Partial<SavedWindow> = {}): SavedWindow => ({
  place: { pathname, search: '', hash: '' },
  minimised: false,
  maximised: false,
  ...more,
});

it('brings the windows back after a reload, in their order and places', async () => {
  const bounds = { x: 10, y: 20, width: 500, height: 400 };
  const desk = await start('/dashboard', undefined, {
    reloaded: true,
    saved: [saved('/monitor', { minimised: true }), saved('/apps/store/immich', { bounds }), saved('/settings', { maximised: true })],
  });
  expect(desk.keys()).toEqual(['monitor', 'apps', 'settings']);
  expect(desk.window('monitor')?.minimised).toBe(true);
  expect(desk.window('apps')?.bounds).toEqual(bounds);
  expect(desk.window('settings')?.maximised).toBe(true);
  expect(topWindow()).toBe('page:settings');
  expect(desk.place()).toBe('/settings');
  desk.workspace.focus('apps');
  await settle();
  expect(desk.kept.map(({ place }) => place.pathname).at(-1)).toBe('/apps/store/immich');
  expect(desk.kept.find(({ place }) => place.pathname === '/apps/store/immich')?.bounds).toEqual(bounds);
});

it('puts an address that was asked for above the windows it brings back', async () => {
  const desk = await start('/apps/store/other', undefined, { saved: [saved('/apps/store/immich'), saved('/monitor')] });
  expect(desk.at('apps')).toBe('/apps/store/other');
  expect(topWindow()).toBe('page:apps');
  expect(desk.place()).toBe('/apps/store/other');
});

it('opens the address the document could not load in its own window', async () => {
  const desk = await start('/dashboard', undefined, { first: '/apps/store/immich' });
  expect(desk.keys()).toEqual(['apps']);
  expect(desk.loads).toEqual(['/apps/store/immich']);
  expect(desk.place()).toBe('/apps/store/immich');
});

it('does not ask a second time when only the focus comes back to the tab', async () => {
  const ask = vi.fn(async (_titles: readonly string[]) => false);
  const desk = await start('/apps/store/immich?tab=user-config', ask);
  desk.draft('apps', 'compose');
  const tab = document.body.appendChild(document.createElement('button'));
  const open = () => void desk.window('apps')?.handle.router.navigate('/apps/store/immich?tab=logs');
  for (const kind of ['mousedown', 'focusin']) tab.addEventListener(kind, open);
  const send = async (kind: string) => {
    tab.dispatchEvent(new Event(kind));
    await settle();
  };
  await send('mousedown');
  await send('focusin');
  expect(ask).toHaveBeenCalledOnce();
  await send('mousedown');
  expect(ask).toHaveBeenCalledTimes(2);
  tab.remove();
});

it('gives an app of the store the window of that app, before and after it is installed', async () => {
  const desk = await start('/app-store', undefined, { names: { store: { title: 'Programs' }, app: { title: '{app.title} Properties' } } });
  await desk.inside('store', '/app-store/main/radarr');
  expect(desk.keys()).toEqual(['store', 'app.main/radarr']);
  expect(desk.at('store')).toBe('/app-store');
  expect(desk.window('app.main/radarr')).toMatchObject({ page: 'apps', app: 'main/radarr', title: '{app.title} Properties' });
  await desk.inside('app.main/radarr', '/apps/main/radarr');
  expect(desk.keys()).toEqual(['store', 'app.main/radarr']);
  expect(desk.at('app.main/radarr')).toBe('/apps/main/radarr');
});
