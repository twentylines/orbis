import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ConfigurationService } from '@/core/config/configuration.service';
import { LoggerService } from '@/core/logger/logger.service';
import { BackupManager } from '@/modules/backups/backup.manager';
import { DOCKERODE } from '@/modules/docker/docker.module';
import { AppEventsQueue, type AppEvent } from '@/modules/queue/entities/app-events';
import { TasksService } from '@/modules/tasks/tasks.service';
import { AsyncMutex } from '@/utils/mutex/async-mutex';
import { APP_ASYNC_MUTEX } from '@/utils/mutex/mutex.module';
import { Test, type TestingModule } from '@nestjs/testing';
import type Dockerode from 'dockerode';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mock } from 'vitest-mock-extended';
import { AppLifecycleCommandFactory } from './app-lifecycle-command.factory';
import { AppLifecycleService } from './app-lifecycle.service';
import { AppJobService } from './services/app-job.service';

describe.each(['restore', 'reset'] as const)('%s request replay protection', (command) => {
  let directory: string;
  let module: TestingModule | undefined;
  let config = mock<ConfigurationService>();
  const logger = mock<LoggerService>();
  let queue = mock<AppEventsQueue>();
  let backups = mock<BackupManager>();
  let factory = mock<AppLifecycleCommandFactory>();
  let docker = mock<Dockerode>();
  let execute = vi.fn();
  let mutex = new AsyncMutex();
  const event = (): AppEvent => ({
    requestId: randomUUID(),
    appUrn: 'demo:official' as AppEvent['appUrn'],
    ...(command === 'restore' ? { command, filename: 'demo.tar.gz' } : { command }),
    form: {},
    wasRunning: true,
  });
  const passed = () => factory.createCommand.mock.lastCall?.[3];

  beforeEach(async () => {
    directory = await fs.mkdtemp(path.join(os.tmpdir(), 'orbis-restore-replay-'));
    config = mock<ConfigurationService>();
    config.get.calledWith('directories').mockReturnValue({ dataDir: directory } as never);
    queue = mock<AppEventsQueue>();
    backups = mock<BackupManager>();
    factory = mock<AppLifecycleCommandFactory>();
    docker = mock<Dockerode>();
    docker.listContainers.mockResolvedValue([]);
    execute = vi.fn().mockResolvedValue({ success: true, message: 'Restored' });
    factory.createCommand.mockReturnValue({ execute } as never);
    backups.hasPendingRestore.mockResolvedValue(false);
    mutex = new AsyncMutex();
    module = undefined;
  });

  afterEach(async () => {
    await module?.close();
    await fs.rm(directory, { recursive: true, force: true });
  });

  const boot = async () => {
    const tasks = new TasksService(config, logger);
    module = await Test.createTestingModule({ providers: [AppLifecycleService] })
      .useMocker((token) => {
        if (token === AppEventsQueue) return queue;
        if (token === AppJobService) return { hasUnsettledJob: async () => false, cutOff: async () => null };
        if (token === TasksService) return tasks;
        if (token === BackupManager) return backups;
        if (token === DOCKERODE) return docker;
        if (token === AppLifecycleCommandFactory) return factory;
        if (token === APP_ASYNC_MUTEX) return mutex;
        return mock();
      })
      .compile();
    const deliver = async (data: AppEvent, redelivered = false, checkpoint?: string, begin?: () => Promise<void>) => {
      const callback = queue.onEvent.mock.calls[0]?.[0];
      if (!callback) throw new Error('Lifecycle consumer was not registered');
      const reply = vi.fn().mockResolvedValue(undefined);
      await callback({ ...data, eventId: data.requestId }, reply, { redelivered, checkpoint, begin });
      return reply;
    };
    return { tasks, deliver };
  };

  it('executes a new request and records its outcome', async () => {
    const { tasks, deliver } = await boot();
    const data = event();
    const reply = await deliver(data);
    expect(execute).toHaveBeenCalledExactlyOnceWith(data.appUrn, data.form);
    expect(passed()).toMatchObject({ resumed: false, superseded: false });
    expect(reply).toHaveBeenCalledExactlyOnceWith({ success: true, message: 'Restored' });
    expect((await tasks.read()).tasks[0]).toMatchObject({ id: data.requestId, status: 'succeeded' });
  });

  it.each(['queued', 'unconfirmed'] as const)('executes a request that was still %s when Orbis ended', async (status) => {
    const data = event();
    const before = new TasksService(config, logger);
    await before.enqueue(data);
    if (status === 'unconfirmed') await before.unconfirmed(data);
    const { tasks, deliver } = await boot();
    await deliver(data);
    expect(passed()).toMatchObject({ resumed: false });
    expect((await tasks.read()).tasks[0]).toMatchObject({ id: data.requestId, status: 'succeeded' });
  });

  it.each([true, false])('recovers the files and only resumes a request that had begun (redelivery %s)', async (redelivered) => {
    const data = event();
    await new TasksService(config, logger).start(data);
    const { tasks, deliver } = await boot();
    backups.hasPendingRestore.mockResolvedValue(true);
    backups.recoverRestore.mockResolvedValue(true);
    await deliver(data, redelivered, 'replaced');
    expect(backups.recoverRestore).toHaveBeenCalledExactlyOnceWith(
      data.appUrn,
      command === 'restore',
      command === 'restore' ? { id: data.requestId, replaced: expect.any(Function) } : undefined,
    );
    expect(backups.recoverRestore).toHaveBeenCalledBefore(factory.createCommand);
    expect(passed()).toMatchObject({ resumed: true, superseded: false, replaced: true, checkpoint: 'replaced' });
    expect((await tasks.read()).tasks[0]).toMatchObject({ id: data.requestId, status: 'succeeded' });
    expect(mutex.resourceLocks.size).toBe(0);
  });

  it('begins only once the app is free and before anything changes, and stays queued when that cannot be recorded', async () => {
    const { tasks, deliver } = await boot();
    const data = event();
    const release = await mutex.acquire(data.appUrn);
    const begin = vi.fn().mockRejectedValueOnce(new Error('Database unavailable')).mockResolvedValue(undefined);
    const refused = expect(deliver(data, false, undefined, begin)).rejects.toThrow('Database unavailable');
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(begin).not.toHaveBeenCalled();
    release();
    await refused;
    expect(backups.finishRestore).not.toHaveBeenCalled();
    expect((await tasks.read()).tasks[0]).toMatchObject({ status: 'queued', startedAt: null });
    await deliver(data, false, undefined, begin);
    expect(begin.mock.invocationCallOrder[1]).toBeLessThan(backups.finishRestore.mock.invocationCallOrder[0] ?? 0);
    expect(execute).toHaveBeenCalledOnce();
    expect(passed()).toMatchObject({ resumed: false });
  });

  it('does not resume over something that has worked on the app since', async () => {
    const data = event();
    const before = new TasksService(config, logger);
    await before.start(data);
    await new Promise((resolve) => setTimeout(resolve, 5));
    await before.start({ requestId: randomUUID(), appUrn: 'other:official' as AppEvent['appUrn'], command: 'start' });
    const { tasks, deliver } = await boot();
    await deliver(data, true);
    expect(passed()).toMatchObject({ resumed: true, superseded: false });
    const next = event();
    await tasks.start({ ...next, requestId: randomUUID() });
    await deliver(next, true, 'erasing');
    expect(passed()).toMatchObject({ resumed: true, superseded: true });
  });

  it('never repeats a redelivered request whose history is gone or unreadable', async () => {
    const file = path.join(directory, 'state', 'orbis-tasks', 'history.json');
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, 'unreadable history');
    const { deliver } = await boot();
    await deliver(event(), true);
    expect(passed()).toMatchObject({ resumed: true, superseded: false });
    await deliver({ ...event(), appUrn: 'other:official' as AppEvent['appUrn'] }, true, 'erasing');
    expect(passed()).toMatchObject({ resumed: true, superseded: true });
    expect(await fs.readFile(file, 'utf8')).toBe('unreadable history');
  });

  it.each([true, false])('retains the previous terminal outcome (%s) after duplicate delivery', async (success) => {
    const data = event();
    const previous = new TasksService(config, logger);
    await previous.start(data);
    await previous.finish(data, success);
    const expected = (await previous.read()).tasks;
    const { tasks, deliver } = await boot();
    const reply = await deliver(data, true);
    expect(execute).not.toHaveBeenCalled();
    expect(reply).toHaveBeenCalledWith({ success, message: expect.any(String), settled: true });
    expect((await tasks.read()).tasks).toEqual(expected);
  });

  it('serializes duplicate requests and executes a restore only once', async () => {
    const { tasks, deliver } = await boot();
    const data = event();
    await Promise.all([deliver(data), deliver(data)]);
    expect(execute).toHaveBeenCalledOnce();
    expect((await tasks.read()).tasks).toHaveLength(1);
    expect((await tasks.read()).tasks[0]?.status).toBe('succeeded');
    expect(mutex.resourceLocks.size).toBe(0);
  });

  it('tells why recovery cannot finish and leaves the app held', async () => {
    const data = event();
    await new TasksService(config, logger).start(data);
    const { tasks, deliver } = await boot();
    backups.hasPendingRestore.mockResolvedValue(true);
    backups.recoverRestore.mockRejectedValue(new Error('Recovery storage unavailable'));
    const reply = await deliver(data, true);
    expect(reply).toHaveBeenCalledWith({ success: false, message: expect.stringContaining('Recovery storage unavailable') });
    expect(factory.createCommand).not.toHaveBeenCalled();
    expect((await tasks.read()).tasks[0]?.status).toBe('failed');
    expect(mutex.resourceLocks.size).toBe(0);
  });
});
