import { beforeEach, expect, it, vi } from 'vitest';
import { mock } from 'vitest-mock-extended';
import type Dockerode from 'dockerode';
import { createAppUrn } from '@/common/helpers/app-helpers';
import { LoggerService } from '@/core/logger/logger.service';
import { SSEService } from '@/core/sse/sse.service';
import { AppsRepository } from '@/modules/apps/apps.repository';
import { SystemEventsQueue } from '@/modules/queue/entities/system-events';
import { ConfigurationService } from '@/core/config/configuration.service';
import { AsyncMutex } from '@/utils/mutex/async-mutex';
import { createMockApp } from '@/tests/helpers/app-mocks';
import { AppStatusSyncService } from './app-status-sync.service';
import { AppJobService } from './services/app-job.service';
import { appsAreMoved } from '@/common/app-changes';

vi.mock('@/common/app-changes', () => ({ appsAreMoved: vi.fn(async () => false) }));

const appUrn = 'fixture:store' as const;
const repository = mock<AppsRepository>();
const docker = mock<Dockerode>();
const config = mock<ConfigurationService>();
const jobs = mock<AppJobService>();
const events = mock<SSEService>();
let app: ReturnType<typeof createMockApp>;
let mutex: AsyncMutex;
let service: AppStatusSyncService;
beforeEach(() => {
  repository.getApps.mockReset();
  repository.getAppByUrn.mockReset();
  repository.updateAppById.mockReset();
  repository.finishInstallReservation.mockReset();
  docker.listContainers.mockReset();
  jobs.hasUnsettledJob.mockReset();
  events.emit.mockReset();
  app = createMockApp({ id: 7, appName: 'fixture', appStoreSlug: 'store', status: 'updating', updatedAt: 0 });
  repository.getApps.mockResolvedValue([app]);
  repository.getAppByUrn.mockImplementation(async () => app);
  repository.updateAppById.mockImplementation(async (_id, update) => ({ ...app, ...update }));
  repository.finishInstallReservation.mockResolvedValue(true);
  docker.listContainers.mockResolvedValue([]);
  config.get.calledWith('userSettings').mockReturnValue({ eventsTimeout: 5 } as never);
  config.get.calledWith('directories').mockReturnValue({ dataDir: '/data' } as never);
  jobs.hasUnsettledJob.mockResolvedValue(false);
  mutex = new AsyncMutex();
  service = new AppStatusSyncService(mock<LoggerService>(), repository, events, mock<SystemEventsQueue>(), config, docker, mutex, jobs);
});

it.each(['updating', 'backing_up', 'restoring', 'installing', 'stopping'] as const)(
  'does not overwrite %s while its lifecycle lock is held',
  async (status) => {
    app.status = status;
    const release = await mutex.acquire(appUrn);
    try {
      expect(await service.syncAllAppStatuses()).toMatchObject({ success: true, syncedCount: 0, skippedCount: 1 });
      expect(repository.updateAppById).not.toHaveBeenCalled();
      expect(repository.finishInstallReservation).not.toHaveBeenCalled();
      expect(events.emit).not.toHaveBeenCalled();
    } finally {
      release();
    }
  },
);

it('leaves every status as it is while a move of the app data stops and starts the apps', async () => {
  app.status = 'running';
  vi.mocked(appsAreMoved).mockResolvedValueOnce(true);
  expect(await service.syncAllAppStatuses()).toMatchObject({ success: true, syncedCount: 0, skippedCount: 1 });
  expect(repository.updateAppById).not.toHaveBeenCalled();
  expect(await service.syncAllAppStatuses()).toMatchObject({ syncedCount: 1 });
});

it('keeps a queued or interrupted durable operation unchanged after the live lock is gone', async () => {
  jobs.hasUnsettledJob.mockResolvedValue(true);
  expect(await service.syncAllAppStatuses()).toMatchObject({ success: true, syncedCount: 0, skippedCount: 1 });
  expect(repository.updateAppById).not.toHaveBeenCalled();
  expect(events.emit).not.toHaveBeenCalled();
  expect(mutex.resourceLocks.size).toBe(0);
});

