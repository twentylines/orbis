import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { acquireBackupMaintenance, setResetOperationActive } from '@/common/backup-maintenance';
import type { ModuleRef } from '@nestjs/core';
import type Dockerode from 'dockerode';
import { type } from 'arktype';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mock } from 'vitest-mock-extended';
import { createAppUrn } from '@/common/helpers/app-helpers';
import { ConfigurationService } from '@/core/config/configuration.service';
import { LoggerService } from '@/core/logger/logger.service';
import { AppFilesManager } from '@/modules/apps/app-files-manager';
import { AppsRepository } from '@/modules/apps/apps.repository';
import { BackupManager } from '@/modules/backups/backup.manager';
import { DockerService } from '@/modules/docker/docker.service';
import { AppEventsQueue, appEventSchema } from '@/modules/queue/entities/app-events';
import { TasksService } from '@/modules/tasks/tasks.service';
import { createMockApp } from '@/tests/helpers/app-mocks';
import { AppLifecycleCommandFactory } from '../app-lifecycle-command.factory';
import { AppStateHandler } from '../handlers/app-state.handler';
import { installRequestDirectory } from '../install-request-receipt';
import { StatusManagerService } from '../services/status-manager.service';

const appUrn = createAppUrn('demo', 'store');
const requestId = '00000000-0000-4000-8000-000000000001';
let files: ReturnType<typeof mock<AppFilesManager>>;
let backups: ReturnType<typeof mock<BackupManager>>;
let docker: ReturnType<typeof mock<DockerService>>;
let apps: ReturnType<typeof mock<AppsRepository>>;
let queue: ReturnType<typeof mock<AppEventsQueue>>;
let status: ReturnType<typeof mock<StatusManagerService>>;
let factory: AppLifecycleCommandFactory;
let engine: ReturnType<typeof mock<Dockerode>>;
let root: string;
let finish: ReturnType<typeof vi.fn<() => Promise<void>>>;

afterEach(() => fs.rm(root, { recursive: true, force: true }));
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'orbis-uninstall-'));
  files = mock<AppFilesManager>();
  backups = mock<BackupManager>();
  docker = mock<DockerService>();
  engine = mock<Dockerode>();
  engine.listContainers.mockResolvedValue([]);
  finish = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
  docker.prepareAppUninstallCleanup.mockResolvedValue(finish);
  apps = mock<AppsRepository>();
  queue = mock<AppEventsQueue>();
  status = mock<StatusManagerService>();
  apps.getAppByUrn.mockResolvedValue(createMockApp({ appName: 'demo', appStoreSlug: 'store' }));
  queue.publish.mockReturnValue(new Promise(() => {}));
  const providers = new Map<unknown, unknown>([
    [AppFilesManager, files],
    [AppsRepository, apps],
    [BackupManager, backups],
    [DockerService, docker],
    [LoggerService, mock<LoggerService>()],
    [TasksService, mock<TasksService>()],
    [ConfigurationService, { get: () => ({ dataDir: root }) }],
  ]);
  const ref = { get: (key: unknown) => providers.get(key) } as unknown as ModuleRef;
  factory = new AppLifecycleCommandFactory(ref, engine);
});

const event = (removeBackups?: boolean) =>
  appEventSchema.assert({ command: 'uninstall', appUrn, requestId, form: {}, ...(removeBackups === undefined ? {} : { removeBackups }) });

it('queues the selected choice without deleting archives until the guarded worker executes it', async () => {
  const handler = new AppStateHandler(apps, queue, status);
  await handler.uninstall(appUrn, true);
  expect(backups.deleteAppBackupsByUrn).not.toHaveBeenCalled();
  expect(files.deleteAppFolder).not.toHaveBeenCalled();
  expect(queue.publish).toHaveBeenCalledWith(expect.objectContaining({ command: 'uninstall', appUrn, removeBackups: true }));
  const selected = queue.publish.mock.calls[0]?.[0];
  expect(selected).toBeDefined();
  const result = await factory.createCommand(appEventSchema.assert(selected)).execute(appUrn, {});
  expect(result.success).toBe(true);
  expect(backups.deleteAppBackupsByUrn).toHaveBeenCalledExactlyOnceWith(appUrn);
  expect(docker.requireAppImagePinUpdate.mock.invocationCallOrder[0]).toBeLessThan(backups.deleteAppBackupsByUrn.mock.invocationCallOrder[0] ?? 0);
  expect(files.deleteAppDataDir).toHaveBeenCalledExactlyOnceWith(appUrn);
  expect(engine.listContainers).toHaveBeenCalledTimes(2);
  expect(engine.listContainers).toHaveBeenCalledWith({ all: true, filters: { label: ['com.docker.compose.project=demo_store'] } });
  expect(docker.composeApp.mock.invocationCallOrder[0]).toBeLessThan(engine.listContainers.mock.invocationCallOrder[1] ?? 0);
  expect(engine.listContainers.mock.invocationCallOrder[1]).toBeLessThan(files.deleteAppDataDir.mock.invocationCallOrder[0] ?? 0);
  expect(files.deleteAppFolder.mock.invocationCallOrder[0]).toBeLessThan(finish.mock.invocationCallOrder[0] ?? 0);
  expect(finish).toHaveBeenCalledOnce();
});

