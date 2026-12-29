import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { appContextQueryKey, userContextQueryKey } from '@/api-client/@tanstack/react-query.gen';
import { AppContextProvider } from '@/context/app-context';
import { UserContextProvider } from '@/context/user-context';
import { ClusterContext } from '@/desktop/cluster-context';
import { PageFrameContext } from '@/desktop/page-frame';
import { PageArrangementsContext, type PageArrangement } from '@/desktop/page-modules';
import { expectStates, part, parts } from '@/tests/theme-parts';
import Monitor from './monitor';
import { boardSections } from '../monitor/monitor-board';
import { monitorSections } from './monitor-navigation';

vi.mock('@/desktop/motion-preferences', () => ({ useReducedMotion: () => true, useReducedTransparency: () => true }));
vi.mock('@/desktop/preferences', async (original) => ({
  ...(await original<object>()),
  useDesktopDisplay: () => ({ preferences: { serverName: 'Server' }, resolvedMode: 'dark' }),
  useDesktopPreferences: () => ({ preferences: { serverName: 'Server' }, commit: async () => undefined, syncState: 'saved' }),
}));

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
  select: () => undefined,
  isPending: false,
  isError: false,
  refetch: async () => undefined,
};

const Address = () => <output data-testid="address">{useLocation().search}</output>;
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
                  <Address />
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
const readings = '/api/system/host-telemetry';
const settled = () => waitFor(() => expect(asked).toContain('/api/system/host-sensors'));

test('page.side, tab.list, tab and tab.panel follow the chosen section', async () => {
  show();
  await settled();
  const tabs = parts('tab', part('tab.list', part('page.side')));
  expect(tabs.map((tab) => tab.textContent)).toEqual(boardSections.map(({ label }) => label));
  const [overview, usage] = tabs;
  if (!overview || !usage) throw new Error('Monitor needs its tabs.');
  expectStates('tab', overview, 'selected');
  expectStates('tab', usage);
  const [shown, hidden] = parts('tab.panel', part('page.main'));
  expect([shown?.hidden, hidden?.hidden]).toEqual([false, true]);
  expect(hidden?.childElementCount).toBe(0);
  fireEvent.mouseDown(usage, { button: 0 });
  expectStates('tab', usage, 'selected');
  expect(shown?.childElementCount).toBe(0);
});

test('a theme places modules without tabs and reads nothing for the others', async () => {
  show({ arrangement: placing('sensors') });
  await settled();
  expect(parts('tab')).toHaveLength(0);
  expect(parts('tab.panel')).toHaveLength(0);
  expect(part('page.main').contains(screen.getByTestId('arranged'))).toBe(true);
  expect(asked).not.toContain(readings);
  expect(asked).not.toContain('/api/system/drives');
  expect(asked).not.toContain('/api/system/history');
  fireEvent.click(screen.getByRole('button', { name: 'Open Overview' }));
  expect(part('section').dataset.page).toBe('monitor.overview');
  expect(part('page.header.label').textContent).toBe('Overview');
  await waitFor(() => expect(asked).toContain(readings));
  fireEvent.click(screen.getByRole('button', { name: 'Hardware details' }));
  expect(screen.getByTestId('arranged')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Open Drive health' }));
  await waitFor(() => expect(asked).toContain('/api/system/drives'));
  fireEvent.click(screen.getByRole('button', { name: 'All readings' }));
  expect(screen.getByTestId('arranged')).toBeTruthy();
});

test('an old link to a chart opens its module', () => {
  show({ arrangement: placing('overview'), search: '#telemetry-memory-title' });
  expect(part('section').dataset.page).toBe('monitor.performance');
  expect(screen.getByRole('button', { name: 'Memory' }).getAttribute('aria-pressed')).toBe('true');
});

test.each(monitorSections)('a window of its own shows $label without a way back', async ({ value, label }) => {
  show({ only: value, search: `?section=${value}` });
  await settled();
  const section = part('section');
  expect(section.dataset.page).toBe(`monitor.${value}`);
  expect(section.getAttribute('aria-label')).toBe(label);
  expect(section.childElementCount).toBe(1);
  expect(screen.queryByRole('button', { name: 'All readings' })).toBeNull();
});

test('the look of Orbis keeps its tabs and panels in every section', () => {
  for (const { value, label } of boardSections) {
    const { container } = show({ search: `?section=${value}` });
    expect(screen.getByRole('tab', { selected: true }).textContent).toBe(label);
    expect(screen.getByRole('tabpanel', { name: label }).childElementCount).toBeGreaterThan(0);
    expect(container.querySelectorAll('.monitor-section-panel')).toHaveLength(boardSections.length);
    expect(container.querySelector('[data-arranged], [data-module]')).toBeNull();
    cleanup();
  }
});

test('a chart opened from the overview shows its readings alone, and the way back keeps the rest of the address', () => {
  const { container } = show({ arrangement: placing('overview'), search: '?range=24h' });
  const chart = container.querySelector('a[data-monitor-resource="memory"]');
  if (!chart) throw new Error('The overview has no link to the memory chart.');
  fireEvent.click(chart);
  expect(part('section').dataset.page).toBe('monitor.performance');
  expect(screen.getByRole('heading', { name: 'Memory' })).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'All readings' }));
  expect(screen.getByTestId('arranged')).toBeTruthy();
  expect(screen.getByTestId('address').textContent).toContain('range=24h');
});
