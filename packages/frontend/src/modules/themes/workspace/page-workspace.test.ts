import { createMemoryRouter, type NavigateOptions, type RouteObject, type To } from 'react-router';
import { afterEach, expect, it, vi } from 'vitest';
import { startWindowStack, topWindow } from '@/desktop/window-stack';
import { createPageWorkspace, type PageWindow } from './page-workspace';

const routes: RouteObject[] = [{ path: '*', element: null }];
const settle = () => new Promise((resolve) => setTimeout(resolve, 5));
let stop: (() => void) | undefined;
afterEach(() => stop?.());

async function start(at = '/dashboard', ask: (window: PageWindow) => Promise<boolean> = async () => true) {
  const main = createMemoryRouter(routes, { initialEntries: [at] });
  const endStack = startWindowStack();
  const workspace = createPageWorkspace({ routes, opensInWindows: (page) => page === 'settings', ask });
  workspace.setNavigate((to: To, options?: NavigateOptions) => void main.navigate(to, options));
  const follow = () => workspace.mainMoved(main.state.location as never);
  const end = main.subscribe(follow);
  follow();
  stop = () => {
    end();
    endStack();
    workspace.dispose();
    main.dispose();
  };
  await settle();
  const place = () => main.state.location.pathname + main.state.location.search;
  return {
    main,
    workspace,
    place,
    keys: () => workspace.read().map(({ key }) => key),
    go: async (to: string) => {
      await main.navigate(to);
      await settle();
    },
    back: async (steps = -1) => {
      await main.navigate(steps);
      await settle();
    },
    inside: async (key: string, to: To, options?: object) => {
      await workspace
        .read()
        .find((window) => window.key === key)
        ?.handle.router.navigate(to, options);
      await settle();
    },
    at: (key: string) => {
      const location = workspace.read().find((window) => window.key === key)?.handle.router.state.location;
      return location && location.pathname + location.search;
    },
  };
}

it('opens each page once and keeps the others where they are', async () => {
  const desk = await start('/app-store');
  await desk.inside('store', '/app-store/store/immich');
  expect(desk.place()).toBe('/app-store/store/immich');
  await desk.go('/monitor');
  expect(desk.keys()).toEqual(['store', 'monitor']);
  await desk.go('/app-store');
  expect(desk.keys()).toEqual(['store', 'monitor']);
  expect(desk.at('store')).toBe('/app-store/store/immich');
  expect(desk.place()).toBe('/app-store/store/immich');
  expect(topWindow()).toBe('page:store');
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

it('goes back to the window and place a history entry belongs to', async () => {
  const desk = await start('/app-store');
  await desk.inside('store', '/app-store/store/immich');
  await desk.go('/monitor');
  await desk.back();
  expect(topWindow()).toBe('page:store');
  expect(desk.at('store')).toBe('/app-store/store/immich');
  await desk.back();
  expect(desk.at('store')).toBe('/app-store');
  expect(desk.keys()).toEqual(['store', 'monitor']);
  await desk.back(2);
  expect(topWindow()).toBe('page:monitor');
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

it('asks before it closes unsaved work', async () => {
  const ask = vi.fn(async () => false);
  const desk = await start('/settings', ask);
  desk.workspace.setUnsaved('settings', true);
  await desk.workspace.close('settings');
  await settle();
  expect(ask).toHaveBeenCalledOnce();
  expect(desk.keys()).toEqual(['settings']);
  ask.mockResolvedValue(true);
  await desk.workspace.close('settings');
  await settle();
  expect(desk.keys()).toEqual([]);
});

it('puts the address back when a page refuses to leave', async () => {
  const desk = await start('/apps');
  await desk.inside('apps', '/apps/create');
  const router = desk.workspace.read()[0]?.handle.router;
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
