import { LoggerService } from '@/core/logger/logger.service';
import { AppFilesManager } from '@/modules/apps/app-files-manager';
import { AppHelpers } from '@/modules/apps/app.helpers';
import { AppsRepository } from '@/modules/apps/apps.repository';
import { BackupManager } from '@/modules/backups/backup.manager';
import { DockerService } from '@/modules/docker/docker.service';
import { EnvUtils } from '@/modules/env/env.utils';
import { MarketplaceService } from '@/modules/marketplace/marketplace.service';
import { TasksService } from '@/modules/tasks/tasks.service';
import { createMockApp } from '@/tests/helpers/app-mocks';
import type { ModuleRef } from '@nestjs/core';
import type { AppUrn } from '@runtipi/common/types';
import type Dockerode from 'dockerode';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mock } from 'vitest-mock-extended';
import { StatusManagerService } from '../services/status-manager.service';
import { AppLifecycleCommand } from './command';
import type { ReplaceDelivery } from './replace-app-data';
import { ResetAppCommand } from './reset-app-command';
import { RestoreAppCommand } from './restore-app-command';

const appUrn = 'demo:store' as AppUrn;
const containerIs = (listed: string, State: Partial<Dockerode.ContainerInspectInfo['State']>) => {
  docker.listContainers.mockResolvedValue([{ Id: 'one', State: listed } as Dockerode.ContainerInfo]);
  docker.getContainer.mockReturnValue({ inspect: async () => ({ State }) } as Dockerode.Container);
};
let steps: string[];
let docker = mock<Dockerode>();
let dockerService = mock<DockerService>();
let backups = mock<BackupManager>();
let files = mock<AppFilesManager>();
let statuses = mock<StatusManagerService>();
let tasks = mock<TasksService>();

beforeEach(() => {
  steps = [];
  docker = mock<Dockerode>();
  dockerService = mock<DockerService>();
  backups = mock<BackupManager>();
  files = mock<AppFilesManager>();
  statuses = mock<StatusManagerService>();
  statuses.emitSuccess.mockResolvedValue();
  statuses.emitError.mockResolvedValue();
  tasks = mock<TasksService>();
  docker.listContainers.mockResolvedValue([]);
  dockerService.requireAppImagePinUpdate.mockResolvedValue(null);
  dockerService.readAppImageUpdateGuard.mockResolvedValue(null);
  dockerService.composeApp.mockImplementation(async (_urn, command) => {
    steps.push(command.split(' ')[0] ?? '');
    return { success: true, stdout: '', stderr: '' };
  });
  backups.restoreApp.mockImplementation(async (_urn, _file, restore) => {
    steps.push('restored');
    await restore?.replaced();
  });
  backups.hasPendingRestore.mockResolvedValue(false);
  files.deleteAppDataDir.mockImplementation(async () => void steps.push('erased'));
  files.getInstalledAppInfo.mockResolvedValue({ id: 'demo' } as never);
  files.getAppEnv.mockResolvedValue({ content: '' } as never);
  files.getSourceDockerComposeYaml.mockResolvedValue({ path: '', content: null });
  vi.spyOn(AppLifecycleCommand.prototype as unknown as { ensureAppDir: () => Promise<void> }, 'ensureAppDir').mockResolvedValue();
});

afterEach(() => {
  vi.restoreAllMocks();
});

const run = (action: 'restore' | 'reset', delivery: ReplaceDelivery = {}, wasRunning = true) => {
  const repository = mock<AppsRepository>();
  repository.getAppByUrn.mockResolvedValue(
    createMockApp({ id: 7, status: action === 'reset' ? 'resetting' : 'restoring', config: { VALUE: 'kept' } }),
  );
  const services = new Map<unknown, unknown>([
    [LoggerService, mock<LoggerService>()],
    [DockerService, dockerService],
    [BackupManager, backups],
    [AppFilesManager, files],
    [AppHelpers, mock<AppHelpers>()],
    [EnvUtils, new EnvUtils()],
    [MarketplaceService, mock<MarketplaceService>()],
    [AppsRepository, repository],
    [StatusManagerService, statuses],
    [TasksService, tasks],
  ]);
  const moduleRef = { get: (token: unknown) => services.get(token) } as ModuleRef;
  const saved = { saveCheckpoint: async (value: unknown) => void steps.push(`saved:${value}`), ...delivery };
  const common = { appUrn, requestId: 'request', form: {}, wasRunning };
  const command =
    action === 'reset'
      ? new ResetAppCommand(moduleRef, docker, { ...common, command: 'reset' }, saved)
      : new RestoreAppCommand(moduleRef, docker, { ...common, command: 'restore', filename: 'saved.tar.gz' }, saved);
  return command.execute(appUrn, {});
};

