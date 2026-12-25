import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { appContextQueryKey, getEnabledAppStoresOptions, userContextQueryKey } from '@/api-client/@tanstack/react-query.gen';
import { client as api } from '@/api-client/client.gen';
import { AppContextProvider } from '@/context/app-context';
import { UserContextProvider } from '@/context/user-context';
import { ClusterContext } from '@/desktop/cluster-context';
import { PageFrameContext } from '@/desktop/page-frame';
import { PageArrangementsContext, type PageArrangement } from '@/desktop/page-modules';
import { expectStates, part, parts } from '@/tests/theme-parts';
import AppStorePage from './app-store-page';
import { storeSection, storeSections } from './store-sections';

vi.mock('@/desktop/motion-preferences', () => ({ useReducedMotion: () => true, useReducedTransparency: () => true }));
vi.mock('@/desktop/preferences', async (original) => ({
  ...(await original<object>()),
  useDesktopPreferences: () => ({ preferences: { serverName: 'Server' }, commit: async () => undefined, syncState: 'saved' }),
}));

const app = (name: string, category: string) => ({
  id: name,
  urn: `${name}:store`,
  name,
  short_desc: `About ${name}`,
  categories: [category],
  created_at: 0,
  available: true,
  deprecated: false,
  supported_architectures: [],
});
let asked: string[] = [];
beforeEach(() => {
  asked = [];
  api.setConfig({ baseUrl: 'http://localhost' });
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.stubGlobal(
    'IntersectionObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    const url = new URL(input instanceof Request ? input.url : input.toString(), 'http://localhost');
    asked.push(url.pathname + url.search);
    const category = url.searchParams.get('category');
    const found = url.pathname === '/api/marketplace/apps/search';
    return new Response(JSON.stringify(found ? { data: [app(category ?? 'anything', category ?? 'media')], total: 1 } : {}), {
      status: found ? 200 : 503,
      headers: { 'content-type': 'application/json' },
    });
  });
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const cluster = {
  data: undefined,
  selectedId: 'local',
  selectedServer: undefined,
  merged: false,
  select: () => undefined,
  isPending: false,
  isError: false,
  refetch: async () => undefined,
};

function show({ arrangement, only, search = '' }: { arrangement?: PageArrangement; only?: string; search?: string } = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(appContextQueryKey(), { user: { id: 7, operator: true }, version: { current: '4.10.1' } });
  client.setQueryData(userContextQueryKey(), { isLoggedIn: true });
  client.setQueryData(getEnabledAppStoresOptions().queryKey, { appStores: [] });
  return render(
    <MemoryRouter initialEntries={[`/app-store${search}`]}>
      <QueryClientProvider client={client}>
        <UserContextProvider>
          <AppContextProvider>
            <ClusterContext.Provider value={cluster}>
              <PageFrameContext.Provider value={only === undefined ? null : { wide: true, categories: 'windows' as const, only, inUse: () => true }}>
                <PageArrangementsContext.Provider value={arrangement ? { store: arrangement } : {}}>
                  <AppStorePage />
                </PageArrangementsContext.Provider>
              </PageFrameContext.Provider>
            </ClusterContext.Provider>
          </AppContextProvider>
        </UserContextProvider>
      </QueryClientProvider>
    </MemoryRouter>,
  );
}

const placing = (...inside: string[]): PageArrangement => ({
  shows: (id) => inside.includes(id),
  View: ({ modules, open }) => (
    <div data-testid="arranged">
      {modules.map(({ id, label, render }) =>
        inside.includes(id) ? (
          <div key={id} data-module={id}>
            {render()}
          </div>
        ) : (
          <button key={id} type="button" onClick={() => open?.(id)}>
            Open {label}
          </button>
        ),
      )}
    </div>
  ),
});
const searches = () =>
  asked.filter((path) => path.startsWith('/api/marketplace/apps/search')).map((path) => new URLSearchParams(path.split('?')[1]).get('category'));
const names = () => parts('app.label').map((label) => label.textContent);

test('the look of Orbis asks once for all apps and names its tiles', async () => {
  show();
  await waitFor(() => expect(names()).toEqual(['anything']));
  expect(searches()).toEqual([null]);
  expect(document.querySelectorAll('[data-store-view-panel]')).toHaveLength(2);
  const tile = part('app', part('list'));
  expect(tile.dataset.storeApp).toBe('anything:store');
  expectStates('app', tile);
  expect(part('app.detail', tile).textContent).toBe('About anything');
  expect(part('app.icon', tile)).toBeTruthy();
});

test('a category in the address changes nothing in the look of Orbis', async () => {
  show({ search: '?category=media' });
  await waitFor(() => expect(searches()).toEqual([null]));
});

test('a theme may show categories side by side, each with a search of its own', async () => {
  show({ arrangement: placing('media', 'books') });
  await waitFor(() => expect(names()).toEqual(['media', 'books']));
  expect(searches()).toEqual(['media', 'books']);
  const [media, books] = parts('field');
  if (!media || !books) throw new Error('Each category needs its field.');
  fireEvent.change(media, { target: { value: 'x' } });
  expect([media, books].map((field) => (field as HTMLInputElement).value)).toEqual(['x', '']);
  await waitFor(() => expect(asked.filter((path) => path.includes('search=x'))).toHaveLength(1));
  expect(asked.find((path) => path.includes('search=x'))).toContain('category=media');
});

test('what a theme only links to opens alone', async () => {
  show({ arrangement: placing() });
  expect(asked.filter((path) => path.includes('marketplace'))).toHaveLength(0);
  fireEvent.click(screen.getByRole('button', { name: 'Open APP_CATEGORY_GAMING' }));
  await waitFor(() => expect(names()).toEqual(['gaming']));
  expect(part('section').dataset.page).toBe('store.gaming');
  expect(screen.queryByRole('combobox', { name: 'App category' })).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'All of the Store' }));
  fireEvent.click(screen.getByRole('button', { name: 'Open Themes' }));
  expect(part('section').dataset.page).toBe('store.themes');
  expect(searches()).toEqual(['gaming']);
});

test('a window of its own keeps its category', async () => {
  show({ only: 'media', search: '?category=media' });
  await waitFor(() => expect(names()).toEqual(['media']));
  expect(screen.queryByRole('button', { name: 'All of the Store' })).toBeNull();
  expect(screen.queryByRole('button', { name: /Clear filters/ })).toBeNull();
});

test('every part of the Store has an address', () => {
  for (const { id } of storeSections) expect(storeSection(`?${id === 'apps' || id === 'themes' ? 'view' : 'category'}=${id}`)).toBe(id);
  expect(storeSection('')).toBeNull();
  expect(storeSection('?store=official')).toBe('apps');
  expect(storeSection('?category=unknown')).toBeNull();
});
