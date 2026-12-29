import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import toast from 'react-hot-toast';
import { OrbisToaster } from '@/components/notifications/orbis-toaster';
import { dashboardFetch } from '@/lib/dashboard-session-transport';
import { publishThemeSound } from '@/modules/interface-theme/theme-sound-events';
import { changeSetup } from '@/components/setup/setup-session';
import { HostUpdateProvider } from './host-update-watch';
import { WindowVisibilityContext } from './window-visibility';

vi.mock('@/lib/dashboard-session-transport', () => ({ dashboardFetch: vi.fn() }));
vi.mock('@/context/app-context', () => ({ useAppContext: () => ({ user: { operator: true } }) }));
vi.mock('@/desktop/release-channels', () => ({
  orbisReleaseChannelsOptions: () => ({ queryKey: ['orbis-release-channels'], queryFn: async () => ({ current: 'nightly' }) }),
}));
vi.mock('@/desktop/preferences', () => ({ useDesktopDisplay: () => ({ preferences: { preset: 'graphite' }, resolvedMode: 'dark' }) }));
vi.mock('@/modules/interface-theme/theme-sound-events', () => ({ publishThemeSound: vi.fn() }));

const job = { state: 'complete', id: '3a8c6a76-2040-4962-be53-5e54730576e0', targetTag: 'v0.9.14-rc.1' };
const status = { available: true, imageMatches: true, currentTag: job.targetTag, coreHealth: 'healthy', job };

function desktop() {
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Number.POSITIVE_INFINITY, retry: false } } });
  client.setQueryData(['orbis-host-update-status'], status);
  client.setQueryData(['orbis-installed-build'], { version: job.targetTag });
  client.setQueryData(['orbis-release-channels'], { current: 'nightly' });
  client.setQueryData(['orbis-github-releases', 'nightly'], []);
  client.setQueryData(['orbis-host-packages'], {});
  client.setQueryData(['orbis-host-package-job'], { job: null });
  client.setQueryData(['orbis-host-restart'], { job: null });
  return (ready: boolean, visible = true) => (
    <QueryClientProvider client={client}>
      <WindowVisibilityContext.Provider value={visible}>
        <HostUpdateProvider desktopReady={ready}>
          <OrbisToaster />
        </HostUpdateProvider>
      </WindowVisibilityContext.Provider>
    </QueryClientProvider>
  );
}

afterEach(() => {
  cleanup();
  changeSetup({ covers: false });
  toast.remove();
  vi.resetAllMocks();
});

test('waits for the visible desktop before consuming the one-time update notice and playing its entrance', async () => {
  const view = desktop();
  const claim = vi.mocked(dashboardFetch).mockResolvedValue(Response.json({ show: true }));
  const { rerender } = render(view(false));
  expect(claim).not.toHaveBeenCalled();
  rerender(view(true, false));
  expect(claim).not.toHaveBeenCalled();
  expect(publishThemeSound).not.toHaveBeenCalled();
  rerender(view(true));
  expect(await screen.findByText('Update complete')).toBeInTheDocument();
  expect(screen.getByRole('status')).toHaveTextContent('Orbis 0.9.14 GC is ready.');
  expect(claim).toHaveBeenCalledWith(
    '/api/host-updates/completion-notice',
    expect.objectContaining({ method: 'POST', body: JSON.stringify({ id: job.id }) }),
  );
  rerender(view(false));
  rerender(view(true));
  expect(claim).toHaveBeenCalledTimes(1);
  expect(publishThemeSound).toHaveBeenCalledExactlyOnceWith('notification.success');
});

test('holds an approved notice if the desktop becomes hidden while claiming it', async () => {
  const view = desktop();
  let approve!: () => void;
  vi.mocked(dashboardFetch).mockImplementation(
    () =>
      new Promise((resolve) => {
        approve = () => resolve(Response.json({ show: true }));
      }),
  );
  const { rerender } = render(view(true));
  rerender(view(true, false));
  await act(async () => approve());
  expect(screen.queryByRole('status')).toBeNull();
  expect(publishThemeSound).not.toHaveBeenCalled();
  rerender(view(true));
  expect(await screen.findByText('Update complete')).toBeInTheDocument();
  expect(dashboardFetch).toHaveBeenCalledTimes(1);
});

test('a notice already consumed by another desktop stays silent', async () => {
  const view = desktop();
  vi.mocked(dashboardFetch).mockResolvedValue(Response.json({ show: false }));
  render(view(true));
  await waitFor(() => expect(dashboardFetch).toHaveBeenCalledTimes(1));
  expect(screen.queryByRole('status')).toBeNull();
  expect(publishThemeSound).not.toHaveBeenCalled();
});

test('the first setup ends without a word about an update, also afterwards', async () => {
  changeSetup({ covers: true });
  const view = desktop();
  vi.mocked(dashboardFetch).mockResolvedValue(Response.json({ show: true }));
  const { rerender } = render(view(true));
  await waitFor(() => expect(dashboardFetch).toHaveBeenCalledTimes(1));
  changeSetup({ covers: false });
  await act(async () => rerender(view(true)));
  expect(screen.queryByRole('status')).toBeNull();
  expect(dashboardFetch).toHaveBeenCalledTimes(1);
});