it.each([undefined, false])('preserves backups when the queued choice is %s', async (choice) => {
  expect((await factory.createCommand(event(choice)).execute(appUrn, {})).success).toBe(true);
  expect(backups.deleteAppBackupsByUrn).not.toHaveBeenCalled();
  expect(files.deleteAppFolder).toHaveBeenCalledExactlyOnceWith(appUrn);
});

it('preserves backups and app files when the worker refuses image/storage recovery admission', async () => {
  docker.requireAppImagePinUpdate.mockRejectedValue(new Error('Recovery must finish first.'));
  await expect(factory.createCommand(event(true)).execute(appUrn, {})).rejects.toThrow('Recovery must finish first.');
  expect(backups.deleteAppBackupsByUrn).not.toHaveBeenCalled();
  expect(docker.composeApp).not.toHaveBeenCalled();
  expect(files.deleteAppFolder).not.toHaveBeenCalled();
});

it('does not remove the app when explicitly selected archive removal fails', async () => {
  backups.deleteAppBackupsByUrn.mockRejectedValue(new Error('Archive removal was refused.'));
  expect(await factory.createCommand(event(true)).execute(appUrn, {})).toMatchObject({ success: false, message: 'Archive removal was refused.' });
  expect(docker.composeApp).not.toHaveBeenCalled();
  expect(files.deleteAppFolder).not.toHaveBeenCalled();
  expect(files.deleteAppDataDir).not.toHaveBeenCalled();
});

it('does not remove archives if the status transition refuses the request', async () => {
  status.transitionTo.mockRejectedValue(new Error('App is busy.'));
  await expect(new AppStateHandler(apps, queue, status).uninstall(appUrn, true)).rejects.toThrow('App is busy.');
  expect(queue.publish).not.toHaveBeenCalled();
  expect(backups.deleteAppBackupsByUrn).not.toHaveBeenCalled();
});

it('validates the opt-in as a boolean in the queue contract', () => {
  expect(appEventSchema({ command: 'uninstall', appUrn, requestId, form: {}, removeBackups: 'yes' })).toBeInstanceOf(type.errors);
});

it('preserves app files and active pins when Docker shutdown fails', async () => {
  docker.composeApp.mockRejectedValue(new Error('Engine connection lost.'));
  engine.listContainers.mockResolvedValueOnce([]).mockRejectedValue(new Error('Engine unavailable.'));
  expect(await factory.createCommand(event()).execute(appUrn, {})).toMatchObject({ success: false, message: 'Engine connection lost.' });
  expect(files.deleteAppFolder).not.toHaveBeenCalled();
  expect(files.deleteAppDataDir).not.toHaveBeenCalled();
  expect(finish).not.toHaveBeenCalled();
  expect(backups.deleteAppBackupsByUrn).not.toHaveBeenCalled();
});

const own = { Id: 'left', Labels: { 'runtipi.managed': 'true', 'runtipi.appurn': appUrn } };
const other = { Id: 'other', Labels: { 'com.docker.compose.project': 'demo_store', 'com.docker.compose.project.working_dir': '/home/user/demo' } };
const added = { Id: 'added', Labels: { 'com.docker.compose.project.working_dir': '/data/apps/store/demo' } };
const leftovers = () => {
  const remove = vi.fn().mockResolvedValue(undefined);
  engine.listNetworks.mockResolvedValue([{ Id: 'network' }] as never);
  engine.listVolumes.mockResolvedValue({
    Volumes: [
      { Name: 'older', CreatedAt: '2026-12-01T00:00:00Z' },
      { Name: 'new', CreatedAt: '2026-12-25T00:00:00Z' },
    ],
    Warnings: [],
  } as never);
  engine.getContainer.mockReturnValue({ remove } as never);
  engine.getNetwork.mockReturnValue({ remove } as never);
  engine.getVolume.mockReturnValue({ remove } as never);
};

it.each([
  { finished: true, compose: false, removed: ['older', 'new'] },
  { finished: false, compose: false, removed: ['new'] },
  { finished: false, compose: true, removed: ['new'] },
])('removes only the volumes an app made: %j', async ({ finished, compose, removed }) => {
  const directory = installRequestDirectory(root, appUrn);
  if (!finished) await fs.mkdir(path.join(directory, 'spent-abcdef'), { recursive: true, mode: 0o700 });
  apps.getAppByUrn.mockResolvedValue(createMockApp({ createdAt: Date.parse('2026-12-24T00:00:00Z') / 1000 }));
  if (!compose) docker.composeApp.mockRejectedValue(new Error("couldn't find env file"));
  leftovers();
  engine.listContainers.mockResolvedValueOnce([own, added] as never);
  if (!compose) engine.listContainers.mockResolvedValueOnce([own, added] as never);
  expect((await factory.createCommand(event()).execute(appUrn, {})).success).toBe(true);
  expect(docker.composeApp).toHaveBeenCalledExactlyOnceWith(appUrn, `down --remove-orphans ${finished ? '-v ' : ''}--rmi all`);
  if (!compose) {
    expect(engine.getContainer.mock.calls.flat()).toEqual(['left', 'added']);
    expect(engine.getNetwork).toHaveBeenCalledExactlyOnceWith('network');
  }
  expect(engine.getVolume.mock.calls.flat()).toEqual(removed);
  expect(files.deleteAppDataDir).toHaveBeenCalledTimes(finished ? 1 : 0);
  expect(files.deleteAppFolder).toHaveBeenCalledOnce();
  expect(finish).toHaveBeenCalledOnce();
});

