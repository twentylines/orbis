import { expect, test } from 'bun:test';
import { orbisReleaseChannelStatus } from '@runtipi/common/schemas/orbis-release-channel';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { preloadMarkdown } from '@/components/markdown/late-markdown';
import { appContextQueryKey, getInstalledAppsOptions, userContextQueryKey } from '@/api-client/@tanstack/react-query.gen';
import { AppContextProvider } from '@/context/app-context';
import { UserContextProvider } from '@/context/user-context';
import { ClusterContext } from '@/desktop/cluster-context';
import { DisplayContext } from '@/desktop/preferences';
import { installedOrbisBuildOptions, orbisReleaseHistoryOptions, orbisReleasesOptions } from '@/desktop/orbis-release';
import { orbisReleaseChannelsOptions } from '@/desktop/release-channels';
import { sentinelStatusOptions } from '../sentinel-status';
import { SentinelVersions, versionQueryKey } from '@/modules/settings/containers/sentinel-versions';
import { hostPackageInventoryOptions } from '@/desktop/host-package-inventory';
import { orbisUpdateEligibilityOptions } from '@/desktop/core-update-api';
import { OrbisUpdateNotice } from '@/desktop/orbis-update-notice';
import { HostUpdateProvider } from '@/desktop/host-update-watch';
import Updates, { checkUpdateSources } from './updates';

await preloadMarkdown();

function renderVersions(blocked = false, failed = false) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, retryOnMount: false, staleTime: Number.POSITIVE_INFINITY } } });
  if (failed)
    client
      .getQueryCache()
      .build(client, { queryKey: versionQueryKey })
      .setState({ status: 'error', error: new Error('Private diagnostic') });
  else
    client.setQueryData(versionQueryKey, {
      installed: 'v0.9.14-beta.3',
      channel: 'nightly',
      complete: true,
      offline: null,
      versions: [
        { tag: 'v0.9.14-beta.2', operation: 'downgrade' },
        { tag: 'v0.9.13-beta.1', operation: 'downgrade' },
        { tag: 'v0.9.14-beta.4', operation: 'update' },
      ],
    });
  const markup = renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <SentinelVersions token="fixture" blocked={blocked} dashboard installation={null} onSubmitting={() => {}} onInstall={() => {}} />
    </QueryClientProvider>,
  );
  expect(client.getMutationCache().getAll()).toHaveLength(0);
  client.clear();
  return markup;
}

test('Sentinel offers only eligible versions and requires an explicit review', () => {
  const markup = renderVersions();
  expect(markup).toContain('Choose a version');
  expect(markup).toContain('Select a release');
  expect(markup).not.toContain('0.9.13');
  expect(markup).toContain('Review version');
  expect(markup).not.toContain('Back to controls');
  expect(markup).not.toContain('Cancel');
  expect(markup).not.toContain('Force downgrade');
});
test('a running update leaves the versions readable but installs none', () => {
  const markup = renderVersions(true);
  expect(markup).toContain('Wait for the update to finish, or stop it');
  expect(markup).toContain('Choose a version');
  expect(markup).not.toContain('0.9.13');
  expect(markup).not.toContain('Review version');
});
test('a catalog failure offers retry without disclosing diagnostics', () => {
  const markup = renderVersions(false, true);
  expect(markup).toContain('>Retry</button>');
  expect(markup).not.toContain('Private diagnostic');
});

