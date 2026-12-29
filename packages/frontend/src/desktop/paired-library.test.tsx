import { getInstalledAppsQueryKey, getLinksQueryKey } from '@/api-client/@tanstack/react-query.gen';
import ClusterAppPreview from '@/modules/app/pages/cluster-app-preview';
import { UpdateAllDialog } from '@/modules/app/components/update-all-button/update-all-button';
import MyApps from '@/modules/app/pages/my-apps-page';
import { PairedPackageReview, PairedSystemCard, usePairedSystems, usePairedSystemWork } from '@/modules/updates/pages/paired-systems';
import { PairedAppUpdateRow, PairedOrbisCard, usePairedUpdates, useUpdatePairedOrbis } from '@/modules/updates/pages/paired-updates';
import { ClusterContext } from './cluster-context';
import type { Cluster } from './cluster';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const request = vi.hoisted(() => vi.fn());
vi.mock('@/lib/dashboard-session-transport', () => ({
  dashboardFetch: async (url: string, { method, body }: { method: string; body?: string }) => {
    try {
      const answer = await request(url.replace('/api/cluster', ''), method, body && JSON.parse(body));
      return answer instanceof Response ? answer : Response.json(answer ?? null);
    } catch (error) {
      return Response.json({ message: (error as Error).message }, { status: 500 });
    }
  },
}));
vi.mock('./preferences', () => ({ useDesktopDisplay: () => ({ preferences: { serverName: 'Library', appLaunch: {} } }) }));
vi.mock('@/modules/app/components/docker-apps/docker-apps', () => ({ DockerAppsSection: () => null }));
vi.mock('@/context/app-context', () => ({ useAppContext: () => ({ user: { operator: true }, userSettings: {} }) }));
vi.mock('@/components/app-logo/app-logo', () => ({ AppLogo: () => null }));

const local = { id: 'local', name: 'Local', role: 'admin' as const, local: true, url: '' };
const attic = { id: 'attic', name: 'Attic', pairing: 'one', role: 'member' as const, local: false, url: 'https://attic.local' };
const cellar = { ...attic, id: 'cellar', name: 'Cellar', url: 'https://cellar.local' };
const pair = (...servers: (typeof attic)[]): Cluster => ({ id: 'pair', name: 'Pair', localId: 'local', role: 'admin', servers: [local, ...servers] });
const app = (name: string, more: { status?: string; version?: number; latestVersion?: number; latestDockerVersion?: string } = {}) => ({
  app: { id: 1, createdAt: 1, status: more.status ?? 'running', version: more.version ?? 1 },
  info: { name, urn: `${name.toLowerCase()}:store`, available: true, no_gui: true, categories: ['photography'] },
  metadata: { latestVersion: more.latestVersion ?? 1, ...(more.latestDockerVersion ? { latestDockerVersion: more.latestDockerVersion } : {}) },
});
const ready = { available: true, enrolled: true, imageMatches: true, currentTag: 'v1', coreState: 'running', coreHealth: 'healthy' };
const key = (resource: string, server = attic) => ['cluster-server', server.id, resource, server.pairing];

let client: QueryClient;
let answers: Record<string, unknown>;
beforeEach(() => {
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
    },
  );
  client = new QueryClient();
  client.setQueryData(getInstalledAppsQueryKey(), { installed: [] });
  client.setQueryData(getLinksQueryKey(), { links: [] });
  client.setQueryData(['container-telemetry', '/api/system/containers?view=health'], { available: true, containers: [] });
  answers = {
    apps: { installed: [], addresses: {} },
    'docker-apps': { apps: [] },
    containers: { available: true, containers: [] },
    build: { version: 'v1' },
    release: { tag: 'v2', imageManifestUrl: 'manifest' },
    'update-status': ready,
  };
  request.mockImplementation(async (path: string, method?: string, body?: { action: string }) => {
    const [, , id, , resource = ''] = path.split('/');
    const name = method === 'POST' ? (body?.action ?? '') : resource;
    const answer = answers[`${id}/${name}`] ?? answers[name];
    if (answer instanceof Error) throw answer;
    return answer;
  });
});
afterEach(() => {
  cleanup();
  client.clear();
  request.mockReset();
  vi.unstubAllGlobals();
});
const view = (page: React.ReactNode, cluster = pair(attic), path = '/') =>
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[path]}>
        <ClusterContext.Provider
          value={{ data: cluster, selectedId: 'local', selectedServer: local, isPending: false, isError: false, refetch: vi.fn() }}
        >
          {page}
        </ClusterContext.Provider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
