import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { MemoryRouter, useLocation } from 'react-router';
import { afterEach, expect, it, vi } from 'vitest';
import { dashboardFetch } from '@/lib/dashboard-session-transport';
import { CommandSearch } from './command-search';
import { dockerAppsKey } from './docker-inventory';

let connected = true;
vi.mock('@/context/app-context', () => ({
  useAppContext: () => ({ assistantReady: connected, user: { operator: true, locale: 'en' }, userSettings: { timeZone: 'UTC' } }),
}));
vi.mock('@/lib/dashboard-session-transport', () => ({ dashboardFetch: vi.fn() }));
vi.mock('./app-launcher', () => ({ useAppLauncher: () => vi.fn() }));
vi.mock('./platform-access-context', () => ({ usePlatformAccess: () => ({}) }));
vi.mock('./motion-setting', () => ({ prefersReducedMotion: () => true }));
vi.mock('@/modules/settings/hooks/use-setting-toggles', () => ({ useSettingToggles: () => ({}) }));
vi.mock('./command-search-setting-choices', () => ({ SearchSettingChoices: () => null }));
vi.mock('./command-search-palette', () => ({ SearchPalette: () => null }));
vi.mock('@/api-client/@tanstack/react-query.gen', () => ({
  getInstalledAppsOptions: () => ({ queryKey: ['installed'], queryFn: async () => ({ installed: [] }) }),
  searchAppsOptions: () => ({ queryKey: ['store'], queryFn: async () => ({ data: [] }) }),
}));

afterEach(() => {
  connected = true;
  cleanup();
  vi.resetAllMocks();
  vi.unstubAllGlobals();
});

function Destination() {
  const { pathname, search, hash } = useLocation();
  return <output>{pathname + search + hash}</output>;
}

it('searches the shared Docker inventory in All and Apps and navigates to the exact stopped app', async () => {
  const client = new QueryClient();
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  const app = {
    id: 'abc',
    name: 'House & Home',
    running: 0,
    containers: [{ name: 'test-calendar', service: 'scheduler', image: 'example/agenda', state: 'exited' }],
  };
  vi.mocked(dashboardFetch).mockImplementation(async (url) =>
    Response.json(String(url) === '/api/assistant/enabled' ? { enabled: true } : { apps: [app] }),
  );
  const asked = vi.fn();
  window.addEventListener('orbis-open-assistant', (event) => asked((event as CustomEvent).detail.question));
  const view = render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <CommandSearch />
        <Destination />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  expect(dashboardFetch).not.toHaveBeenCalled();
  fireEvent.click(view.getByRole('button', { name: 'Search Orbis' }));
  const input = await view.findByRole('searchbox');
  const result = { name: 'House & Home, Stopped' };
  await view.findByRole('button', result);
  fireEvent.change(input, { target: { value: 'scheduler' } });
  expect(view.getByRole('button', result)).toBeTruthy();
  fireEvent.click(view.getByRole('button', { name: 'Apps' }));
  for (const value of ['House', 'agenda', 'test-calendar']) {
    fireEvent.change(input, { target: { value } });
    expect(view.getByRole('button', result)).toBeTruthy();
  }
  fireEvent.keyDown(input, { key: 'Enter' });
  await waitFor(() => expect(view.getByText('/apps?q=House%20%26%20Home#docker-abc')).toBeTruthy());
  expect(client.getQueryData(dockerAppsKey)).toEqual({ apps: [app] });
  expect(vi.mocked(dashboardFetch).mock.calls.filter(([url]) => String(url).includes('docker'))).toHaveLength(1);
  fireEvent.click(view.getByRole('button', { name: 'Search Orbis' }));
  fireEvent.change(await view.findByRole('searchbox'), { target: { value: 'why is it slow' } });
  fireEvent.click(await view.findByRole('button', { name: 'Ask Orbis, “why is it slow”' }));
  await waitFor(() => expect(asked).toHaveBeenCalledWith('why is it slow'));
  expect(vi.mocked(dashboardFetch).mock.calls.some(([url]) => String(url).includes('assistant'))).toBe(false);
  client.clear();
});

it('keeps Ask out of search without a connection and does not ask the Host', async () => {
  connected = false;
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  vi.mocked(dashboardFetch).mockResolvedValue(Response.json({ apps: [] }));
  const client = new QueryClient();
  const view = render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <CommandSearch />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  fireEvent.click(view.getByRole('button', { name: 'Search Orbis' }));
  fireEvent.change(await view.findByRole('searchbox'), { target: { value: 'Ask Orbis' } });
  expect(view.queryByRole('button', { name: /Ask Orbis/i })).toBeNull();
  expect(vi.mocked(dashboardFetch).mock.calls.some(([url]) => String(url).includes('assistant'))).toBe(false);
  client.clear();
});