function renderLocalUpdates({
  operator = true,
  legacyHelper = false,
  externalPackages = false,
  setupPackages,
  jobState,
  packageRefresh = false,
  archived = false,
  operatingSystem = 'Ubuntu 24.04 LTS',
  releaseBody = 'Release notes',
  releaseChannel = 'stable',
  lookup,
  section = 'system',
  coreRequest,
  runningCore = false,
  unbackedInterrupted = false,
  queryClient,
  packagesReady = 'available',
  readyCount = 1,
  deferredCount = 0,
  includeAppUpdate = false,
  appUpdating = false,
  critical = false,
  installedStatus,
  releaseEligible = true,
  installedTag = 'v0.1.0',
  targetTag = 'v0.2.0',
  imageState = 'matches',
}: {
  operator?: boolean;
  legacyHelper?: boolean;
  externalPackages?: boolean;
  setupPackages?: string[];
  jobState?: 'running' | 'complete' | 'failed';
  packageRefresh?: boolean;
  archived?: boolean;
  operatingSystem?: string;
  releaseBody?: string;
  releaseChannel?: 'stable' | 'nightly';
  lookup?: 'channel' | 'release' | 'refresh' | 'failed';
  section?: 'system' | 'apps';
  coreRequest?: 'review';
  runningCore?: boolean;
  unbackedInterrupted?: boolean;
  queryClient?: QueryClient;
  packagesReady?: 'available' | 'unavailable' | 'legacy';
  readyCount?: number;
  deferredCount?: number;
  includeAppUpdate?: boolean;
  appUpdating?: boolean;
  critical?: boolean;
  installedStatus?: 'critical' | 'deprecated';
  releaseEligible?: boolean;
  installedTag?: string;
  targetTag?: string;
  imageState?: string;
} = {}) {
  const client = queryClient ?? new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Number.POSITIVE_INFINITY } } });
  client.setQueryData(appContextQueryKey(), { user: { id: 7, operator }, version: { current: '4.10.1' } });
  client.setQueryData<unknown>(getInstalledAppsOptions().queryKey, {
    installed:
      includeAppUpdate || appUpdating
        ? [
            {
              app: { version: appUpdating ? 3 : 2, status: 'running' },
              info: { urn: 'notes:community', name: 'Notes' },
              metadata: { latestVersion: 3 },
            },
          ]
        : [],
  });
  if (appUpdating) {
    client.setQueryData(['tasks'], {
      tasks: [{ appUrn: 'notes:community', action: 'update', status: 'running', phase: 'verifying', updatedAt: '2026-12-04T00:00:00.000Z' }],
    });
  }
  client.setQueryData(installedOrbisBuildOptions().queryKey, {
    version: installedTag,
    commit: '0123456789ab',
    imageDigest: null,
    runtipiCompatibility: '4.10.1',
  });
  client.setQueryData(orbisReleaseChannelsOptions().queryKey, { ...orbisReleaseChannelStatus, current: releaseChannel });
  client.setQueryData(orbisReleasesOptions(releaseChannel).queryKey, [
    {
      tag: targetTag,
      installedStatus,
      imageManifestUrl: 'https://example.test/manifest.json',
      publishedAt: null,
      body: releaseBody,
      priority: critical ? 'critical' : undefined,
      url: 'https://example.test/release',
    },
  ]);
  client.setQueryData(orbisUpdateEligibilityOptions(targetTag, 7, installedTag, '4.10.1').queryKey, {
    tag: targetTag,
    currentRuntipiVersion: '4.10.1',
    targetRuntipiVersion: releaseEligible ? '4.10.1' : '4.12.0',
    crossesRuntipiBoundary: !releaseEligible,
    hostUpdateSupported: releaseEligible,
    warning: null,
  });
  client.setQueryData(['orbis-host-update-status'], {
    available: true,
    enrolled: true,
    imageMatches: imageState === 'matches',
    imageState,
    coreState: 'running',
    coreHealth: 'healthy',
    currentTag: installedTag,
    job: unbackedInterrupted
      ? {
          id: 'core',
          state: 'interrupted',
          phase: 'installing',
          backupPolicy: 'none',
          message: 'This update has no automatic data backup. Preserve its state for local recovery review.',
        }
      : runningCore
        ? { id: 'core', state: 'running', message: 'Downloading image' }
        : null,
    capabilities: externalPackages ? ['restart.v1', 'packages.external.v1'] : legacyHelper ? ['restart.v1'] : ['restart.v1', 'packages.refresh.v1'],
  });
  if (!client.getQueryData(hostPackageInventoryOptions().queryKey))
    client.setQueryData(
      hostPackageInventoryOptions().queryKey,
      externalPackages
        ? { available: false, operatingSystem: 'Arch Linux', setupPackages, reason: 'Manage packages using pacman.' }
        : {
            available: true,
            operatingSystem,
            checkedAt: '2026-11-19T05:00:00Z',
            packageCount: readyCount + deferredCount,
            readiness: packagesReady === 'legacy' ? undefined : packagesReady,
            readyPackageCount: packagesReady === 'available' ? readyCount : undefined,
            deferredPackageCount: packagesReady === 'available' ? deferredCount : undefined,
            packages: Array.from({ length: readyCount + deferredCount }, (_, index) => ({
              name: `test-package-${index}`,
              installedVersion: '1',
              candidateVersion: '2',
              downloadBytes: 1024,
              security: false,
              sources: [],
              ready: packagesReady === 'available' ? index < readyCount : undefined,
            })),
          },
    );
  client.setQueryData(['orbis-host-package-job'], {
    available: true,
    job: jobState
      ? {
          id: 'job',
          state: jobState,
          kind: packageRefresh ? 'refresh' : undefined,
          message: 'Recorded package operation',
          lastUpdateOutput: archived ? { text: 'Archived installation output' } : undefined,
          lastUpdate: !archived && packageRefresh && jobState === 'complete' ? { id: 'previous', state: 'complete' } : undefined,
        }
      : null,
  });
  client.setQueryData(userContextQueryKey(), { isLoggedIn: true });
  client.setQueryData(sentinelStatusOptions(true).queryKey, {
    available: true,
    state: 'healthy',
    installedVersion: '0.1.0',
    availableVersion: null,
  });
  if (coreRequest) {
    client.getMutationCache().build(
      client,
      { mutationKey: ['orbis-compatibility', 'update', 7, 'v0.1.0'] },
      {
        status: 'pending',
        error: null,
        failureReason: null,
        data: undefined,
        variables: 'v0.2.0',
        context: undefined,
        failureCount: 0,
        isPaused: false,
        submittedAt: Date.now(),
      },
    );
  }
  if (lookup === 'channel') client.removeQueries({ queryKey: orbisReleaseChannelsOptions().queryKey });
  const releaseKey = orbisReleasesOptions(releaseChannel).queryKey;
  if (lookup === 'release') client.removeQueries({ queryKey: releaseKey });
  if (lookup === 'refresh') client.getQueryCache().find({ queryKey: releaseKey })?.setState({ fetchStatus: 'fetching' });
  if (lookup === 'failed')
    client
      .getQueryCache()
      .find({ queryKey: releaseKey })
      ?.setState({ status: 'error', error: new Error('Unavailable') });
  const markup = renderToStaticMarkup(
    <MemoryRouter initialEntries={[`/updates?section=${section}`]}>
      <QueryClientProvider client={client}>
        <UserContextProvider>
          <AppContextProvider>
            <ClusterContext.Provider
              value={{
                data: undefined,
                selectedId: 'local',
                selectedServer: undefined,
                select: () => undefined,
                isPending: false,
                isError: false,
                refetch: async () => undefined,
              }}
            >
              <DisplayContext.Provider value={{ preferences: { serverName: 'Library' }, resolvedMode: 'dark' } as never}>
                <HostUpdateProvider>
                  <OrbisUpdateNotice />
                  <Updates />
                </HostUpdateProvider>
              </DisplayContext.Provider>
            </ClusterContext.Provider>
          </AppContextProvider>
        </UserContextProvider>
      </QueryClientProvider>
    </MemoryRouter>,
  );
  if (!queryClient) client.clear();
  return markup;
}