const reads = (resource: string) => request.mock.calls.filter(([path]) => path.endsWith(`/read/${resource}`));
const commands = () => request.mock.calls.filter(([, method]) => method === 'POST').map(([path, , body]) => [path.split('/')[2], body.action]);

function Updates({ here }: { here?: () => void }) {
  const updates = usePairedUpdates();
  const update = useUpdatePairedOrbis();
  return (
    <>
      <ul>
        {updates.apps.map((entry) => (
          <PairedAppUpdateRow
            key={`${entry.server.id}/${entry.item.info.urn}`}
            {...entry}
            others={updates.apps.filter((other) => other !== entry && other.single && other.item.info.urn === entry.item.info.urn)}
          />
        ))}
      </ul>
      {updates.orbis.map((entry) => (
        <PairedOrbisCard
          key={entry.server.id}
          entry={entry}
          pending={update.isPending}
          elsewhere={
            here && {
              names: ['Library', ...updates.orbis.filter((other) => other !== entry).map(({ server }) => server.name)],
              run: () => update.mutate({ chosen: updates.orbis, after: here }),
            }
          }
          onUpdate={() => update.mutate({ chosen: [entry] })}
          onRetry={vi.fn()}
        />
      ))}
    </>
  );
}

it('shows the apps of every server in one library, says where each is, and narrows it to one server', async () => {
  client.setQueryData(getInstalledAppsQueryKey(), { installed: [app('Photos')] });
  answers.apps = { installed: [app('Photos'), app('Music')], addresses: {} };
  const page = view(<MyApps />);
  await page.findByText('Music');
  expect(page.getByText('3 of 3 apps')).toBeVisible();
  const list = within(page.getByTestId('apps-list'));
  expect(list.getAllByRole('link').map((link) => link.getAttribute('href'))).toEqual([
    '/apps/servers/attic/store/music',
    '/apps/store/photos',
    '/apps/servers/attic/store/photos',
  ]);
  expect(list.getAllByText('Attic')).toHaveLength(2);
  expect(list.getAllByText('Library')).toHaveLength(1);
  // The menu of a theme acts on what this names.
  const targets = [...document.querySelectorAll<HTMLElement>('[data-app]')].map(({ dataset }) => dataset.app);
  expect(targets).toEqual(['attic/music:store', 'photos:store', 'attic/photos:store']);

  fireEvent.click(page.getByRole('radio', { name: 'Library' }));
  expect(page.getByText('1 of 1 apps')).toBeVisible();
  expect(page.queryByText('Music')).toBeNull();
  expect(list.queryByText('Library')).toBeNull();
  fireEvent.click(page.getByRole('radio', { name: 'Attic' }));
  expect(await page.findByText('2 of 2 apps')).toBeVisible();
});

const music = app('Music');
it.each([{ installed: [{ ...music, info: { ...music.info, no_gui: false } }] }, {}, null])(
  'keeps the own apps when a server answers in another form: %j',
  async (answer) => {
    client.setQueryData(getInstalledAppsQueryKey(), { installed: [app('Photos')] });
    answers.apps = answer;
    const page = view(<MyApps />);
    await waitFor(() => expect(client.getQueryData(key('apps'))).toBeDefined());
    expect(page.getByText('Photos')).toBeVisible();
  },
);

it('looks as it always did without a paired server', () => {
  client.setQueryData(getInstalledAppsQueryKey(), { installed: [app('Photos')] });
  const page = view(<MyApps />, pair());
  expect(page.getByText('1 of 1 apps')).toBeVisible();
  expect(page.queryByRole('radio')).toBeNull();
  expect(page.queryByText('Library')).toBeNull();
  expect(request).not.toHaveBeenCalled();
});

it('says that a server is away, keeps its last known apps and claims nothing about them', async () => {
  answers.apps = { installed: [app('Photos')], addresses: {}, offline: {} };
  answers.containers = { available: true, containers: [{ appUrn: 'photos:store', state: 'running', health: 'healthy' }] };
  const page = view(<MyApps />);
  await page.findByText(/You see its last known apps/);
  expect(page.getByText('Photos')).toBeVisible();
  expect(page.queryByText('APP_STATUS_RUNNING')).toBeNull();
  answers.apps = { installed: [app('Photos')], addresses: {} };
  fireEvent.click(page.getByText('Retry'));
  await waitFor(() => expect(page.queryByText(/You see its last known apps/)).toBeNull());
  expect(await page.findByText('APP_STATUS_RUNNING')).toBeVisible();
});