const complete = { restore: ['stop', 'restored', 'saved:replaced'], reset: ['stop', 'saved:erasing', 'down', 'erased', 'saved:replaced'] };

describe.each(['restore', 'reset'] as const)('%s', (action) => {
  it.each([true, false])('brings the app back itself when it was running (%s)', async (wasRunning) => {
    expect(await run(action, {}, wasRunning)).toMatchObject({ success: true, settled: true });
    expect(steps).toEqual([...complete[action], ...(wasRunning ? ['up'] : [])]);
    expect(statuses.emitSuccess).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ appId: 7, event: `${action}_success`, status: wasRunning ? 'running' : 'stopped' }),
    );
    expect(tasks.finish).toHaveBeenCalledTimes(wasRunning ? 1 : 0);
  });

  it('only finishes what is left after the data had been replaced', async () => {
    expect(await run(action, { resumed: true, checkpoint: 'replaced' })).toMatchObject({ success: true });
    expect(steps).toEqual(['up']);
    expect(statuses.emitSuccess).toHaveBeenCalledWith(expect.objectContaining({ status: 'running' }));
  });

  it('brings the app back without touching its data when nothing had been replaced', async () => {
    expect(await run(action, { resumed: true })).toMatchObject({ success: false, message: expect.stringContaining('interrupted'), settled: true });
    expect(steps).toEqual(['up']);
    expect(statuses.emitError).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ event: `${action}_error`, status: 'running' }));
  });

  it('leaves an app alone that was changed since', async () => {
    for (const checkpoint of [undefined, 'erasing', 'replaced']) await run(action, { resumed: true, superseded: true, checkpoint });
    expect(steps).toEqual([]);
    expect(statuses.emitSuccess).not.toHaveBeenCalled();
    expect(statuses.emitError).not.toHaveBeenCalled();
  });

  it('keeps the data and brings the app back when Docker cannot stop it, with the error of Docker', async () => {
    dockerService.composeApp.mockRejectedValueOnce(new Error('container name conflict'));
    if (action === 'restore') docker.listContainers.mockRejectedValueOnce(new Error('Docker unavailable'));
    expect(await run(action)).toMatchObject({
      success: false,
      message: action === 'restore' ? 'container name conflict. Docker unavailable' : 'container name conflict',
    });
    expect(backups.restoreApp).not.toHaveBeenCalled();
    expect(steps).toEqual(['up']);
  });

  it('says what still runs when the app cannot be started again', async () => {
    dockerService.composeApp.mockImplementation(async (_urn, command) => {
      if (command.startsWith('up')) throw new Error('Port is in use');
      return { success: true, stdout: '', stderr: '' };
    });
    if (action === 'restore') docker.listContainers.mockResolvedValue([{ State: 'running' } as Dockerode.ContainerInfo]);
    expect(await run(action)).toMatchObject({ success: true });
    const status = action === 'restore' ? 'running' : 'stopped';
    expect(statuses.emitError).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ event: 'start_error', status, error: 'Port is in use' }));
    expect(tasks.finish).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ command: 'start' }), false, {
      error: 'Port is in use',
      log: undefined,
    });
  });
});

it('does not call a finished restore failed because the status could not be saved', async () => {
  statuses.emitSuccess.mockRejectedValue(new Error('Database unavailable'));
  expect(await run('restore')).toMatchObject({ success: true });
  expect(tasks.finish).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ command: 'start' }), true);
});