test('Updates uses the OS inventory warmed by the desktop while the next check runs', async () => {
  const client = new QueryClient();
  try {
    const options = hostPackageInventoryOptions();
    const cached = { available: true, operatingSystem: 'Fedora Linux 45', packages: [] };
    await client.prefetchQuery({ ...options, queryFn: async () => cached });
    let refreshes = 0;
    const read = async () => {
      refreshes++;
      return cached;
    };
    await client.fetchQuery({ ...options, queryFn: read });
    expect(refreshes).toBe(0);
    const refreshing = client.fetchQuery({ ...options, staleTime: 0, queryFn: read });
    const markup = renderLocalUpdates({ queryClient: client });
    expect(markup).toContain('Fedora Linux 45');
    expect(markup).toContain('data-brand="fedora"');
    expect(markup).not.toContain('Reading the host package cache');
    await refreshing;
    expect(refreshes).toBe(1);
  } finally {
    client.clear();
  }
});

test('default System view brings the Orbis, OS and service statuses together while Applications stays separate', () => {
  const markup = renderLocalUpdates();
  expect(markup).toMatch(
    /<button[^>]*role="tab"[^>]*aria-selected="true"[^>]*>.*?<span>System<\/span><span class="desktop-updates-tab-count" aria-hidden="true"><span class="orbis-control-label">2<\/span><\/span><\/button>/,
  );
  expect(markup).toMatch(/<section[^>]*desktop-updates-apps[^>]*role="tabpanel"[^>]*hidden=""/);
  for (const heading of ['Orbis', 'Sentinel']) {
    expect(markup).toMatch(new RegExp(`<h2[^>]*>${heading}</h2>`));
  }
  expect(markup).toContain('<span aria-hidden="false">Operating system</span>');
  expect(markup).toMatch(/desktop-updates-sentinel[^>]*>[\s\S]*<h3[^>]*>System connection<\/h3>/);
  expect(markup).not.toMatch(/<h2[^>]*>Host service<\/h2>/);
  expect(markup).toContain('aria-label="Update"');
  expect(markup).not.toMatch(/<button[^>]*\stitle=/);
  expect(markup).toContain('Update system');
  expect(markup).toContain('1 update ready');
  expect(markup).toMatch(
    /class="os-actions"><button[^>]*package-open[^>]*aria-expanded="false"[^>]*>.*?Package details<\/span>.*?<\/button><div class="update-download"[^>]*><button[^>]*aria-label="Update system"/,
  );
  expect(markup).toContain('Package details and exclusions');
  expect(markup).not.toContain('Installed build details');
  const preview = renderLocalUpdates({ installedTag: 'v0.9.15-beta.26122401', targetTag: 'v0.9.15-beta.26122402', releaseChannel: 'nightly' });
  expect(preview).toContain('Installed <strong>Orbis Preview</strong></p><p class="desktop-build-number">Build 261224</p>');
  expect(preview).toContain('Update available <strong>Orbis Preview</strong>');
  expect(preview).toContain('<span part="section.title">Build 261224b</span>');
  expect(markup).toContain('Last checked <time dateTime="2026-11-19T05:00:00Z">');
  expect(markup).toContain('>Release notes</p>');
  expect(markup).toContain('/settings?tab=updates');
  expect(markup.match(/<button[^>]*desktop-update-check[^>]*>/g)).toHaveLength(1);
  expect(markup.indexOf('desktop-update-check')).toBeLessThan(markup.indexOf('desktop-updates-card-orbis'));
});