it('retries the Docker apps alone and never shows an old state as current', async () => {
  answers['docker-apps'] = new Error('Unavailable');
  const page = view(<MyApps />);
  await page.findByText('Unavailable');
  answers['docker-apps'] = { apps: [{ id: 'photo', name: 'Photos', running: 1, containers: [{ state: 'running' }] }] };
  fireEvent.click(page.getByText('Retry'));
  await page.findByText('Running');
  expect(page.getByText('Docker apps on Attic')).toBeVisible();
  expect(reads('apps')).toHaveLength(1);
  answers['docker-apps'] = new Error('Unavailable');
  await client.invalidateQueries({ queryKey: key('docker-apps') });
  await page.findByText('Unavailable');
  expect(page.queryByText('Running')).toBeNull();
  expect(page.getByText('Photos')).toBeVisible();
});

it('shares a member reading across its apps and shows partial failures', async () => {
  const container = { appUrn: 'photos:store', state: 'running', health: 'unhealthy', statsAvailable: true, cpuPercent: 12, memoryBytes: 512 };
  answers.apps = { installed: [app('Photos'), app('Music')], addresses: {} };
  answers.containers = { available: true, containers: [container, { ...container, health: 'healthy' }] };
  const page = view(
    <>
      <MyApps />
      <Routes>
        <Route path="/apps/servers/:serverId/:storeId/:appId" element={<ClusterAppPreview />} />
      </Routes>
    </>,
    pair(attic),
    '/apps/servers/attic/store/photos',
  );
  await page.findByText('CPU 24%');
  expect(page.getByText('Memory 1.0 KB')).toBeVisible();
  expect(page.getAllByText('Unhealthy')).toHaveLength(2);
  client.setQueryData(key('containers'), { available: true, containers: [container, { ...container, state: 'exited', statsAvailable: false }] });
  await waitFor(() => expect(page.getAllByText('Partly stopped')).toHaveLength(2));
  expect(page.queryByText('CPU 24%')).toBeNull();
  expect(reads('containers')).toHaveLength(1);
  answers.containers = new Error('Unavailable');
  await client.invalidateQueries({ queryKey: key('containers') });
  await page.findByText('Docker unavailable');
  expect(page.queryByText('Partly stopped')).toBeNull();
});

it('includes the main server categories in an empty member library without requesting container data', async () => {
  answers.apps = { installed: [app('Photos')], addresses: {} };
  const page = view(<MyApps />, {
    ...pair(),
    role: 'member',
    servers: [],
    admin: { id: 'attic', name: 'Attic', apps: true, pairing: 'one' },
  });
  await page.findByText('Photos');
  expect(page.getByText('1 of 1 apps')).toBeVisible();
  expect(page.queryByText('No apps in the Orbis library')).toBeNull();
  fireEvent.keyDown(page.getByLabelText('Category'), { key: 'Enter' });
  await page.findByText(/photography/i);
  expect(request.mock.calls.map(([path]) => path)).toEqual(['/servers/attic/read/apps']);
});

it('updates one app of a paired server, and only where that server allows it', async () => {
  const installed = [app('Photos', { latestVersion: 2 }), app('Music')];
  answers.apps = { installed, addresses: {}, actions: ['update'] };
  answers['cellar/apps'] = { installed, addresses: {} };
  answers.app = { accepted: true };
  const page = view(<Updates />, pair(attic, cellar));
  await waitFor(() => expect(page.getAllByText('Version 1 to 2')).toHaveLength(2));
  expect(page.queryByText('Music')).toBeNull();
  expect(page.queryByRole('button', { name: 'Update Photos on Cellar' })).toBeNull();
  fireEvent.click(await page.findByRole('button', { name: 'Update Photos on Attic' }));
  expect(commands()).toEqual([]);
  await page.findByRole('dialog', { name: 'Update Photos on Attic' });
  fireEvent.click(page.getByRole('button', { name: 'Update' }));
  await waitFor(() => expect(commands()).toEqual([['attic', 'app']]));
  expect(request.mock.calls.find(([, method]) => method === 'POST')?.[2].payload).toEqual({
    name: 'Photos',
    command: { action: 'update', urn: 'photos:store', installation: { id: 1, createdAt: 1 } },
  });
});

