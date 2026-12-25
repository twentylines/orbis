import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { PairedServerApps } from './cluster-views';
import { ClusterUpdates } from './cluster-updates';

const { server, request } = vi.hoisted(() => ({
  server: { id: 'attic', name: 'Attic', pairing: 'one', role: 'member' as const, local: false, url: 'https://attic.local' },
  request: vi.fn(),
}));
vi.mock('./cluster', () => ({
  clusterRequest: request,
  useCluster: () => ({ data: { role: 'admin', servers: [server] }, selectedId: server.id }),
}));
vi.mock('./preferences', () => ({ useDesktopDisplay: () => ({ preferences: {} }) }));
vi.mock('@/context/app-context', () => ({ useAppContext: () => ({ user: { operator: true } }) }));
vi.mock('@/modules/updates/pages/orbis-release-notes', () => ({ OrbisReleaseNotes: () => null }));
vi.mock('@/components/app-logo/app-logo', () => ({ AppLogo: () => null }));

let client: QueryClient;
const key = (resource: string) => ['cluster-server', server.id, resource, server.pairing];
const ready = { available: true, enrolled: true, imageMatches: true, currentTag: 'v1', coreState: 'running', coreHealth: 'healthy' };
let answers: Record<string, unknown>;
beforeEach(() => {
  client = new QueryClient();
  answers = {
    apps: { installed: [], addresses: {} },
    build: { version: 'v1' },
    release: { tag: 'v2', imageManifestUrl: 'manifest' },
    'update-status': ready,
  };
  request.mockImplementation(async (path: string) => {
    const answer = answers[path.split('/').at(-1) as string];
    if (answer instanceof Error) throw answer;
    return answer;
  });
});
afterEach(() => {
  cleanup();
  client.clear();
  request.mockReset();
});
const view = (page: React.ReactNode) =>
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter>{page}</MemoryRouter>
    </QueryClientProvider>,
  );

it('waits for Docker, retries its failure alone and never shows an old state as current', async () => {
  const docker = Promise.withResolvers<unknown>();
  answers['docker-apps'] = docker.promise;
  const page = view(<PairedServerApps servers={[server]} filters={{ search: '', category: '', sort: 'az' }} />);
  await waitFor(() => expect(client.getQueryData(key('apps'))).toBeDefined());
  expect(page.queryByText('No apps installed.')).toBeNull();
  docker.reject(new Error('Unavailable'));
  await page.findByText('Docker apps on Attic: Unavailable');
  expect(page.queryByText('No apps installed.')).toBeNull();
  answers['docker-apps'] = { apps: [{ id: 'photo', name: 'Photos', running: 1, containers: [{ state: 'running' }] }] };
  fireEvent.click(page.getByText('Retry'));
  await page.findByText('Running');
  expect(request.mock.calls.filter(([path]) => path.endsWith('/apps'))).toHaveLength(1);
  answers['docker-apps'] = new Error('Unavailable');
  await client.invalidateQueries({ queryKey: key('docker-apps') });
  await page.findByText('Docker apps on Attic: Unavailable');
  expect(page.queryByText('Running')).toBeNull();
  expect(page.getByText('Photos')).toBeVisible();
});

it('uses the same live reading for the heading, progress and update eligibility', async () => {
  const page = view(<ClusterUpdates />);
  await page.findByText('Update Orbis');
  client.setQueryData(key('update-status'), { ...ready, job: { state: 'running', message: 'Installing' } });
  await page.findByText('Installing');
  expect(page.getByText('Updating')).toBeVisible();
  expect(page.queryByText('Update Orbis')).toBeNull();
  client.setQueryData(key('update-status'), ready);
  await page.findByText('Update Orbis');
  answers['update-status'] = new Error('No response');
  await client.invalidateQueries({ queryKey: key('update-status') });
  await waitFor(() => expect(page.queryByText('Update Orbis')).toBeNull());
  expect(page.getAllByText('Offline')).toHaveLength(2);
});

it('shows an interrupted job even without a newer release or a job message', async () => {
  answers.release = null;
  answers['update-status'] = { ...ready, job: { state: 'interrupted', targetTag: 'v1' } };
  await view(<ClusterUpdates />).findByText(/The last update did not finish/);
});

it('withdraws the bulk confirmation when a reviewed server goes offline', async () => {
  const apps = {
    installed: [{ app: { status: 'running', version: 1 }, info: { name: 'Photos', urn: 'photos:store' }, metadata: { latestVersion: 2 } }],
  };
  answers.apps = apps;
  const page = view(<ClusterUpdates />);
  fireEvent.click(await page.findByText('Update all apps'));
  await page.findByText('Apps on Attic may restart');
  client.setQueryData(key('apps'), { ...apps, offline: {} });
  await waitFor(() => expect(page.queryByText('Update apps?')).toBeNull());
  expect(request.mock.calls.some(([path]) => path.endsWith('/command'))).toBe(false);
});