test('the Orbis action follows the release status without labelling the release by the selected channel', () => {
  const markup = renderLocalUpdates({ releaseChannel: 'nightly' });
  expect(markup).toMatch(
    /Update available <strong>Orbis 0\.2\.0<\/strong><\/p><\/div><div class="update-download"[^>]*><button[^>]*aria-label="Update"/,
  );
});

test('an unsupported preview is listed without an install action or availability claim', () => {
  const markup = renderLocalUpdates({ releaseChannel: 'nightly', releaseEligible: false });
  expect(markup).toContain('Latest release <strong>Orbis 0.2.0</strong>');
  expect(markup).toContain('This release requires a supported Orbis Host updater.');
  expect(markup).not.toContain('aria-label="Update"');
  expect(markup).not.toContain('Update available <strong>Orbis 0.2.0</strong>');
});

test('legacy helper capabilities and operator permissions still control system actions and inventory details', () => {
  const legacy = renderLocalUpdates({ legacyHelper: true });
  expect(legacy).toContain('System service update needed');
  expect(legacy).toContain('View setup guide');
  expect(legacy).toMatch(/<button[^>]*desktop-update-check[^>]*aria-disabled="false"[^>]*>/);
  const member = renderLocalUpdates({ operator: false });
  expect(member).toContain('Host package details require an operator account.');
  expect(member).not.toContain('Filter package details');
  expect(member).toMatch(/<button[^>]*desktop-update-check[^>]*aria-disabled="false"[^>]*>/);
  expect(member).not.toContain('Update system');
  expect(member).toMatch(/<button[^>]*aria-label="Update"[^>]*disabled=""[^>]*>/);
});