it('updates the installation it asked about, not the one that took its place meanwhile', async () => {
  const photos = app('Photos', { latestVersion: 2 });
  answers.apps = { installed: [photos], addresses: {}, actions: ['update'] };
  answers.app = { accepted: true };
  const page = view(<Updates />);
  fireEvent.click(await page.findByRole('button', { name: 'Update Photos on Attic' }));
  await page.findByRole('button', { name: 'Update' });
  const other = { ...photos, app: { ...photos.app, id: 99 }, metadata: { latestVersion: 3 } };
  client.setQueryData(key('apps'), { installed: [other], addresses: {}, actions: ['update'] });
  await page.findByText(/Version 1 to 3/);
  fireEvent.click(page.getByRole('button', { name: 'Update' }));
  await waitFor(() => expect(commands()).toHaveLength(1));
  expect(request.mock.calls.find(([, method]) => method === 'POST')?.[2].payload.command.installation.id).toBe(1);
});

it('keeps every server that the question about all updates named', async () => {
  const installed = [app('Photos', { latestVersion: 2 })];
  answers.apps = { installed, addresses: {}, actions: ['update'] };
  answers['update-apps'] = { queued: 1, failed: 0 };
  const page = view(<UpdateAllDialog anchor={{ current: null }} isOpen onClose={() => undefined} />);
  await page.findByText('Apps on Attic may restart during the update.');
  client.setQueryData(key('apps'), { installed, addresses: {}, offline: {}, actions: [] });
  await act(() => new Promise((done) => setTimeout(done, 50)));
  expect(page.getByText('Apps on Attic may restart during the update.')).toBeInTheDocument();
  fireEvent.click(page.getByRole('button', { name: 'MY_APPS_UPDATE_ALL_FORM_SUBMIT' }));
  await waitFor(() => expect(commands()).toEqual([['attic', 'update-apps']]));
});

it('offers no app update of a server that is away', async () => {
  answers.apps = { installed: [app('Photos', { latestVersion: 2 })], addresses: {}, actions: ['update'], offline: {} };
  const page = view(<Updates />);
  await page.findByText(/Offline/);
  expect(page.queryByText('Photos')).toBeNull();
});

it('asks whether an app is updated on one server or on every one that has it', async () => {
  const installed = [app('Photos', { latestVersion: 2 })];
  answers.apps = { installed, addresses: {}, actions: ['update'] };
  answers.app = { accepted: true };
  const page = view(<Updates />, pair(attic, cellar));
  fireEvent.click(await page.findByRole('button', { name: 'Update Photos on Attic' }));
  await page.findByText('Cellar has this update too.');
  fireEvent.click(page.getByRole('button', { name: 'Both servers' }));
  await waitFor(() =>
    expect(commands().sort()).toEqual([
      ['attic', 'app'],
      ['cellar', 'app'],
    ]),
  );
});

it('unfolds an app to what is new in it', async () => {
  const photos = app('Photos', { latestVersion: 2, latestDockerVersion: '2.1' });
  answers.apps = {
    installed: [{ ...photos, info: { ...photos.info, version: '2.0', source: 'https://github.com/x/photos' } }],
    addresses: {},
    actions: [],
  };
  answers['system/'] = {
    project: 'https://github.com/x/photos/releases',
    release: { tag: 'v2.1', body: 'Albums load faster', url: 'https://github.com/x/photos/releases/v2.1', publishedAt: null },
  };
  const asked = () => request.mock.calls.map(([path]) => path).filter((path) => path.startsWith('/api/system'));
  const page = view(<Updates />);
  await page.findByText('Version 2.0 to 2.1');
  expect(asked()).toEqual([]);
  fireEvent.click(page.getByRole('button', { name: /^Photos/ }));
  await page.findByText('Albums load faster', {}, { timeout: 5000 });
  expect(asked()).toEqual(['/api/system/app-release-notes?source=https%3A%2F%2Fgithub.com%2Fx%2Fphotos&version=2.1']);
  expect(page.getByRole('link', { name: 'App page' })).toHaveAttribute('href', '/apps/servers/attic/store/photos');
});

it('updates Orbis on all servers, the others before this one', async () => {
  answers['plan-orbis'] = { planId: 'plan', targetTag: 'v2' };
  answers['apply-orbis'] = {};
  const here = vi.fn();
  const page = view(<Updates here={here} />, pair(attic, cellar));
  await page.findByRole('button', { name: 'Update Orbis on Attic' });
  fireEvent.click(await page.findByRole('button', { name: 'Update Orbis on Cellar' }));
  await page.findByText('Library and Attic have this update too. Apps keep running.');
  expect(page.getByRole('button', { name: 'Only Cellar' })).toBeEnabled();
  expect(commands()).toEqual([]);
  fireEvent.click(page.getByRole('button', { name: 'All 3 servers' }));
  await waitFor(() => expect(here).toHaveBeenCalledTimes(1));
  expect(
    commands()
      .map((entry) => entry.join(' '))
      .sort(),
  ).toEqual(['attic apply-orbis', 'attic plan-orbis', 'cellar apply-orbis', 'cellar plan-orbis']);
});

