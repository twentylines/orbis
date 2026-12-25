import { createBrowserRouter, type RouteObject, type To } from 'react-router';
import { afterEach, expect, it, vi } from 'vitest';
import { openPages } from '@/desktop/open-pages';
import { startWindowStack, topWindow } from '@/desktop/window-stack';
import { createPageWorkspace, type BrowserRouter, type PageWindow } from './page-workspace';

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
let stop: (() => void) | undefined;
afterEach(async () => {
  stop?.();
  stop = undefined;
  await settle();
});

async function start(at = '/dashboard', ask: (windows: readonly PageWindow[]) => Promise<boolean> = async () => true) {
  const loads: string[] = [];
  const documentLoads: string[] = [];
  const failing = new Set<string>();
  const load =
    (list: string[]) =>
    ({ request }: { request: Request }) => {
      const { pathname, search } = new URL(request.url);
      if (failing.has(pathname)) throw new Error('The server is away.');
      list.push(pathname + search);
      return null;
    };
  const routes: RouteObject[] = [{ path: '*', element: null, loader: load(loads) }];
  window.history.pushState(null, '', at);
  const browser = createBrowserRouter([{ path: '*', element: null, loader: load(documentLoads) }]);
  await settle();
  const endStack = startWindowStack();
  const workspace = createPageWorkspace({ routes, opensInWindows: (page) => page === 'settings', ask });
  const detach = workspace.attach(browser as unknown as BrowserRouter);
  stop = () => {
    detach();
    endStack();
    browser.dispose();
  };
  await settle();
  loads.length = 0;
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
    detach,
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
  const ask = vi.fn(async (_windows: readonly PageWindow[]) => false);
  const desk = await start('/settings', ask);
  desk.workspace.setUnsaved('settings', 'form', true);
  desk.workspace.setUnsaved('settings', 'editor', true);
  desk.workspace.setUnsaved('settings', 'form', false);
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
  const ask = vi.fn(async (windows: readonly PageWindow[]) => windows.length > 5);
  const desk = await start('/apps', ask);
  expect(await openPages()?.mayLeave()).toBe(true);
  await desk.go('/settings?tab=general');
  desk.workspace.setUnsaved('settings.general', 'form', true);
  desk.workspace.setUnsaved('apps', 'editor', true);
  expect(await openPages()?.mayLeave()).toBe(false);
  expect(ask.mock.calls[0]?.[0].map(({ title }) => title)).toEqual(['Apps', 'General']);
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