test('the global check runs both admitted sources independently even if one fails', async () => {
  const started: string[] = [];
  const activity: boolean[] = [];
  const pending = { current: false };
  let finishPackages!: (value: string) => void;
  const packages = new Promise<string>((resolve) => {
    finishPackages = resolve;
  });
  const request = {
    blocked: false,
    onChecking: (value: boolean) => activity.push(value),
    checkOrbis: () => {
      started.push('orbis');
      throw new Error('release unavailable');
    },
    checkSystem: () => {
      started.push('os');
      return packages;
    },
  };
  const result = checkUpdateSources(pending, request);
  await Promise.resolve();
  expect(started).toEqual(['orbis', 'os']);
  expect(await checkUpdateSources(pending, request)).toBeUndefined();
  expect(started).toEqual(['orbis', 'os']);
  expect(activity).toEqual([true]);
  finishPackages('checked');
  expect(await result).toMatchObject([{ status: 'rejected' }, { status: 'fulfilled', value: 'checked' }]);
  expect(activity).toEqual([true, false]);
  expect(await checkUpdateSources(pending, { ...request, blocked: true })).toBeUndefined();
  expect(started).toEqual(['orbis', 'os']);
  expect(await checkUpdateSources(pending, { ...request, checkOrbis: async () => 'checked', checkSystem: undefined })).toEqual([
    { status: 'fulfilled', value: 'checked' },
  ]);
});