it('leaves this server alone when another one refused its update', async () => {
  answers['plan-orbis'] = new Error('Not enough space');
  const here = vi.fn();
  const page = view(<Updates here={here} />);
  fireEvent.click(await page.findByRole('button', { name: 'Update Orbis on Attic' }));
  fireEvent.click(await page.findByRole('button', { name: 'Both servers' }));
  await waitFor(() => expect(commands()).toEqual([['attic', 'plan-orbis']]));
  await waitFor(() => expect(page.getByRole('button', { name: 'Update Orbis on Attic' })).not.toHaveAttribute('aria-disabled'));
  expect(here).not.toHaveBeenCalled();
});

it('uses the same live reading for the state, the progress and the button', async () => {
  const page = view(<Updates />);
  await page.findByRole('button', { name: 'Update Orbis on Attic' });
  client.setQueryData(key('update-status'), { ...ready, job: { state: 'running', message: 'Installing' } });
  await page.findByText('Installing');
  expect(page.queryByRole('button', { name: 'Update Orbis on Attic' })).toBeNull();
  client.setQueryData(key('update-status'), ready);
  fireEvent.click(await page.findByRole('button', { name: 'Update Orbis on Attic' }));
  await page.findByRole('dialog', { name: 'Update Orbis on Attic?' });
  answers['update-status'] = new Error('No response');
  await client.invalidateQueries({ queryKey: key('update-status') });
  await page.findByText(/^Offline\./);
  await waitFor(() => expect(page.queryByRole('dialog', { name: 'Update Orbis on Attic?' })).toBeNull());
  expect(commands()).toEqual([]);
});

it('shows an interrupted job even without a newer release or a job message', async () => {
  answers.release = null;
  answers['update-status'] = { ...ready, job: { state: 'interrupted', targetTag: 'v1' } };
  await view(<Updates />).findByText(/The last update did not finish/);
});

it('accepts an empty release response from a server with no published builds', async () => {
  answers.release = new Response(null);
  const page = view(<Updates />);
  await page.findByText(/Up to date/);
  expect(page.queryByText(/release check failed/)).toBeNull();
});

it('checks the build again when a server that was offline on arrival returns', async () => {
  answers.build = new Error('No response');
  answers.apps = { installed: [], addresses: {}, offline: {} };
  const page = view(<Updates />);
  await page.findByText(/^Offline\./);
  answers.build = { version: 'v1' };
  client.setQueryData(key('apps'), { installed: [], addresses: {} });
  await page.findByRole('button', { name: 'Update Orbis on Attic' });
});

it('keeps offline apps visible without offering a dashboard link or an update', async () => {
  answers.apps = { installed: [app('Photos', { latestVersion: 2 })], addresses: {}, offline: {} };
  answers['docker-apps'] = { apps: [{ id: 'notes', name: 'Notes', running: 1, containers: [] }] };
  const page = view(
    <>
      <MyApps />
      <Routes>
        <Route path="/apps/servers/:serverId/:storeId/:appId" element={<ClusterAppPreview />} />
      </Routes>
    </>,
    pair(attic),
    '/apps/servers/attic/store/photos',
  );
  await page.findByText(/cannot be reached right now/);
  await page.findByText('Notes');
  expect(page.queryAllByRole('link', { name: /Open Attic|opens the dashboard/ })).toHaveLength(0);
  expect(page.queryByText('MY_APPS_UPDATE_AVAILABLE')).toBeNull();
});

const planId = '0a7a2ab6-6c41-4a5e-8d6b-0b9b7f3f2c11';
const bash = { name: 'bash', installedVersion: '1', candidateVersion: '2', downloadBytes: 1, security: false, ready: true, sources: [] };
const system = (more = {}) => ({
  available: true,
  operatingSystem: 'Debian 13',
  readiness: 'available',
  readyPackageCount: 1,
  deferredPackageCount: 0,
  packages: [bash],
  ...more,
});
const reviewed = (extra: object[] = []) => ({
  planId,
  createdAt: Date.now() / 1000,
  expiresAt: Date.now() / 1000 + 600,
  selected: [bash],
  operations: [{ name: 'bash', installedVersion: '1', candidateVersion: '2', action: 'upgrade' }, ...extra],
});
const systemCommands = () => commands().filter(([, action]) => !['packages', 'packages-job', 'restart-status'].includes(String(action)));