it('leaves a draft of a custom app as it is, and gives it a new identity once it has containers', async () => {
  app = { ...app, status: 'missing', createdAt: 5 };
  repository.getApps.mockResolvedValue([app]);
  expect(await service.syncAllAppStatuses()).toMatchObject({ success: true, syncedCount: 0 });
  expect(repository.updateAppById).not.toHaveBeenCalled();
  docker.listContainers.mockResolvedValue([{ State: 'running', Labels: { 'runtipi.appurn': appUrn } }] as never);
  expect(await service.syncAllAppStatuses()).toMatchObject({ syncedCount: 1 });
  const [, change] = repository.updateAppById.mock.lastCall ?? [];
  expect(change?.status).toBe('running');
  expect(change?.createdAt).toBeGreaterThan(5);
});

it('settles the status of an operation that ended halfway, so its app can be uninstalled', async () => {
  jobs.hasUnsettledJob.mockImplementation(async (_urn, removing) => !removing);
  expect(await service.syncAllAppStatuses(new Set([createAppUrn('fixture', 'store')]))).toMatchObject({ syncedCount: 0, skippedCount: 1 });
  expect(await service.syncAllAppStatuses()).toMatchObject({ syncedCount: 1, skippedCount: 0 });
  expect(repository.updateAppById).toHaveBeenCalledExactlyOnceWith(7, { status: 'stopped' });
});

it('holds the lifecycle lock throughout durable-state checking and the status write', async () => {
  jobs.hasUnsettledJob.mockImplementation(async () => {
    expect(mutex.resourceLocks.has(appUrn)).toBe(true);
    return false;
  });
  repository.updateAppById.mockImplementation(async () => {
    expect(mutex.resourceLocks.has(appUrn)).toBe(true);
    return { ...app, status: 'stopped' };
  });
  expect(await service.syncAllAppStatuses()).toMatchObject({ success: true, syncedCount: 1, skippedCount: 0 });
  expect(repository.updateAppById).toHaveBeenCalledWith(7, { status: 'stopped' });
  expect(events.emit).toHaveBeenCalledWith('app', { event: 'status_change', appUrn, appStatus: 'stopped' });
  expect(mutex.resourceLocks.size).toBe(0);
});

it.each(['id', 'createdAt', 'version', 'status', 'updatedAt'] as const)(
  'does not apply an old Docker observation after the app %s changes',
  async (field) => {
    const replacement = { ...app, [field]: field === 'status' ? 'running' : Number(app[field]) + 1 };
    repository.getAppByUrn.mockResolvedValue(replacement as typeof app);
    expect(await service.syncAllAppStatuses()).toMatchObject({ success: true, syncedCount: 0, skippedCount: 1 });
    expect(repository.updateAppById).not.toHaveBeenCalled();
    expect(events.emit).not.toHaveBeenCalled();
    expect(mutex.resourceLocks.size).toBe(0);
  },
);

it('does not recreate a deleted app from an old Docker observation', async () => {
  repository.getAppByUrn.mockResolvedValue(undefined);
  expect(await service.syncAllAppStatuses()).toMatchObject({ success: true, syncedCount: 0, skippedCount: 1 });
  expect(repository.updateAppById).not.toHaveBeenCalled();
  expect(mutex.resourceLocks.size).toBe(0);
});

it('preserves status and releases the lock when durable operation evidence cannot be read', async () => {
  jobs.hasUnsettledJob.mockRejectedValue(new Error('Unavailable operation record'));
  expect(await service.syncAllAppStatuses()).toMatchObject({ success: false, syncedCount: 0 });
  expect(repository.updateAppById).not.toHaveBeenCalled();
  expect(events.emit).not.toHaveBeenCalled();
  expect(mutex.resourceLocks.size).toBe(0);
});

it('keeps recent transitions while reconciling an expired transition after its job settles', async () => {
  app.updatedAt = Math.floor(Date.now() / 1000);
  expect(await service.syncAllAppStatuses()).toMatchObject({ success: true, syncedCount: 0, skippedCount: 1 });
  app.updatedAt = 0;
  expect(await service.syncAllAppStatuses()).toMatchObject({ success: true, syncedCount: 1, skippedCount: 0 });
});

