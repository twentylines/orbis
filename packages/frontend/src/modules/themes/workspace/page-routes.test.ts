import { expect, it, vi } from 'vitest';
import type { RouteObject } from 'react-router';
import type { RouteConfigEntry } from '@react-router/dev/routes';

vi.mock('./window-page', () => ({ WindowPage: () => null, WindowPageError: () => null }));

type Entry = { id?: string; path?: string; children?: Entry[] };
const shape = (list: readonly Entry[]): Entry[] =>
  list.map(({ id, path, children }) => ({ id, ...(path ? { path } : {}), ...(children?.length ? { children: shape(children) } : {}) }));

it('opens in windows exactly the pages the address bar knows', async () => {
  const [{ default: routes }, { pageRoutes }] = await Promise.all([import('@/routes'), import('./page-routes')]);
  const signedIn = (routes as RouteConfigEntry[]).find(({ file }) => file.endsWith('authenticated-route.tsx') && !file.includes('unauthenticated'));
  const named = (list: readonly RouteConfigEntry[]): Entry[] =>
    list.map(({ id, file, path, children }) => ({
      id: id ?? file.replace(/^\.\//, '').replace(/\.tsx$/, ''),
      path,
      children: children && named(children),
    }));
  expect(shape((pageRoutes[0] as RouteObject).children as Entry[])).toEqual(shape(named(signedIn?.children ?? [])));
});
