import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { dashboardFetch } from '@/lib/dashboard-session-transport';
import { setLook, type ThemeOfLook } from '@/modules/themes/active-look';
import { currentCover, useCover } from '@/modules/themes/session/session-cover';
import { SentinelStandby } from './sentinel-standby';

vi.mock('@/lib/dashboard-session-transport', () => ({ dashboardFetch: vi.fn() }));
afterEach(() => {
  setLook(null);
  sessionStorage.clear();
  vi.unstubAllGlobals();
});

const down = () => Response.json({}, { status: 503, headers: { 'X-Orbis-Console': 'sentinel' } });
function open(status: object, reload = vi.fn(), undress?: () => void) {
  vi.mocked(dashboardFetch).mockImplementation(async () => Response.json(status));
  const client = new QueryClient();
  const view = render(
    <QueryClientProvider client={client}>
      <SentinelStandby reload={reload} undress={undress} />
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
    expect(view.getByRole('button')).toBe(button);
    expect(button.getAttribute('aria-label')).toBe('Waking Orbis');
    expect(button.getAttribute('aria-busy')).toBe('true');
    act(() => button.click());
    expect(wakes()).toHaveLength(1);
    await act(() => vi.advanceTimersByTimeAsync(21_000));
    expect(view.getByRole('link', { name: 'Open Sentinel' }).getAttribute('href')).toBe('/recovery/');
    expect(view.getByRole('button', { name: 'Wake Orbis' })).toBe(button);
    expect(view.getByRole('heading', { name: 'Orbis is suspended' })).toBeTruthy();
    act(() => button.click());
    await act(() => vi.advanceTimersByTimeAsync(100));
    expect(wakes()).toHaveLength(2);
    expect(button.getAttribute('aria-busy')).toBe('true');
    expect(view.queryByRole('link')).toBeNull();
    expect(reload).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
    view.unmount();
    client.clear();
  }
});

test('the button has the focus from the start, and a refusal stands below it in plain words', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => down()),
  );
  const { view, client } = open({ available: true, coreState: 'exited', suspended: true, job: null });
  const button = await view.findByRole('button', { name: 'Wake Orbis' });
  expect(document.activeElement).toBe(button);
  vi.mocked(dashboardFetch).mockImplementation(async (url) =>
    String(url).endsWith('/wake')
      ? Response.json({ message: 'The disk of the server is full.' }, { status: 503 })
      : Response.json({ available: true, coreState: 'exited', suspended: true, job: null }),
  );
  act(() => button.click());
  expect((await view.findAllByText(/The disk of the server is full\./)).length).toBeGreaterThan(0);
  expect(view.getByRole('button', { name: 'Wake Orbis' })).toBe(button);
  expect(button.getAttribute('aria-busy')).not.toBe('true');
  expect(view.getByRole('link', { name: 'Open Sentinel' })).toBeTruthy();
  view.unmount();
  client.clear();
});

test('a theme draws every state itself, and Orbis nothing below it', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => down()),
  );
  const Screen = () => <p>{useCover()?.step}</p>;
  setLook({ id: 'hills', windows: false, categories: 'cards', theme: { screens: { shutdown: Screen } } as unknown as ThemeOfLook });
  const { view, client } = open({ available: true, coreState: 'exited', suspended: true, job: null });
  await waitFor(() => expect(currentCover()).toMatchObject({ reason: 'suspend', over: true, played: true, step: 'Orbis is suspended' }));
  expect(document.querySelector('.recovery-scene')).toBeNull();
  act(() => currentCover()?.wake?.());
  await waitFor(() => expect(currentCover()).toMatchObject({ waking: true, step: 'Waking Orbis' }));
  expect(vi.mocked(dashboardFetch)).toHaveBeenCalledWith('/recovery/api/wake', expect.objectContaining({ method: 'POST' }));
  view.unmount();
  client.clear();
  const stopped = open({ available: true, coreState: 'exited', job: null });
  await waitFor(() => expect(currentCover()).toMatchObject({ reason: 'restart', step: 'Reconnecting to Orbis', wake: undefined }));
  await waitFor(() => expect(currentCover()?.problem).toContain('does not answer'));
  stopped.view.unmount();
  stopped.client.clear();
  expect(currentCover()).toBeNull();
});

test('a press from before the page was ready wakes Orbis, and a theme whose button nobody can see gives way', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => down()),
  );
  const kept = document.createElement('div');
  kept.setAttribute('data-orbis-saved-screen', '');
  kept.dataset.pressed = '';
  document.body.append(kept);
  const Screen = () => null;
  const look = { id: 'hills', windows: false, categories: 'cards' as const, theme: { screens: { shutdown: Screen } } as unknown as ThemeOfLook };
  setLook(look);
  vi.mocked(dashboardFetch).mockClear();
  const undress = vi.fn(() => setLook(null));
  const { view, client } = open({ available: true, coreState: 'exited', suspended: true, job: null }, undefined, undress);
  await waitFor(() => expect(vi.mocked(dashboardFetch)).toHaveBeenCalledWith('/recovery/api/wake', expect.objectContaining({ method: 'POST' })));
  kept.remove();
  await waitFor(() => expect(undress).toHaveBeenCalledOnce(), { timeout: 4000 });
  expect(await view.findByRole('button', { name: 'Waking Orbis' })).toBeTruthy();
  expect(currentCover()).toBeNull();
  view.unmount();
  client.clear();
});
