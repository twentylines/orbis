import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { appContextQueryKey, userContextQueryKey } from '@/api-client/@tanstack/react-query.gen';
import { AppContextProvider } from '@/context/app-context';
import { UserContextProvider } from '@/context/user-context';
import { ClusterContext } from '@/desktop/cluster-context';
import { HostUpdateProvider } from '@/desktop/host-update-watch';
import { PageFrameContext } from '@/desktop/page-frame';
import { PageArrangementsContext, type PageArrangement } from '@/desktop/page-modules';
import { expectStates, part, parts } from '@/tests/theme-parts';
import { updateSections } from './update-sections';
import Updates from './updates';

vi.mock('@/desktop/preferences', () => ({ useDesktopDisplay: () => ({ preferences: { serverName: 'Library' } }) }));
vi.mock('@/desktop/motion-preferences', () => ({ useReducedMotion: () => true, useReducedTransparency: () => true }));

let asked: string[] = [];
beforeEach(() => {
  asked = [];
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.stubGlobal('fetch', async (input: RequestInfo | URL) => {
    asked.push(new URL(input instanceof Request ? input.url : input.toString(), 'http://localhost').pathname);
    return new Response('{}', { status: 503, headers: { 'content-type': 'application/json' } });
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
  return render(
    <MemoryRouter initialEntries={[`/updates${search}`]}>
      <QueryClientProvider client={client}>
        <UserContextProvider>
          <AppContextProvider>
            <ClusterContext.Provider value={cluster}>
              <HostUpdateProvider>
                <PageFrameContext.Provider
                  value={only === undefined ? null : { wide: true, categories: 'windows' as const, only, inUse: () => true }}
                >
                  <PageArrangementsContext.Provider value={arrangement ? { updates: arrangement } : {}}>
                    <Updates />
                  </PageArrangementsContext.Provider>
                </PageFrameContext.Provider>
              </HostUpdateProvider>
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
const titles = () => parts('card.title').map((title) => title.getAttribute('aria-label') ?? title.textContent);
const settled = () => waitFor(() => expect(part('page.main').hidden).toBe(false));

test('tab.list, tab and tab.panel follow the chosen view', async () => {
  show();
  await settled();
  const [system, apps] = parts('tab', part('tab.list'));
  if (!system || !apps) throw new Error('Two tabs belong on the page.');
  expectStates('tab', system, 'selected');
  expectStates('tab', apps);
  const [appsPanel, systemPanel] = parts('tab.panel', part('page.main'));
  expect([appsPanel?.hidden, systemPanel?.hidden]).toEqual([true, false]);
  expect(titles()).toEqual(['Applications', 'Orbis', 'Operating system', 'Sentinel']);
  expect(asked).toContain('/api/system/sentinel');
  expect(asked).not.toContain('/api/tasks');
  fireEvent.click(apps);
  expectStates('tab', apps, 'selected');
  expect([appsPanel?.hidden, systemPanel?.hidden]).toEqual([false, true]);
  await waitFor(() => expect(asked).toContain('/api/tasks'));
});

test('a theme places modules without tabs and reads nothing for the others', async () => {
  show({ arrangement: placing('orbis', 'system') });
  await settled();
  expect(screen.getByTestId('arranged')).toBeTruthy();
  expect(parts('tab')).toHaveLength(0);
  expect(parts('tab.panel')).toHaveLength(0);
  expect(titles()).toEqual(['Orbis', 'Operating system']);
  expect(asked).not.toContain('/api/system/sentinel');
  expect(asked).not.toContain('/api/tasks');
  fireEvent.click(screen.getByRole('button', { name: 'Open Sentinel' }));
  expect(titles()).toEqual(['Sentinel']);
  expect(part('section').dataset.page).toBe('updates.sentinel');
  await waitFor(() => expect(asked).toContain('/api/system/sentinel'));
  fireEvent.click(screen.getByRole('button', { name: 'All updates' }));
  expect(titles()).toEqual(['Orbis', 'Operating system']);
});

test('a window of its own shows one module without a way back', async () => {
  show({ only: 'apps' });
  await settled();
  expect(titles()).toEqual(['Applications']);
  expect(part('card').hidden).toBe(false);
  expect(screen.queryByRole('button', { name: 'All updates' })).toBeNull();
  await waitFor(() => expect(asked).toContain('/api/tasks'));
});

test('release notes without a release say so', async () => {
  show({ only: 'release' });
  await settled();
  expect(part('empty').textContent).toBe('This is not available here.');
});

test('the address of a module still opens the page in the look of Orbis', async () => {
  for (const { id } of updateSections) {
    show({ search: `?section=${id}` });
    expect(parts('tab').findIndex((tab) => tab.getAttribute('aria-selected') === 'true')).toBe(id === 'apps' ? 1 : 0);
    cleanup();
  }
});
