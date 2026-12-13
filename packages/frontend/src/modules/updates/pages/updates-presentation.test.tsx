import { expect, test } from 'bun:test';
import { orbisReleaseChannelStatus } from '@runtipi/common/schemas/orbis-release-channel';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { appContextQueryKey, getInstalledAppsOptions, userContextQueryKey } from '@/api-client/@tanstack/react-query.gen';
import { AppContextProvider } from '@/context/app-context';
import { UserContextProvider } from '@/context/user-context';
import { ClusterContext } from '@/desktop/cluster-context';
import { installedOrbisBuildOptions, orbisPublishedReleasesOptions, orbisReleasesOptions } from '@/desktop/orbis-release';
import { orbisReleaseChannelsOptions } from '@/desktop/release-channels';
import { sentinelStatusOptions } from '../sentinel-status';
import { OrbisDowngrade } from './orbis-downgrade';
import { orbisUpdateEligibilityOptions } from '@/desktop/core-update-api';
import Updates, { checkUpdateSources } from './updates';

function renderDowngrade({ enabled = true, failed = false, active = true } = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, retryOnMount: false, staleTime: Number.POSITIVE_INFINITY } } });
  client.setQueryData(appContextQueryKey(), { user: { id: 7, operator: true } });
  const options = orbisPublishedReleasesOptions('nightly');
  if (failed) {
    client
      .getQueryCache()
      .build(client, { queryKey: options.queryKey })
      .setState({ status: 'error', error: new Error('Private diagnostic must not render') });
  } else {
    client.setQueryData(options.queryKey, {
      complete: true,
      releases: [
        {
          tag: 'v0.1.0-beta.125',
          imageManifestUrl: 'https://example.test/manifest.json',
          publishedAt: null,
          body: '',
          url: 'https://example.test/release',
        },
      ],
    });
  }
  let requests = 0;
  const markup = renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <AppContextProvider>
        <OrbisDowngrade
          installed="v0.1.0-beta.126"
          channel="nightly"
          active={active}
          enabled={enabled}
          request={async () => {
            requests += 1;
            throw new Error('Rendering must not dispatch a host operation');
          }}
        />
      </AppContextProvider>
    </QueryClientProvider>,
  );
  client.clear();
  return { markup, requests };
}

test('downgrade is a permanent labelled section with the primary Downgrade action', () => {
  const { markup, requests } = renderDowngrade();
  expect(markup).toContain('<section class="desktop-downgrade" aria-label="Downgrade">');
  expect(markup).toContain('<h3>Downgrade</h3>');
  expect(markup).not.toContain('<details');
  expect(markup).not.toContain('<summary');
  expect(markup).toContain('>Downgrade</button>');
  expect(markup).not.toContain('Open last downgrade plan');
  expect(markup).toContain('A downgrade removes newer features and security fixes.');
  expect(markup).not.toContain('Force downgrade');
  expect(requests).toBe(0);
});

test('unhealthy hosts retain the idle safeguard and cannot start a downgrade', () => {
  const { markup, requests } = renderDowngrade({ enabled: false });
  expect(markup).toContain('The server must be healthy and idle to downgrade.');
  expect(markup).not.toContain('>Downgrade</button>');
  expect(requests).toBe(0);
});

test('release failure exposes an explicit Retry without raw diagnostics or disclosure instructions', () => {
  const { markup, requests } = renderDowngrade({ failed: true });
  expect(markup).toContain('role="alert">Previous releases could not be loaded.');
  expect(markup).toContain('>Retry</button>');
  expect(markup).not.toContain('Close and reopen');
  expect(markup).not.toContain('Private diagnostic');
  expect(requests).toBe(0);
  expect(renderDowngrade({ failed: true, active: false }).markup).toMatch(/<button[^>]*disabled=""[^>]*>Retry<\/button>/);
});

