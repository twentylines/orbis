import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { MemoryRouter, useLocation } from 'react-router';
import { afterEach, expect, test, vi } from 'vitest';
import { OrbisToaster } from '@/components/notifications/orbis-toaster';
import { orbisUpdateEligibilityOptions } from '@/desktop/core-update-api';
import { HostUpdateProvider } from '@/desktop/host-update-watch';
import { dashboardFetch } from '@/lib/dashboard-session-transport';
import { CoreInstallProvider } from '@/modules/updates/pages/core-install-notice';
import SetupUpdatePrompt from './setup-update-prompt';

vi.mock('@/lib/dashboard-session-transport', () => ({ dashboardFetch: vi.fn() }));
vi.mock('@/desktop/release-channels', () => ({
  orbisReleaseChannelsOptions: () => ({ queryKey: ['orbis-release-channels'], queryFn: async () => ({ current: 'nightly' }) }),
}));
vi.mock('@/context/app-context', () => ({ useAppContext: () => ({ user: { id: 7, operator: true } }) }));
vi.mock('@/desktop/preferences', () => ({ useDesktopDisplay: () => ({ preferences: { preset: 'graphite' }, resolvedMode: 'dark' }) }));
vi.mock('@/desktop/cluster', () => ({ useCluster: () => ({ merged: false }) }));
vi.mock('@/modules/interface-theme/theme-sound-events', () => ({ publishThemeSound: vi.fn() }));

const installed = 'v0.9.15-beta.26122402';
const tag = 'v0.9.15-beta.26122403';
const base = '4.13.0';
const planId = '3a8c6a76-2040-4962-be53-5e54730576e0';
const release = { tag, imageManifestUrl: 'https://example.invalid/manifest' };
const packageKey = ['orbis-host-package-job'];
const releasesKey = ['orbis-github-releases', 'nightly'];

function Page() {
  const [prompt, setPrompt] = useState<React.ReactNode>(() => <SetupUpdatePrompt onDone={() => setPrompt(null)} />);
  return (
    <>
      {prompt}
      <p>{useLocation().pathname}</p>
    </>
  );
}

function finish({ compatible = true, busy = false, current = false } = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Number.POSITIVE_INFINITY } } });
  client.setQueryData(['orbis-release-channels'], { current: 'nightly' });
  client.setQueryData(['orbis-installed-build'], { version: installed, runtipiCompatibility: base });
  client.setQueryData(releasesKey, current ? [{ ...release, tag: installed }] : [release]);
  client.setQueryData(['orbis-host-update-status'], {
    currentTag: installed,
    available: true,
    enrolled: true,
    imageMatches: true,
    coreState: 'running',
    coreHealth: 'healthy',
  });
  client.setQueryData(['orbis-host-packages'], {});
  client.setQueryData(packageKey, { job: busy ? { state: 'running' } : null });
  client.setQueryData(['orbis-host-restart'], { job: null });
  client.setQueryData(orbisUpdateEligibilityOptions(tag, 7, installed, base).queryKey, {
    tag,
    currentRuntipiVersion: base,
    targetRuntipiVersion: base,
    crossesRuntipiBoundary: false,
    hostUpdateSupported: compatible,
    warning: null,
  });
  render(
    <MemoryRouter initialEntries={['/dashboard']}>
      <QueryClientProvider client={client}>
        <HostUpdateProvider desktopReady>
          <OrbisToaster>
            <CoreInstallProvider session={{}} suspended={false}>
              <Page />
            </CoreInstallProvider>
          </OrbisToaster>
        </HostUpdateProvider>
      </QueryClientProvider>
    </MemoryRouter>,
  );
  return client;
}

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

test.each([{ compatible: false }, { current: true }])('skips a release that cannot be offered %j', (options) => {
  finish(options);
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(dashboardFetch).not.toHaveBeenCalled();
});

test('waits for package work, then honors Not now through later refreshes', async () => {
  const client = finish({ busy: true });
  expect(screen.queryByRole('dialog')).toBeNull();
  act(() => {
    client.setQueryData(packageKey, { job: { state: 'complete' } });
  });
  expect(await screen.findByRole('dialog')).toHaveTextContent('Orbis build 261224c is available');
  fireEvent.click(screen.getByRole('button', { name: 'Not now' }));
  act(() => {
    client.setQueryData(releasesKey, [{ ...release, body: 'Updated release notes' }]);
  });
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  expect(screen.getByText('/dashboard')).toBeInTheDocument();
  expect(dashboardFetch).not.toHaveBeenCalled();
});

test('leaves someone who already started using the desktop alone', async () => {
  const client = finish({ busy: true });
  fireEvent.pointerDown(document.body);
  act(() => {
    client.setQueryData(packageKey, { job: null });
  });
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(dashboardFetch).not.toHaveBeenCalled();
});

test('an interrupted offer never reopens on a later health check', async () => {
  const client = finish();
  expect(screen.getByRole('dialog')).toBeInTheDocument();
  act(() => {
    client.setQueryData(packageKey, { job: { state: 'running' } });
  });
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  await act(async () => {
    client.setQueryData(packageKey, { job: null });
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(dashboardFetch).not.toHaveBeenCalled();
});

test('downloads only the offered build and stops for the normal installation review', async () => {
  const request = vi
    .mocked(dashboardFetch)
    .mockResolvedValueOnce(Response.json({ targetTag: tag, planId, canDownload: true }))
    .mockResolvedValueOnce(Response.json({ state: 'ready' }));
  finish();
  fireEvent.click(screen.getByRole('button', { name: 'Download now' }));
  expect(await screen.findByText('/updates')).toBeInTheDocument();
  expect(await screen.findByRole('button', { name: 'Update' })).toBeInTheDocument();
  expect(request.mock.calls.map(([path, init]) => [path, init?.body])).toEqual([
    ['/api/host-updates/plan', JSON.stringify({ tag })],
    ['/api/host-updates/download', JSON.stringify({ planId })],
  ]);
});

test('a changed plan never reaches download or installation', async () => {
  const request = vi.mocked(dashboardFetch).mockResolvedValueOnce(Response.json({ targetTag: installed, planId, canDownload: true }));
  const client = finish();
  fireEvent.click(screen.getByRole('button', { name: 'Download now' }));
  await waitFor(() => expect(client.getMutationCache().getAll()[0]?.state.status).toBe('error'));
  expect(request).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole('button', { name: 'Update' })).toBeNull();
});