function Systems() {
  const work = usePairedSystemWork();
  return (
    <>
      {usePairedSystems(usePairedUpdates()).map((system) => (
        <PairedSystemCard key={system.server.id} system={system} work={work} />
      ))}
      <PairedPackageReview {...work} />
    </>
  );
}
const withSystems = (more = {}) =>
  Object.assign(answers, {
    packages: system(),
    'packages-job': { available: true, job: null },
    'restart-status': { available: true, rebootRequired: false, job: null },
    'packages-plan': reviewed(),
    'packages-apply': { jobId: planId, state: 'queued' },
    ...more,
  });

it('updates the system of another server after a question', async () => {
  withSystems();
  const page = view(<Systems />);
  fireEvent.click(await page.findByRole('button', { name: 'Update the system on Attic' }));
  await page.findByRole('dialog', { name: 'Install 1 update on Attic?' });
  expect(systemCommands()).toEqual([]);
  answers['packages-job'] = { available: true, job: { id: planId, state: 'running', createdAt: 1, output: { text: 'Reading\nUnpacking bash' } } };
  fireEvent.click(page.getByRole('button', { name: 'Install updates' }));
  await page.findByText('Unpacking bash');
  expect(systemCommands()).toEqual([
    ['attic', 'packages-plan'],
    ['attic', 'packages-apply'],
  ]);
  expect(page.queryByRole('button', { name: 'Update the system on Attic' })).toBeNull();
});

it('asks again before it installs packages nobody chose', async () => {
  withSystems({ 'packages-plan': reviewed([{ name: 'readline', installedVersion: null, candidateVersion: '3', action: 'install' }]) });
  const page = view(<Systems />);
  fireEvent.click(await page.findByRole('button', { name: 'Update the system on Attic' }));
  fireEvent.click(await page.findByRole('button', { name: 'Install updates' }));
  await page.findByText('readline');
  expect(systemCommands()).toEqual([['attic', 'packages-plan']]);
  fireEvent.click(page.getByRole('button', { name: 'Include and update' }));
  await waitFor(() => expect(systemCommands()).toContainEqual(['attic', 'packages-apply']));
});

it('restarts another server once its updates need it, and says so while it is away', async () => {
  withSystems({
    packages: system({ readyPackageCount: 0, packages: [], rebootRequired: true }),
    'restart-status': { available: true, rebootRequired: true, job: null },
    'restart-plan': { planId },
    'restart-apply': { jobId: planId, state: 'restarting' },
  });
  const page = view(<Systems />);
  fireEvent.click(await page.findByRole('button', { name: 'Restart Attic' }));
  await page.findByRole('dialog', { name: 'Restart Attic?' });
  answers['restart-status'] = { available: true, job: { id: planId, state: 'restarting', createdAt: Date.now() / 1000, message: '' } };
  fireEvent.click(page.getByRole('button', { name: 'Restart' }));
  await page.findByText('Restarting');
  expect(systemCommands()).toEqual([
    ['attic', 'restart-plan'],
    ['attic', 'restart-apply'],
  ]);
  answers['update-status'] = new Error('No response');
  await client.invalidateQueries({ queryKey: key('update-status') });
  await page.findByText('Restarting');
});

it('says that an older server has to update Orbis first, and leaves a server without its tools to be set up', async () => {
  withSystems({
    'attic/packages-job': new Error('Paired server: Unsupported cluster command.'),
    'cellar/packages': { available: false, setupPackages: ['packagekit'], operatingSystem: 'Fedora 43' },
    'packages-setup': { jobId: planId, state: 'queued' },
  });
  const page = view(<Systems />, pair(attic, cellar));
  await page.findByText('Update Orbis on this server first');
  expect(page.queryByRole('button', { name: /Attic/ })).toBeNull();
  fireEvent.click(await page.findByRole('button', { name: 'Turn on system updates on Cellar' }));
  await page.findByText('Installs packagekit and what they need.');
  fireEvent.click(page.getByRole('button', { name: 'Install' }));
  await waitFor(() => expect(systemCommands()).toEqual([['cellar', 'packages-setup']]));
});
