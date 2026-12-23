import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { dashboardFetch } from '@/lib/dashboard-session-transport';
import { SentinelStandby } from './sentinel-standby';

vi.mock('@/lib/dashboard-session-transport', () => ({ dashboardFetch: vi.fn() }));
afterEach(() => vi.unstubAllGlobals());

const down = () => Response.json({}, { status: 503, headers: { 'X-Orbis-Console': 'sentinel' } });
function open(status: object, reload = vi.fn()) {
  vi.mocked(dashboardFetch).mockImplementation(async () => Response.json(status));
  const client = new QueryClient();
  const view = render(
    <QueryClientProvider client={client}>
      <SentinelStandby reload={reload} />
    </QueryClientProvider>,
  );
  return { view, client, reload };
}

test('offers Sentinel at once when the dashboard is stopped', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => down()),
  );
  const { view, client, reload } = open({ available: true, coreState: 'exited', job: null });
  const link = await view.findByRole('link', { name: 'Open Sentinel' });
  expect(link.getAttribute('href')).toBe('/recovery/');
  expect(reload).not.toHaveBeenCalled();
  view.unmount();
  client.clear();
});

test('waits quietly for a starting dashboard and reloads once it answers itself', async () => {
  const fetcher = vi.fn(async () => down());
  vi.stubGlobal('fetch', fetcher);
  const { view, client, reload } = open({ available: true, coreState: 'running', job: null });
  await view.findByRole('heading', { name: 'Reconnecting to Orbis' });
  await waitFor(() => expect(client.getQueryData(['standby-status'])).toBeTruthy());
  expect(view.queryByRole('link')).toBeNull();
  fetcher.mockImplementation(async () => Response.json({ status: 'ok' }));
  await act(() => client.invalidateQueries({ queryKey: ['standby-health'] }));
  await waitFor(() => expect(reload).toHaveBeenCalled());
  view.unmount();
  client.clear();
});

test('names the update while one is running', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => down()),
  );
  const job = { id: '332e7f58-d7a9-459a-aecb-4b5cce086d3a', state: 'running', targetTag: 'v0.9.15-beta.2', phase: 'restarting' };
  const { view, client } = open({ available: true, coreState: 'exited', job });
  await view.findByText(/0\.9\.15/);
  expect(view.queryByRole('link')).toBeNull();
  view.unmount();
  client.clear();
});

test('stays asleep until someone wakes it', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => down()),
  );
  const { view, client, reload } = open({ available: true, coreState: 'exited', suspended: true, job: null });
  const button = await view.findByRole('button', { name: 'Wake Orbis' });
  expect(view.queryByRole('link')).toBeNull();
  expect(vi.mocked(dashboardFetch).mock.calls.some(([url]) => String(url).endsWith('/wake'))).toBe(false);
  act(() => button.click());
  await view.findByRole('heading', { name: 'Waking Orbis' });
  expect(vi.mocked(dashboardFetch)).toHaveBeenCalledWith('/recovery/api/wake', expect.objectContaining({ method: 'POST' }));
  expect(reload).not.toHaveBeenCalled();
  view.unmount();
  client.clear();
});

test('an accepted wake that leaves Orbis asleep can be tried again or taken to Sentinel', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => down()),
  );
  const { view, client, reload } = open({ available: true, coreState: 'exited', suspended: true, job: null });
  const wakes = () => vi.mocked(dashboardFetch).mock.calls.filter(([url]) => String(url).endsWith('/wake'));
  vi.mocked(dashboardFetch).mockClear();
  const button = await view.findByRole('button', { name: 'Wake Orbis' });
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    act(() => button.click());
    await view.findByRole('heading', { name: 'Waking Orbis' });
    expect(view.queryByRole('button')).toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(21_000));
    expect(view.getByRole('link', { name: 'Open Sentinel' }).getAttribute('href')).toBe('/recovery/');
    act(() => view.getByRole('button', { name: 'Try again' }).click());
    await act(() => vi.advanceTimersByTimeAsync(100));
    expect(wakes()).toHaveLength(2);
    expect(view.queryByRole('button', { name: 'Try again' })).toBeNull();
    expect(reload).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
    view.unmount();
    client.clear();
  }
});