it('finishes an interrupted restore whose journal says that the files were replaced', async () => {
  expect(await run('restore', { resumed: true, replaced: true })).toMatchObject({ success: true });
  expect(backups.restoreApp).not.toHaveBeenCalled();
});

it('keeps an app stopped whose restore could neither finish nor be undone', async () => {
  backups.restoreApp.mockRejectedValue(new Error('Restore recovery is incomplete.'));
  backups.hasPendingRestore.mockResolvedValue(true);
  expect(await run('restore')).toMatchObject({ success: false });
  expect(steps).toEqual(['stop']);
  expect(statuses.emitError).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ status: 'stopped' }));
});

it('erases nothing while containers of the app remain', async () => {
  containerIs('exited', { Running: false });
  expect(await run('reset')).toMatchObject({ success: false, message: 'App containers could not be confirmed removed. App data was preserved.' });
  expect(steps).toEqual(['stop', 'saved:erasing', 'down', 'up']);
  steps = [];
  dockerService.composeApp.mockImplementation(async (_urn, command) => {
    steps.push(command.split(' ')[0] ?? '');
    if (command.startsWith('down')) throw new Error('container is being removed');
    return { success: true, stdout: '', stderr: '' };
  });
  expect(await run('reset')).toMatchObject({ success: false, message: 'container is being removed' });
  expect(steps).toEqual(['stop', 'saved:erasing', 'down', 'up']);
  expect(docker.listContainers).toHaveBeenCalledWith({ all: true, filters: { label: ['com.docker.compose.project=demo_store'] } });
});

it('removes no volume and saves no checkpoint while a container still runs', async () => {
  containerIs('restarting', { Restarting: true });
  expect(await run('reset')).toMatchObject({ success: false, message: 'App containers could not be confirmed stopped. App data was preserved.' });
  expect(steps).toEqual(['stop', 'up']);
});

it('resets although the list of Docker still calls the stopped container running', async () => {
  containerIs('running', { Running: false });
  dockerService.composeApp.mockImplementation(async (_urn, command) => {
    steps.push(command.split(' ')[0] ?? '');
    if (command.startsWith('down')) docker.listContainers.mockResolvedValue([]);
    return { success: true, stdout: '', stderr: '' };
  });
  expect(await run('reset')).toMatchObject({ success: true });
  expect(steps).toEqual(['stop', 'saved:erasing', 'down', 'erased', 'saved:replaced', 'up']);
});

it('keeps the app stopped when only some of its volumes could be removed', async () => {
  dockerService.composeApp.mockImplementation(async (_urn, command) => {
    steps.push(command.split(' ')[0] ?? '');
    if (command.startsWith('down')) throw new Error('volume is in use');
    return { success: true, stdout: '', stderr: '' };
  });
  expect(await run('reset')).toMatchObject({ success: false, message: 'volume is in use' });
  expect(steps).toEqual(['stop', 'saved:erasing', 'down']);
});

it('never says that an app runs which was not started, because its configuration is unreadable', async () => {
  files.getInstalledAppInfo.mockResolvedValue(null);
  expect(await run('restore')).toMatchObject({ success: true });
  expect(steps).toEqual(['stop', 'restored', 'saved:replaced']);
  expect(statuses.emitSuccess).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ status: 'stopped' }));
  expect(statuses.emitError).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ event: 'start_error', status: 'stopped' }));
  expect(tasks.finish).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ command: 'start' }), false, {
    error: expect.stringContaining('missing or unreadable'),
    log: undefined,
  });
});

it('finishes erasing after an interruption, and keeps the app stopped if that fails', async () => {
  expect(await run('reset', { resumed: true, checkpoint: 'erasing' })).toMatchObject({ success: true });
  expect(steps).toEqual(['down', 'erased', 'saved:replaced', 'up']);
  steps = [];
  files.createAppDataDir.mockRejectedValue(new Error('No space left'));
  expect(await run('reset')).toMatchObject({ success: false, message: 'No space left' });
  expect(steps).toEqual(['stop', 'saved:erasing', 'down', 'erased']);
  expect(statuses.emitError).toHaveBeenLastCalledWith(expect.objectContaining({ event: 'reset_error', status: 'stopped' }));
});