it.each([{ containers: [own, other] }, { containers: [other] }, { containers: [] }])(
  'never touches a Compose project that is not provably of the app: %j',
  async ({ containers }) => {
    docker.composeApp.mockRejectedValue(new Error("couldn't find env file"));
    leftovers();
    engine.listContainers
      .mockResolvedValueOnce(containers as never)
      .mockResolvedValueOnce(containers as never)
      .mockResolvedValue(containers.filter((one) => one === other) as never);
    expect((await factory.createCommand(event()).execute(appUrn, {})).success).toBe(true);
    expect(docker.composeApp).toHaveBeenCalledTimes(containers.length ? 0 : 1);
    expect(engine.getContainer.mock.calls.flat()).toEqual(containers.includes(own) ? ['left'] : []);
    expect(engine.getNetwork).not.toHaveBeenCalled();
    expect(engine.getVolume).not.toHaveBeenCalled();
  },
);

it('removes an app whose update ended halfway', async () => {
  docker.readAppImageUpdateGuard.mockResolvedValue({ version: 1, appUrn, id: requestId, phase: 'activation-attempted' });
  expect((await factory.createCommand(event()).execute(appUrn, {})).success).toBe(true);
  expect(docker.discardFailedAppUpdate).toHaveBeenCalledExactlyOnceWith(appUrn);
  expect(docker.discardFailedAppUpdate.mock.invocationCallOrder[0]).toBeLessThan(docker.requireAppImagePinUpdate.mock.invocationCallOrder[0] ?? 0);
});

it.each(['remaining', 'unavailable', 'invalid'])('preserves files and active pins when container removal is %s', async (state) => {
  if (state === 'remaining') engine.listContainers.mockResolvedValue([{ ...own, Id: 'remaining-child' }] as never);
  else if (state === 'invalid') engine.listContainers.mockResolvedValue(undefined as never);
  else engine.listContainers.mockRejectedValue(new Error('Engine unavailable.'));
  expect((await factory.createCommand(event()).execute(appUrn, {})).success).toBe(false);
  expect(files.deleteAppFolder).not.toHaveBeenCalled();
  expect(files.deleteAppDataDir).not.toHaveBeenCalled();
  expect(finish).not.toHaveBeenCalled();
});

it('keeps installed metadata and pins if data removal fails', async () => {
  files.deleteAppDataDir.mockRejectedValue(new Error('Storage removal failed.'));
  expect((await factory.createCommand(event()).execute(appUrn, {})).success).toBe(false);
  expect(files.deleteAppFolder).not.toHaveBeenCalled();
  expect(finish).not.toHaveBeenCalled();
});

it('does not report success when active-pin cleanup fails', async () => {
  finish.mockRejectedValue(new Error('Retained record changed.'));
  expect(await factory.createCommand(event()).execute(appUrn, {})).toMatchObject({ success: false, message: 'Retained record changed.' });
});

it.each([true, false])('handles an empty install reservation during reset (Docker resources present: %s)', async (occupied) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'orbis-reset-app-'));
  const appInstalledDir = path.join(root, 'install');
  const appDataDir = path.join(root, 'data');
  const release = await acquireBackupMaintenance(new AbortController().signal);
  try {
    setResetOperationActive(true);
    await fs.mkdir(appInstalledDir);
    await fs.mkdir(appDataDir);
    files.getAppPaths.mockReturnValue({ appInstalledDir, appDataDir } as ReturnType<AppFilesManager['getAppPaths']>);
    engine.listNetworks.mockResolvedValue([]);
    engine.listVolumes.mockResolvedValue({ Volumes: occupied ? [{ Name: 'app' } as Dockerode.VolumeInspectInfo] : [], Warnings: [] });
    const result = await factory.createCommand(event(false)).execute(appUrn, {});
    expect(result.success).toBe(!occupied);
    expect(docker.composeApp).not.toHaveBeenCalled();
    expect(backups.deleteAppBackupsByUrn).not.toHaveBeenCalled();
    expect(finish).toHaveBeenCalledTimes(occupied ? 0 : 1);
    expect((await fs.readdir(root)).sort()).toEqual(occupied ? ['data', 'install'] : []);
  } finally {
    setResetOperationActive(false);
    release();
    await fs.rm(root, { recursive: true, force: true });
  }
});