function renderLocalUpdates({
  operator = true,
  legacyHelper = false,
  externalPackages = false,
  setupPackages,
  jobState,
  packageRefresh = false,
  operatingSystem = 'Ubuntu 24.04 LTS',
  releaseBody = 'Release notes',
  releaseChannel = 'stable',
  coreRequest,
  runningCore = false,
  unbackedInterrupted = false,
  queryClient,
  packagesReady = 'available',
  readyCount = 1,
  deferredCount = 0,
  includeAppUpdate = false,
  appUpdating = false,
  releaseEligible = true,
}: {
  operator?: boolean;
  legacyHelper?: boolean;
  externalPackages?: boolean;
  setupPackages?: string[];
  jobState?: 'running' | 'complete';
  packageRefresh?: boolean;
  operatingSystem?: string;
  releaseBody?: string;
  releaseChannel?: 'stable' | 'nightly';
  coreRequest?: 'review';
  runningCore?: boolean;
  unbackedInterrupted?: boolean;
  queryClient?: QueryClient;
  packagesReady?: 'available' | 'unavailable' | 'legacy';
  readyCount?: number;
  deferredCount?: number;
  includeAppUpdate?: boolean;
  appUpdating?: boolean;
  releaseEligible?: boolean;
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
    version: 'v0.1.0',
    commit: '0123456789ab',
    buildNumber: '261212b',
    imageDigest: null,
    runtipiCompatibility: '4.10.1',
  });
  client.setQueryData(orbisReleaseChannelsOptions().queryKey, { ...orbisReleaseChannelStatus, current: releaseChannel });
  client.setQueryData(orbisReleasesOptions(releaseChannel).queryKey, [
    {
      tag: 'v0.2.0',
      imageManifestUrl: 'https://example.test/manifest.json',
      publishedAt: null,
      body: releaseBody,
      url: 'https://example.test/release',
    },
  ]);
  client.setQueryData(orbisUpdateEligibilityOptions('v0.2.0', 7, 'v0.1.0', '4.10.1', false).queryKey, {
    tag: 'v0.2.0',
    currentRuntipiVersion: '4.10.1',
    targetRuntipiVersion: releaseEligible ? '4.10.1' : '4.12.0',
    crossesRuntipiBoundary: !releaseEligible,
    hostUpdateSupported: releaseEligible,
    warning: null,
  });
  client.setQueryData(['orbis-host-update-status'], {
    available: true,
    enrolled: true,
    imageMatches: true,
    coreState: 'running',
    coreHealth: 'healthy',
    currentTag: 'v0.1.0',
    job: unbackedInterrupted
      ? {
          id: 'core',
          state: 'interrupted',
          phase: 'recovery-required',
          backupPolicy: 'none',
          message: 'This update has no automatic data backup. Preserve its state for local recovery review.',
        }
      : runningCore
        ? { id: 'core', state: 'running', message: 'Downloading image' }
        : null,
    capabilities: externalPackages ? ['restart.v1', 'packages.external.v1'] : legacyHelper ? ['restart.v1'] : ['restart.v1', 'packages.refresh.v1'],
  });
  client.setQueryData(
    ['orbis-host-packages'],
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
    job: jobState ? { id: 'job', state: jobState, kind: packageRefresh ? 'refresh' : undefined, message: 'Recorded package operation' } : null,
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
  const markup = renderToStaticMarkup(
    <MemoryRouter>
      <QueryClientProvider client={client}>
        <UserContextProvider>
          <AppContextProvider>
            <ClusterContext.Provider
              value={{
                data: undefined,
                selectedId: 'local',
                selectedServer: undefined,
                merged: false,
                select: () => undefined,
                isPending: false,
                isError: false,
                refetch: async () => undefined,
              }}
            >
              <Updates />
            </ClusterContext.Provider>
          </AppContextProvider>
        </UserContextProvider>
      </QueryClientProvider>
    </MemoryRouter>,
  );
  if (!queryClient) client.clear();
  return markup;
}

test('default System view brings the Orbis, OS and service statuses together while Applications stays separate', () => {
  const markup = renderLocalUpdates();
  expect(markup).toMatch(/<button[^>]*role="tab"[^>]*aria-selected="true"[^>]*>.*?<span>System<\/span><\/button>/);
  expect(markup).toMatch(/<section[^>]*desktop-updates-apps[^>]*role="tabpanel"[^>]*hidden=""/);
  for (const heading of ['Orbis', 'Operating system', 'Sentinel']) {
    expect(markup).toMatch(new RegExp(`<h2[^>]*>${heading}</h2>`));
  }
  expect(markup).toMatch(/desktop-updates-sentinel[^>]*>[\s\S]*<h3>System connection<\/h3>/);
  expect(markup).not.toMatch(/<h2[^>]*>Host service<\/h2>/);
  expect(markup).toContain('Update Orbis');
  expect(markup).toContain('Update system');
  expect(markup).toContain('1 update ready');
  expect(markup).toMatch(/Operating system<\/h2>(?:<p>[^<]+<\/p>)?<\/div><div class="update-download"[^>]*><button[^>]*aria-label="Update system"/);
  expect(markup).toContain('Package details and exclusions');
  expect(markup).not.toContain('Installed build details');
  expect(markup).toMatch(/Installed <strong>[^<]+<\/strong><\/p><p class="desktop-build-number">Build 261212b<\/p>/);
  expect(markup).toContain('Last checked <time dateTime="2026-11-19T05:00:00Z">');
  expect(markup).toContain('>Release notes</p>');
  expect(markup).toContain('/settings?tab=updates');
  expect(markup.match(/<button[^>]*desktop-update-check[^>]*>/g)).toHaveLength(1);
  expect(markup.indexOf('desktop-update-check')).toBeLessThan(markup.indexOf('desktop-updates-card-orbis'));
});