it('gives an app its real status at once after a start, unless a command still waits for it', async () => {
  app.updatedAt = Math.floor(Date.now() / 1000);
  expect(await service.syncAllAppStatuses(new Set([createAppUrn('fixture', 'store')]))).toMatchObject({ syncedCount: 0, skippedCount: 1 });
  expect(await service.syncAllAppStatuses(new Set())).toMatchObject({ syncedCount: 1, skippedCount: 0 });
  expect(repository.updateAppById).toHaveBeenCalledExactlyOnceWith(7, { status: 'stopped' });
});

it('retains receipt-backed completion for an idle install reservation', async () => {
  app.status = 'installing';
  expect(await service.syncAllAppStatuses()).toMatchObject({ success: true, syncedCount: 1, skippedCount: 0 });
  expect(repository.finishInstallReservation).toHaveBeenCalledWith(app, 'stopped');
  expect(repository.updateAppById).not.toHaveBeenCalled();
  expect(mutex.resourceLocks.size).toBe(0);
});

it('does not read durable jobs or individual rows for already synchronized apps during startup', async () => {
  const apps = Array.from({ length: 75 }, (_, id) => ({ ...app, id, appName: `app${id}`, status: id ? ('stopped' as const) : ('running' as const) }));
  repository.getApps.mockResolvedValue(apps);
  docker.listContainers.mockResolvedValue([mock<Dockerode.ContainerInfo>({ Labels: { 'runtipi.appurn': 'app0:store' }, State: 'running' })]);
  expect(await service.syncAllAppStatuses()).toMatchObject({ success: true, totalApps: 75, syncedCount: 0 });
  expect(docker.listContainers).toHaveBeenCalledTimes(1);
  expect(jobs.hasUnsettledJob).not.toHaveBeenCalled();
  expect(repository.getAppByUrn).not.toHaveBeenCalled();
  expect(repository.updateAppById).not.toHaveBeenCalled();
});

it.each([
  ['running', 'a helper that ended well', { ExitCode: 0 }, 'no', true],
  ['stopped', 'a worker that ended and nobody waited for', { ExitCode: 0 }, 'no', true, 'setup:service_started:false'],
  ['stopped', 'a helper that failed', { ExitCode: 1 }, 'no', true],
  ['stopped', 'a part of the app that ended', { ExitCode: 0 }, 'unless-stopped', true],
  ['stopped', 'a helper of an app that was stopped', { ExitCode: 0 }, 'no', false],
])('shows an app as %s with %s', async (status, _name, state, policy, webRuns, needs = 'setup:service_completed_successfully:false') => {
  const labels = { 'runtipi.appurn': 'fixture:store', 'com.docker.compose.project': 'fixture_store' };
  const web = {
    Id: 'web',
    State: webRuns ? 'running' : 'exited',
    Labels: { ...labels, 'com.docker.compose.service': 'web', 'io.orbis.umbrel': 'true', 'com.docker.compose.depends_on': needs },
  };
  const setup = { Id: 'setup', State: 'exited', Labels: { ...labels, 'com.docker.compose.service': 'setup' } };
  docker.listContainers.mockResolvedValue([web, setup] as unknown as Dockerode.ContainerInfo[]);
  docker.getContainer.mockReturnValue({
    inspect: async () => ({
      Config: { Labels: setup.Labels },
      HostConfig: { RestartPolicy: { Name: policy } },
      State: { Status: 'exited', ...state },
    }),
  } as never);
  await service.syncAllAppStatuses();
  expect(repository.updateAppById).toHaveBeenCalledExactlyOnceWith(7, { status });
});

it('shows an app as stopped when its ended container cannot be read', async () => {
  const labels = { 'runtipi.appurn': 'fixture:store' };
  docker.listContainers.mockResolvedValue([
    { Id: 'web', State: 'running', Labels: labels },
    { Id: 'setup', State: 'exited', Labels: labels },
  ] as never);
  docker.getContainer.mockReturnValue({ inspect: () => Promise.reject(new Error('gone')) } as never);
  await service.syncAllAppStatuses();
  expect(repository.updateAppById).toHaveBeenCalledExactlyOnceWith(7, { status: 'stopped' });
});