test('initial Orbis discovery uses the same scanning view as a manual check', () => {
  for (const lookup of ['channel', 'release'] as const) {
    const markup = renderLocalUpdates({ lookup });
    expect(markup).toContain('data-check-transition="check"');
    expect(markup.match(/Checking for updates…/g)).toHaveLength(1);
    expect(markup).toMatch(/desktop-update-check[^>]*aria-disabled="true"[^>]*aria-busy="true"/);
    expect(markup).toMatch(/desktop-update-views" hidden="" inert=""/);
    expect(markup).not.toContain('Checking published Orbis releases');
    expect(markup).not.toContain('Checking the selected release channel');
  }
});

test('Orbis discovery leaves cached results, applications and ongoing operations visible', () => {
  const cached = renderLocalUpdates({ lookup: 'refresh' });
  expect(cached).toContain('Update available');
  expect(cached).not.toContain('desktop-update-scanning');
  for (const options of [{ section: 'apps' }, { runningCore: true }, { unbackedInterrupted: true }, { jobState: 'running' }] as const) {
    expect(renderLocalUpdates({ ...options, lookup: 'release' })).not.toContain('desktop-update-scanning');
  }
  const failed = renderLocalUpdates({ lookup: 'failed' });
  expect(failed).not.toContain('desktop-update-scanning');
  expect(failed).toContain('Couldn’t check for updates');
});

test('a failed system check says so in one line, without a time or advice', () => {
  const markup = renderLocalUpdates({ jobState: 'failed', packageRefresh: true, readyCount: 0 });
  expect(markup).toContain('Couldn’t check for updates');
  expect(markup).not.toContain('Last checked');
  expect(markup).not.toMatch(/Use Check for updates|packages are unchanged/);
  expect(renderLocalUpdates({ jobState: 'failed', packageRefresh: true, readyCount: 2 })).toContain('2 updates ready');
});

test('an active check replaces the inventory and keeps the toolbar in place', () => {
  const markup = renderLocalUpdates({ jobState: 'running', packageRefresh: true });
  expect(markup).toMatch(/desktop-update-check[^>]*aria-disabled="true"[^>]*aria-busy="true"/);
  expect(markup).toContain('Checking for updates…');
  expect(markup.slice(markup.indexOf('desktop-update-scanning'), markup.indexOf('desktop-update-views'))).not.toContain('orbis-logo');
  expect(markup).toMatch(/desktop-update-views" hidden="" inert=""/);
  expect(markup).toContain('1 update ready');
  expect(markup).toContain('Package details and exclusions');
  expect(markup).toMatch(/<button[^>]*aria-label="Update system"[^>]*disabled=""/);
});

test('system history keeps the last check and status in the OS header until the log is requested', () => {
  const active = renderLocalUpdates({ jobState: 'running' });
  expect(active.match(/data-brand="ubuntu"/g)).toHaveLength(1);
  expect(active).toContain('Installing system updates');
  expect(active).toContain('View live output');
  expect(active).not.toContain('package-open');
  expect(active).not.toContain('Last update');
  const ready = renderLocalUpdates({ jobState: 'complete' });
  expect(ready).toContain('Package details and exclusions');
  expect(ready).toContain('aria-label="Update system"');
  expect(ready).not.toContain('Last update');
  expect(active).not.toContain('aria-label="Updating system"');
  expect(active).toContain('desktop-os-operation');
  expect(renderLocalUpdates({ jobState: 'complete', packageRefresh: true, readyCount: 0, archived: true })).toContain('Last update');
  expect(renderLocalUpdates({ jobState: 'complete', packageRefresh: true, readyCount: 0 })).toContain('Last update');
  expect(renderLocalUpdates({ jobState: 'complete', packageRefresh: true, readyCount: 1 })).not.toContain('Last update');
  const complete = renderLocalUpdates({ jobState: 'complete', readyCount: 0, operatingSystem: 'Fedora Linux 45' });
  expect(complete).toMatch(/<strong>Up to date<\/strong>.*?Last checked <time dateTime="2026-11-19T05:00:00Z">.*?Last update/);
  expect(complete).not.toContain('Last update details');
  expect(complete.match(/data-brand="fedora"/g)).toHaveLength(1);
  expect(complete).toContain('Last update');
  expect(complete).toMatch(/aria-expanded="false" aria-controls="[^"]+"><span part="button.label" class="orbis-control-label">Last update/);
  expect(complete).not.toContain('Recorded package operation');
  expect(complete).not.toContain('<progress');
});

test('Orbis and distro branding uses the installed logo and a neutral icon for unrecognized hosts', () => {
  const ubuntu = renderLocalUpdates();
  expect(ubuntu).toMatch(/data-brand="orbis"[^>]*><svg class="orbis-logo"/);
  expect(ubuntu).toMatch(/data-brand="ubuntu"[^>]*><svg[^>]*tabler-icon-brand-ubuntu/);
  expect(renderLocalUpdates({ operatingSystem: 'Debian GNU/Linux 13 (trixie)' })).toMatch(/data-brand="debian"[^>]*><img[^>]*alt=""/);
  expect(renderLocalUpdates({ operatingSystem: 'Red Hat Enterprise Linux 10' })).toContain('tabler-icon-brand-redhat');

  for (const [name, brand] of Object.entries({
    'Raspberry Pi OS 13': 'raspberrypi',
    'Fedora Linux 45 (KDE Plasma Desktop Edition)': 'fedora',
    'Arch Linux': 'archlinux',
    'Linux Mint 22': 'linuxmint',
    'openSUSE Leap 16.0': 'opensuse',
    'Rocky Linux 10': 'rockylinux',
    'AlmaLinux 10': 'almalinux',
    'CentOS Stream 10': 'centos',
    'EndeavourOS Linux': 'endeavouros',
    'Alpine Linux v3.22': 'alpinelinux',
    'Manjaro Linux': 'manjaro',
    'elementary OS 8': 'elementary',
    'Pop!_OS 24.04': 'popos',
    'Zorin OS 18': 'zorin',
    'Gentoo Linux': 'gentoo',
    'NixOS 26.05': 'nixos',
  }))
    expect(renderLocalUpdates({ operatingSystem: name })).toContain(`data-brand="${brand}"`);
  const unknown = renderLocalUpdates({ operatingSystem: 'Linux appliance based on Ubuntu' });
  expect(unknown).toContain('Linux appliance based on Ubuntu');
  expect(unknown).toContain('tabler-icon-device-desktop-cog');
  expect(unknown).not.toContain('tabler-icon-brand-ubuntu');
  expect(renderLocalUpdates({ operatingSystem: '' })).toContain('tabler-icon-device-desktop-cog');
});

test('new releases show their full changelog even when the notes are long', () => {
  const markup = renderLocalUpdates({ releaseBody: 'Long release notes. '.repeat(50) });
  expect(markup).toMatch(/<article part="section" class="desktop-release-note"><header>/);
  expect(markup).toContain('View release on GitHub');
  expect(markup).toContain('Long release notes.');
  expect(markup).toMatch(/<\/header><div class="desktop-release-note-content" role="region" aria-label="Release notes" tabindex="0">/i);
});

test('Orbis status covers unresolved preflight, transfers to the host job, and clears on failure', async () => {
  const reviewing = renderLocalUpdates({ coreRequest: 'review' });
  expect(reviewing).toContain('Checking release…</strong>');

  const queryClient = new QueryClient();
  try {
    const { promise, reject } = Promise.withResolvers<never>();
    const applying = queryClient
      .getMutationCache()
      .build(queryClient, {
        mutationKey: ['orbis-compatibility', 'update', 7, 'v0.1.0', 'apply'],
        mutationFn: () => promise,
      })
      .execute('v0.2.0');
    expect(renderLocalUpdates({ queryClient })).toContain('Suspending Orbis</strong>');

    const installing = renderLocalUpdates({ queryClient, runningCore: true });
    expect(installing).toContain('Installing Orbis</strong><span part="notice.text">Downloading image');
    expect(installing).not.toContain('Suspending Orbis');

    reject(new Error('Could not verify backup storage.'));
    await expect(applying).rejects.toThrow('Could not verify backup storage.');
    const failed = renderLocalUpdates({ queryClient });
    expect(failed).not.toContain('Could not verify backup storage.');
    expect(failed).toContain('Orbis is checking whether the update started.');
    expect(failed).not.toContain('Suspending Orbis');
    const refused = Object.assign(new Error('There is not enough free space.'), { status: 400 });
    await queryClient
      .getMutationCache()
      .build(queryClient, { mutationKey: ['orbis-compatibility', 'update', 7, 'v0.1.0', 'apply'], mutationFn: () => Promise.reject(refused) })
      .execute('v0.2.0')
      .catch(() => undefined);
    const rejected = renderLocalUpdates({ queryClient });
    expect(rejected).toContain('There is not enough free space.');
    expect(rejected).not.toContain('Orbis is checking whether the update started.');
  } finally {
    queryClient.clear();
  }
});

test('a dashboard that is not the installed one names the command that repairs it', () => {
  expect(renderLocalUpdates({ imageState: 'differs' })).toContain('run <code part="code">orbis install</code> to repair it');
  const unknown = renderLocalUpdates({ imageState: 'unknown' });
  expect(unknown).toContain('could not check the installed version');
  expect(unknown).not.toContain('orbis install');
  expect(renderLocalUpdates()).not.toContain('orbis install');
});

test('the release overview keeps its changelog beside Orbis, with local recovery in About', () => {
  const markup = renderLocalUpdates();
  expect(markup).toMatch(
    /desktop-updates-card-orbis[\s\S]*aria-label="Update"[\s\S]*desktop-updates-release[\s\S]*>Changelog<\/h3>[\s\S]*desktop-updates-host[\s\S]*desktop-updates-sentinel/,
  );
  expect(markup).not.toContain('Local recovery');
});

test('partial changelogs keep the available notes without adding a fallback row', () => {
  const client = new QueryClient();
  try {
    client.setQueryData(orbisReleaseHistoryOptions('v0.1.0', 'v0.2.0', 'stable').queryKey, {
      releases: [],
      complete: false,
      truncated: false,
    });
    const markup = renderLocalUpdates({ queryClient: client, releaseBody: 'Latest fixes' });
    expect(markup).toContain('Latest fixes');
    expect(markup).not.toContain('earlier release notes');
    expect(markup).not.toContain('Browse all releases');
  } finally {
    client.clear();
  }
});

test('a blocked critical release keeps its priority without enabling installation', () => {
  const markup = renderLocalUpdates({ critical: true, releaseEligible: false });
  expect(markup).toContain('aria-label="Critical update"');
  expect(markup).not.toContain('aria-label="Update"');
  expect(renderLocalUpdates()).not.toContain('aria-label="Critical update"');
});

test('package readiness counts deferred packages without building the package list before entry', () => {
  const markup = renderLocalUpdates({ readyCount: 2, deferredCount: 1 });
  expect(markup).toContain('2 updates ready');
  expect(markup).toContain('3 available · 1 deferred by APT');
  expect(markup).toContain('2 selected');
  expect(markup).toContain('Package details and exclusions');
  expect(markup).not.toContain('Filter package details');
});

test('a whole update uses the full count even when package details are truncated', () => {
  const queryClient = new QueryClient();
  queryClient.setQueryData(hostPackageInventoryOptions().queryKey, {
    available: true,
    fullUpgradeOnly: true,
    manager: 'packagekit',
    readiness: 'available',
    packageCount: 1300,
    readyPackageCount: 1300,
    truncated: true,
    packages: [],
  });
  const markup = renderLocalUpdates({ queryClient });
  expect(markup).toContain('1300 updates ready');
  expect(markup).not.toContain('per update');
  expect(markup).not.toMatch(/\d+ selected/);
  expect(markup).toMatch(/<button[^>]*aria-label="Update system"[^>]*>/);
});

test('zero ready is distinct from unreadable or legacy readiness, with no install action', () => {
  const deferred = renderLocalUpdates({ readyCount: 0, deferredCount: 2 });
  expect(deferred).toContain('Updates deferred');
  expect(deferred).toContain('2 available · 2 deferred by APT');
  expect(deferred).not.toContain('aria-label="Update system"');
  const unavailable = renderLocalUpdates({ packagesReady: 'unavailable' });
  expect(unavailable).toContain('Couldn’t check which updates are ready');
  expect(unavailable).not.toContain('aria-label="Update system"');
  const legacy = renderLocalUpdates({ packagesReady: 'legacy' });
  expect(legacy).toContain('The system service needs an update first.');
  expect(legacy).not.toContain('aria-label="Update system"');
});

test('an interrupted no-backup update offers recovery without promising automatic restore', () => {
  const markup = renderLocalUpdates({ unbackedInterrupted: true });
  expect(markup).toContain('>Recover interrupted update</button>');
  expect(markup).not.toContain('>Check update state</button>');
  expect(markup).not.toContain('>Restore previous release</button>');
  expect(markup).toContain('Preserve its state for local recovery review.');
});

test('each available app update opens an interactive review for operators', () => {
  const operator = renderLocalUpdates({ includeAppUpdate: true });
  expect(operator).toContain('<ul part="list" class="desktop-updates-app-list">');
  expect(operator).toMatch(/class="desktop-update-app-info" aria-expanded="false"/);
  expect(operator).toContain('aria-label="Update Notes" aria-haspopup="dialog"');
  expect(renderLocalUpdates({ includeAppUpdate: true, operator: false })).not.toContain('aria-label="Update Notes"');
});

test('an active task keeps its app visible after the installed version matches the catalogue', () => {
  const markup = renderLocalUpdates({ appUpdating: true });
  expect(markup).toContain('Verifying application</output>');
  expect(markup).toContain('aria-label="Notes: Verifying application" aria-disabled="true"');
  expect(markup).not.toContain('Version 3 to 3');
  expect(markup).not.toContain('aria-label="Update Notes"');
});

test('externally managed packages keep Core updates available without a legacy service warning', () => {
  const markup = renderLocalUpdates({ externalPackages: true });
  expect(markup).toContain('data-brand="archlinux"');
  expect(markup.match(/Manage packages using pacman[.]/g)).toHaveLength(1);
  expect(markup).toContain('aria-label="Update"');
  expect(markup).not.toContain('checking for system updates');
  expect(markup).not.toContain('desktop-host-package-error');
});

test('missing update tools use the existing download control and disclose dependencies only to operators', () => {
  const options = { externalPackages: true, setupPackages: ['packagekit', 'python-gobject'] };
  const markup = renderLocalUpdates(options);
  expect(markup).toContain('aria-label="Enable system updates"');
  expect(markup).toContain('packagekit, python-gobject');
  expect(markup).not.toContain('Manage packages using pacman.');
  expect(renderLocalUpdates({ ...options, operator: false })).not.toContain('Enable system updates');
});

test('the bar and update card agree on compatible, blocked and current releases', () => {
  for (const [targetTag, releaseEligible, actionable] of [
    ['v0.2.0', true, true],
    ['v0.2.0', false, false],
    ['v0.1.0', true, false],
  ] as const) {
    const view = renderLocalUpdates({ targetTag, critical: true, releaseEligible });
    expect(view.includes('desktop-update-notice-critical')).toBe(actionable);
    expect(view.includes('aria-label="Update"')).toBe(actionable);
  }
});

test('the installed release alone cannot enable an update', () => {
  const view = renderLocalUpdates({
    installedTag: 'v0.9.14-rc.1',
    targetTag: 'v0.9.14-rc.1',
    critical: true,
  });
  expect(view).not.toContain('desktop-update-notice-critical');
  expect(view).not.toContain('aria-label="Update"');
});

test('installed warnings stay visible even when there is no newer release', () => {
  for (const installedStatus of ['critical', 'deprecated'] as const) {
    const view = renderLocalUpdates({ installedStatus, targetTag: 'v0.1.0' });
    expect(view).toContain(installedStatus === 'critical' ? 'Critical vulnerability' : 'Deprecated build');
    expect(view).not.toContain('Update to Orbis');
  }
});
