import { LoggerService } from '@/core/logger/logger.service';
import { AppEventsQueue } from '@/modules/queue/entities/app-events';
import { TasksService } from '@/modules/tasks/tasks.service';
import { BackupManager } from '@/modules/backups/backup.manager';
import { DOCKERODE } from '@/modules/docker/docker.module';
import { APP_ASYNC_MUTEX } from '@/utils/mutex/mutex.module';
import { Test, type TestingModule } from '@nestjs/testing';
import type Dockerode from 'dockerode';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mock } from 'vitest-mock-extended';
import { AppsRepository } from '../apps/apps.repository';
import { AppLifecycleCommandFactory } from './app-lifecycle-command.factory';
import { AppLifecycleService } from './app-lifecycle.service';

describe('Interrupted restore lifecycle guards', () => {
  const appUrn = createAppUrn('demo', 'store');
  let module: TestingModule;
  let service: AppLifecycleService;
  let backups = mock<BackupManager>();
  let docker = mock<Dockerode>();
  let repository = mock<AppsRepository>();
  let factory = mock<AppLifecycleCommandFactory>();
  let release = vi.fn();
  let queue = mock<AppEventsQueue>();
  let logger = mock<LoggerService>();
  let tasks = mock<TasksService>();
  const stopped = { State: { Running: false, Paused: false } } as Dockerode.ContainerInspectInfo;

  beforeEach(async () => {
    backups = mock<BackupManager>();
    docker = mock<Dockerode>();
    repository = mock<AppsRepository>();
    factory = mock<AppLifecycleCommandFactory>();
    release = vi.fn();
    queue = mock<AppEventsQueue>();
    queue.unfinishedRequests.mockResolvedValue(new Set());
    logger = mock<LoggerService>();
    tasks = mock<TasksService>();
    tasks.read.mockResolvedValue({ tasks: [] } as never);
    module = await Test.createTestingModule({ providers: [AppLifecycleService] })
      .useMocker((token) => {
        if (token === AppEventsQueue) return queue;
        if (token === LoggerService) return logger;
        if (token === TasksService) return tasks;
        if (token === BackupManager) return backups;
        if (token === DOCKERODE) return docker;
        if (token === AppsRepository) return repository;
        if (token === AppLifecycleCommandFactory) return factory;
        if (token === APP_ASYNC_MUTEX) return { acquire: vi.fn().mockResolvedValue(release) };
        return mock();
      })
      .compile();
    service = module.get(AppLifecycleService);
    backups.getPendingRestores.mockResolvedValue([appUrn]);
    backups.hasPendingRestore.mockResolvedValue(true);
    docker.listContainers.mockResolvedValue([]);
  });

  afterEach(async () => {
    await module.close();
    vi.unstubAllEnvs();
  });

  it('stops and verifies running app containers before replacing interrupted files', async () => {
    const order: string[] = [];
    const container = mock<Dockerode.Container>();
    docker.listContainers.mockResolvedValue([{ Id: 'app-container' } as Dockerode.ContainerInfo]);
    docker.getContainer.mockReturnValue(container);
    container.inspect.mockResolvedValueOnce({ State: { Running: true, Paused: true } } as Dockerode.ContainerInspectInfo).mockResolvedValue(stopped);
    container.unpause.mockImplementation(async () => {
      order.push('unpaused');
    });
    container.stop.mockImplementation(async () => {
      order.push('stopped');
    });
    backups.recoverRestore.mockImplementation(async () => {
      order.push('recovered');
      return false;
    });
    repository.getAppByUrn.mockResolvedValue({ id: 42 } as never);
    await service.resumeUnfinished();
    expect(order).toEqual(['unpaused', 'stopped', 'recovered']);
    expect(container.inspect).toHaveBeenCalledTimes(2);
    expect(docker.listContainers).toHaveBeenCalledExactlyOnceWith({ all: true, filters: { label: ['com.docker.compose.project=demo_store'] } });
    expect(backups.recoverRestore).toHaveBeenCalledExactlyOnceWith(appUrn, false, undefined);
    expect(release).toHaveBeenCalledOnce();
  });

  it('preserves the journal and releases its lock when a container cannot be stopped', async () => {
    const container = mock<Dockerode.Container>();
    docker.listContainers.mockResolvedValue([{ Id: 'app-container' } as Dockerode.ContainerInfo]);
    docker.getContainer.mockReturnValue(container);
    container.inspect.mockResolvedValue({ State: { Running: true, Paused: false } } as Dockerode.ContainerInspectInfo);
    container.stop.mockRejectedValue(new Error('Docker stop failed'));
    await service.resumeUnfinished();
    expect(String(logger.error.mock.lastCall?.[1])).toContain('Docker stop failed');
    expect(queue.start).toHaveBeenCalledOnce();
    expect(backups.recoverRestore).not.toHaveBeenCalled();
    expect(repository.updateAppById).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledOnce();
  });

  it('refuses recovery if Docker reports a container still running after stop', async () => {
    const container = mock<Dockerode.Container>();
    docker.listContainers.mockResolvedValue([{ Id: 'app-container' } as Dockerode.ContainerInfo]);
    docker.getContainer.mockReturnValue(container);
    container.inspect.mockResolvedValue({ State: { Running: true, Paused: false } } as Dockerode.ContainerInspectInfo);
    container.stop.mockResolvedValue(undefined);
    await service.resumeUnfinished();
    expect(String(logger.error.mock.lastCall?.[1])).toContain('must be stopped');
    expect(backups.recoverRestore).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledOnce();
  });

  it('stops a restarting container and refuses file recovery until its restart loop ends', async () => {
    const container = mock<Dockerode.Container>();
    docker.listContainers.mockResolvedValue([{ Id: 'app-container' } as Dockerode.ContainerInfo]);
    docker.getContainer.mockReturnValue(container);
    container.inspect.mockResolvedValue({ State: { Running: false, Restarting: true, Paused: false } } as Dockerode.ContainerInspectInfo);
    container.stop.mockResolvedValue(undefined);
    await service.resumeUnfinished();
    expect(String(logger.error.mock.lastCall?.[1])).toContain('must be stopped');
    expect(container.stop).toHaveBeenCalledExactlyOnceWith({ t: 30 });
    expect(backups.recoverRestore).not.toHaveBeenCalled();
  });

  it('accepts an already-stopped response only after independently inspecting the stopped container', async () => {
    const container = mock<Dockerode.Container>();
    docker.listContainers.mockResolvedValue([{ Id: 'app-container' } as Dockerode.ContainerInfo]);
    docker.getContainer.mockReturnValue(container);
    container.inspect.mockResolvedValueOnce({ State: { Running: true } } as Dockerode.ContainerInspectInfo).mockResolvedValue(stopped);
    container.stop.mockRejectedValue({ statusCode: 304 });
    await service.resumeUnfinished();
    expect(container.inspect).toHaveBeenCalledTimes(2);
    expect(backups.recoverRestore).toHaveBeenCalledExactlyOnceWith(appUrn, false, undefined);
  });

  it('recovers safely if a listed container was removed before its inspection', async () => {
    const container = mock<Dockerode.Container>();
    docker.listContainers.mockResolvedValue([{ Id: 'app-container' } as Dockerode.ContainerInfo]);
    docker.getContainer.mockReturnValue(container);
    container.inspect.mockRejectedValue({ statusCode: 404 });
    await service.resumeUnfinished();
    expect(container.stop).not.toHaveBeenCalled();
    expect(backups.recoverRestore).toHaveBeenCalledExactlyOnceWith(appUrn, false, undefined);
  });

  it('recovers the other apps when one cannot be, and leaves a restore that is still queued to its worker', async () => {
    const [broken, queued, healthy] = ['broken', 'queued', 'healthy'].map((name) => createAppUrn(name, 'store'));
    if (!broken || !queued || !healthy) throw new Error('Missing apps');
    backups.getPendingRestores.mockResolvedValue([broken, queued, healthy]);
    queue.unfinishedRequests.mockResolvedValue(new Set(['waiting']));
    tasks.read.mockResolvedValue({ tasks: [{ id: 'waiting', action: 'restore', appUrn: queued }] } as never);
    backups.recoverRestore.mockRejectedValueOnce(new Error('No space left')).mockResolvedValue(false);
    await service.resumeUnfinished();
    expect(backups.recoverRestore.mock.calls.map(([urn]) => urn)).toEqual([broken, healthy]);
    expect(queue.start).toHaveBeenCalledOnce();
  });

  it('removes what still runs of an interrupted Runtipi update before its files go back', async () => {
    const container = mock<Dockerode.Container>();
    container.remove.mockResolvedValue(undefined);
    backups.getRuntipiRecovery.mockResolvedValue({
      id: 1,
      urn: appUrn,
      restore: null,
      migration: { backupFilename: 'before.tar.gz', migrationIds: ['1'] },
    });
    docker.listContainers.mockResolvedValueOnce([]).mockResolvedValueOnce([{ Id: 'migration' } as Dockerode.ContainerInfo]);
    docker.getContainer.mockReturnValue(container);
    await service.resumeUnfinished();
    expect(docker.listContainers).toHaveBeenLastCalledWith({
      all: true,
      filters: { label: [expect.stringMatching(/^com\.docker\.compose\.project=runtipi-migration-[a-f0-9]{16}$/)] },
    });
    expect(container.remove).toHaveBeenCalledBefore(backups.recoverRestore);
  });

  it.each([true, false])('lets an app be uninstalled although a restore cannot be recovered, of Orbis=%s', async (ours) => {
    backups.recoverRestore.mockRejectedValue(new Error('Both directories hold data'));
    repository.getAppByUrn.mockResolvedValue({ id: 42, status: 'uninstalling' } as never);
    factory.createCommand.mockReturnValue({ execute: vi.fn().mockResolvedValue({ success: true, message: 'Removed' }) } as never);
    const data = { appUrn, command: 'uninstall', requestId: 'uninstall', form: {} } as Parameters<AppLifecycleService['invokeCommand']>[0];
    const reply = vi.fn().mockResolvedValue(undefined);
    backups.hasPendingOrbisRestore.mockResolvedValue(ours);
    await service.invokeCommand(data, reply);
    expect(reply).toHaveBeenLastCalledWith(expect.objectContaining({ success: true }));
    expect(repository.deleteAppById).toHaveBeenCalledExactlyOnceWith(42);
    expect(backups.discardRestore.mock.invocationCallOrder[0]).toBeLessThan(repository.deleteAppById.mock.invocationCallOrder[0] ?? 0);
  });

  it('keeps what a restore left while its app could not be removed', async () => {
    backups.recoverRestore.mockRejectedValue(new Error('Both directories hold data'));
    repository.getAppByUrn.mockResolvedValue({ id: 42, status: 'uninstalling' } as never);
    factory.createCommand.mockReturnValue({ execute: vi.fn().mockResolvedValue({ success: false, message: 'Docker is not ready' }) } as never);
    const data = { appUrn, command: 'uninstall', requestId: 'uninstall', form: {} } as Parameters<AppLifecycleService['invokeCommand']>[0];
    await service.invokeCommand(data, vi.fn().mockResolvedValue(undefined));
    expect(backups.discardRestore).not.toHaveBeenCalled();
    expect(repository.deleteAppById).not.toHaveBeenCalled();
  });

  it('rejects queued app commands before file access when recovery remains incomplete', async () => {
    backups.recoverRestore.mockRejectedValue(new Error('Original directories are retained; recovery storage is unavailable'));
    const data = { appUrn, command: 'start', requestId: 'recovery-test', form: {} } as Parameters<AppLifecycleService['invokeCommand']>[0];
    const reply = vi.fn().mockResolvedValue(undefined);
    await service.invokeCommand(data, reply);
    expect(factory.createCommand).not.toHaveBeenCalled();
    expect(reply).toHaveBeenCalledExactlyOnceWith({
      success: false,
      message: 'Original directories are retained; recovery storage is unavailable',
    });
    expect(release).toHaveBeenCalledOnce();
  });
});
import { createAppUrn } from '@/common/helpers/app-helpers';
