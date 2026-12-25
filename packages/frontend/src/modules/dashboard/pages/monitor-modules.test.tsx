import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { appContextQueryKey, userContextQueryKey } from '@/api-client/@tanstack/react-query.gen';
import { AppContextProvider } from '@/context/app-context';
import { UserContextProvider } from '@/context/user-context';
import { ClusterContext } from '@/desktop/cluster-context';
import { PageFrameContext } from '@/desktop/page-frame';
import { PageArrangementsContext, type PageArrangement } from '@/desktop/page-modules';
import Monitor from './monitor';
import { monitorSections } from './monitor-navigation';

vi.mock('@/desktop/motion-preferences', () => ({ useReducedMotion: () => true, useReducedTransparency: () => true }));
vi.mock('@/desktop/preferences', async (load) => {
  const module = await load<typeof import('@/desktop/preferences')>();
  return {
    ...module,
    useDesktopPreferences: () => ({ preferences: module.defaultDesktopPreferences, commit: async () => undefined, syncState: 'saved' }),
  };
});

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
    <MemoryRouter initialEntries={[`/monitor${search}`]}>
      <QueryClientProvider client={client}>
        <UserContextProvider>
          <AppContextProvider>
            <ClusterContext.Provider value={cluster}>
              <PageFrameContext.Provider value={only === undefined ? null : { wide: true, categories: 'windows' as const, only, inUse: () => true }}>
                <PageArrangementsContext.Provider value={arrangement ? { monitor: arrangement } : {}}>
                  <Monitor />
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
const panel = (id: string) => screen.queryByRole('tabpanel', { name: monitorSections.find(({ value }) => value === id)?.label });
const asks = (path: string) => asked.some((address) => address.endsWith(path));

test('the look of Orbis keeps its tabs and panels', () => {
  for (const { value, label } of monitorSections) {
    const { container } = show({ search: `?section=${value}` });
    expect(screen.getAllByRole('tab').map((tab) => tab.textContent)).toEqual(monitorSections.map((section) => section.label));
    expect(screen.getByRole('tab', { selected: true }).textContent).toBe(label);
    expect(panel(value)?.childElementCount).toBeGreaterThan(0);
    expect(container.querySelectorAll('.monitor-section-panel')).toHaveLength(monitorSections.length);
    expect(container.querySelector('[data-arranged], [data-module]')).toBeNull();
    cleanup();
  }
});

test('a theme places readings without tabs and reads nothing for the others', async () => {
  show({ arrangement: placing('sensors', 'overview') });
  const arranged = screen.getByTestId('arranged');
  expect(screen.queryAllByRole('tab')).toHaveLength(0);
  expect(within(arranged).getByRole('heading', { name: 'Overview' })).toBeTruthy();
  await waitFor(() => expect(asks('/telemetry')).toBe(true));
  expect(asks('/history')).toBe(false);
  fireEvent.click(screen.getByRole('button', { name: 'Open Performance' }));
  expect(screen.queryByTestId('arranged')).toBeNull();
  await waitFor(() => expect(asks('/history')).toBe(true));
  fireEvent.click(screen.getByRole('button', { name: 'All readings' }));
  expect(screen.getByTestId('arranged')).toBeTruthy();
});

test('a chart opened from the overview shows its readings alone', () => {
  const { container } = show({ arrangement: placing('overview') });
  const chart = container.querySelector('a[data-monitor-resource="memory"]');
  if (!chart) throw new Error('The overview has no link to the memory chart.');
  fireEvent.click(chart);
  expect(container.querySelector<HTMLElement>('section[data-module]')?.dataset.page).toBe('monitor.performance');
  expect(screen.getByRole('heading', { name: 'Memory' })).toBeTruthy();
});

test('a window of its own shows one kind of readings without a way back', () => {
  const { container } = show({ only: 'usage' });
  expect(container.querySelector<HTMLElement>('section[data-module]')?.dataset.page).toBe('monitor.usage');
  expect(screen.queryAllByRole('tab', { name: 'Overview' })).toHaveLength(0);
  expect(screen.queryByRole('button', { name: 'All readings' })).toBeNull();
});
