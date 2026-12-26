import type { ComponentType } from 'react';
import { type RouteObject, useLoaderData, useMatches, useParams } from 'react-router';
import { WindowPage, WindowPageError } from './window-page';

type PageModule = { default: ComponentType<never>; clientLoader?: unknown };

const lazyPage = (load: () => Promise<PageModule>): Pick<RouteObject, 'lazy'> => ({
  lazy: async () => {
    const page = await load();
    const Page = page.default as unknown as ComponentType<Record<string, unknown>>;
    return {
      Component: () => <Page loaderData={useLoaderData()} params={useParams()} matches={useMatches()} />,
      ...(page.clientLoader ? { loader: page.clientLoader as never } : {}),
    };
  },
});

// Same ids and paths as routes.ts; page-routes.test.ts keeps the two in step.
const pages: RouteObject[] = [
  { id: 'dashboard', path: 'dashboard', ...lazyPage(() => import('@/modules/dashboard/pages/dashboard')) },
  { id: 'monitor', path: 'monitor', ...lazyPage(() => import('@/modules/dashboard/pages/monitor')) },
  { id: 'updates', path: 'updates', ...lazyPage(() => import('@/modules/updates/pages/updates')) },
  { id: 'tasks', path: 'tasks', ...lazyPage(() => import('@/modules/tasks/pages/tasks')) },
  { id: 'search', path: 'search', ...lazyPage(() => import('@/modules/ask/search-page')) },
  { id: 'bin', path: 'bin', ...lazyPage(() => import('@/modules/bin/bin-page')) },
  { id: 'ask', path: 'ask', ...lazyPage(() => import('@/modules/ask/ask-page')) },
  { id: 'time-machine', path: 'time-machine', ...lazyPage(() => import('@/modules/time-machine/time-machine-page')) },
  {
    id: 'modules/app/pages/app-store-layout',
    ...lazyPage(() => import('@/modules/app/pages/app-store-layout')),
    children: [
      { id: 'app-store', path: 'app-store', ...lazyPage(() => import('@/modules/app/pages/app-store-index')) },
      { id: 'app-store-id', path: 'app-store/:storeId', ...lazyPage(() => import('@/modules/app/pages/app-store-index')) },
      { id: 'app-details-store', path: 'app-store/:storeId/:appId', ...lazyPage(() => import('@/modules/app/pages/app-details-page')) },
    ],
  },
  { id: 'app-store-app-update', path: 'app-store/:storeId/:appId/update', ...lazyPage(() => import('@/modules/app/pages/app-update-page')) },
  {
    id: 'modules/app/pages/installed-apps-layout',
    ...lazyPage(() => import('@/modules/app/pages/installed-apps-layout')),
    children: [
      { id: 'my-apps', path: 'apps', ...lazyPage(() => import('@/modules/app/pages/app-store-index')) },
      {
        id: 'cluster-app-preview',
        path: 'apps/servers/:serverId/:storeId/:appId',
        ...lazyPage(() => import('@/modules/app/pages/cluster-app-preview')),
      },
      { id: 'custom-app', path: 'apps/:appId', ...lazyPage(() => import('@/modules/app/pages/custom-app-details-page')) },
      { id: 'app-details', path: 'apps/:storeId/:appId', ...lazyPage(() => import('@/modules/app/pages/app-details-page')) },
      { id: 'app-edit', path: 'apps/:storeId/:appId/edit', ...lazyPage(() => import('@/modules/app/pages/app-edit-page')) },
      { id: 'app-edit-custom', path: 'apps/:appId/edit', ...lazyPage(() => import('@/modules/app/pages/app-edit-page')) },
    ],
  },
  { id: 'custom-app-create', path: 'apps/create', ...lazyPage(() => import('@/modules/app/pages/custom-app-create-page')) },
  { id: 'app-update', path: 'apps/:storeId/:appId/update', ...lazyPage(() => import('@/modules/app/pages/app-update-page')) },
  { id: 'settings', path: 'settings', ...lazyPage(() => import('@/modules/settings/pages/settings-page')) },
];

let loaded: { path: string; data: Record<string, unknown> } | null = null;
/** What the document already loaded for its address, so that the first window does not ask for it again. */
export function startWith(path: string, data: Record<string, unknown> = {}) {
  loaded = { path, data: { ...data } };
  return () => {
    loaded = null;
  };
}
function takeLoaded(id: string, request: Request) {
  const url = new URL(request.url);
  if (!loaded || loaded.path !== url.pathname + url.search) return undefined;
  const data = loaded.data[id];
  delete loaded.data[id];
  return data;
}
function reuseLoaded(route: RouteObject): RouteObject {
  const { id = '', lazy, children } = route;
  if (typeof lazy !== 'function') return route;
  return {
    ...route,
    ...(children && { children: children.map(reuseLoaded) }),
    lazy: async () => {
      const page = await lazy();
      const load = page.loader;
      if (typeof load !== 'function') return page;
      return { ...page, loader: (args, context) => takeLoaded(id, args.request) ?? load(args, context) };
    },
  } as RouteObject;
}

export const pageRoutes: RouteObject[] = [
  { id: 'page-window', Component: WindowPage, ErrorBoundary: WindowPageError, children: pages.map(reuseLoaded) },
];