test('the Orbis action follows the release status without labelling the release by the selected channel', () => {
  const markup = renderLocalUpdates({ releaseChannel: 'nightly' });
  expect(markup).toMatch(
    /Update available <strong>0\.2\.0<\/strong><\/p><\/div><div class="update-download"[^>]*><button[^>]*aria-label="Update Orbis"/,
  );
});

test('an unsupported Nightly is listed without an install action or availability claim', () => {
  const markup = renderLocalUpdates({ releaseChannel: 'nightly', releaseEligible: false });
  expect(markup).toContain('Latest release <strong>0.2.0</strong>');
  expect(markup).toContain('This release requires a supported Orbis Host updater.');
  expect(markup).not.toContain('aria-label="Update Orbis"');
  expect(markup).not.toContain('Update available <strong>0.2.0</strong>');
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
  expect(member).toMatch(/<button[^>]*aria-label="Update Orbis"[^>]*disabled=""[^>]*>/);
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

test('an active OS check updates the status line without removing the inventory or its guarded actions', () => {
  const markup = renderLocalUpdates({ jobState: 'running', packageRefresh: true });
  expect(markup).toMatch(/desktop-update-check[^>]*aria-disabled="true"[^>]*aria-busy="true"/);
  expect(markup).toMatch(/desktop-os-check-status[^>]*data-checking="true"/);
  expect(markup).toMatch(/desktop-os-check-active[^>]*aria-hidden="false"[^>]*>.*Checking operating system updates…/);
  expect(markup).toMatch(/desktop-os-check-idle[^>]*aria-hidden="true"[^>]*>Last checked/);
  expect(markup).toContain('1 update ready');
  expect(markup).toContain('Package details and exclusions');
  expect(markup).toMatch(/<button[^>]*aria-label="Update system"[^>]*disabled=""/);
});

test('active package progress stays in the System view and completed output remains available through its disclosure', () => {
  const active = renderLocalUpdates({ jobState: 'running' });
  expect(active).toContain('Installing system updates');
  expect(active).toContain('View live output');
  expect(active).toMatch(/<button[^>]*aria-busy="true"[^>]*aria-label="Updating system"[^>]*disabled=""[^>]*>/);
  const complete = renderLocalUpdates({ jobState: 'complete' });
  expect(complete).toMatch(/data-state="complete"[^>]*><details><summary>/);
  expect(complete).toContain('System update complete');
  expect(complete).toContain('Recorded package operation');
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
  expect(markup).toMatch(/<article class="desktop-release-note"><header>/);
  expect(markup).toContain('View release on GitHub');
  expect(markup).toContain('Long release notes.');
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
    expect(installing).toContain('Installing Orbis</strong><span>Downloading image');
    expect(installing).not.toContain('Suspending Orbis');

    reject(new Error('Could not verify backup storage.'));
    await expect(applying).rejects.toThrow('Could not verify backup storage.');
    const failed = renderLocalUpdates({ queryClient });
    expect(failed).toContain('Could not verify backup storage.');
    expect(failed).not.toContain('Suspending Orbis');
  } finally {
    queryClient.clear();
  }
});

test('the release overview keeps its changelog beside Orbis, with local recovery in About', () => {
  const markup = renderLocalUpdates();
  expect(markup).toMatch(
    /desktop-updates-card-orbis[\s\S]*aria-label="Update Orbis"[\s\S]*desktop-updates-release[\s\S]*>Changelog<\/h3>[\s\S]*desktop-updates-host[\s\S]*desktop-updates-sentinel/,
  );
  expect(markup).not.toContain('Local recovery');
});

test('package readiness counts deferred packages without building the package list before entry', () => {
  const markup = renderLocalUpdates({ readyCount: 2, deferredCount: 1 });
  expect(markup).toContain('2 updates ready');
  expect(markup).toContain('3 available · 1 deferred by APT');
  expect(markup).toContain('2 selected');
  expect(markup).toContain('Package details and exclusions');
  expect(markup).not.toContain('Filter package details');
});

test('zero ready is distinct from unreadable or legacy readiness, with no install action', () => {
  const deferred = renderLocalUpdates({ readyCount: 0, deferredCount: 2 });
  expect(deferred).toContain('No updates ready');
  expect(deferred).toContain('2 available · 2 deferred by APT');
  expect(deferred).not.toContain('aria-label="Update system"');
  const unavailable = renderLocalUpdates({ packagesReady: 'unavailable' });
  expect(unavailable).toContain('APT could not confirm which packages are ready.');
  expect(unavailable).not.toContain('aria-label="Update system"');
  const legacy = renderLocalUpdates({ packagesReady: 'legacy' });
  expect(legacy).toContain('Update the system service to check which packages are ready.');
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
  expect(operator).toContain('<ul class="desktop-updates-app-list">');
  expect(operator).toContain('href="/apps/community/notes"');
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
  expect(markup).toContain('Update Orbis');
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
