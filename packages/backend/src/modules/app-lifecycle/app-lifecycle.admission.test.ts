import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from '@/common/constants';
import { Test, type TestingModule } from '@nestjs/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mock } from 'vitest-mock-extended';
import { AppsRepository } from '@/modules/apps/apps.repository';
import { BackupManager } from '@/modules/backups/backup.manager';
import { AppEventsQueue, appEventSchema, appEventResultSchema } from '@/modules/queue/entities/app-events';
import { TasksService } from '@/modules/tasks/tasks.service';
import { createMockApp } from '@/tests/helpers/app-mocks';
import { AsyncMutex } from '@/utils/mutex/async-mutex';
import { APP_ASYNC_MUTEX } from '@/utils/mutex/mutex.module';
import { AppAccessRequired } from './handlers/update-app.handler';
import { AppLifecycleService } from './app-lifecycle.service';
import { AppLifecycleCommandFactory } from './app-lifecycle-command.factory';
import { AppStateHandler } from './handlers/app-state.handler';
import { InstallAppHandler } from './handlers/install-app.handler';
import { AppJobService } from './services/app-job.service';
import { StatusManagerService } from './services/status-manager.service';

const urn = 'fixture:store' as Parameters<AppLifecycleService['startApp']>[0]['appUrn'];
const actions = ['start', 'stop', 'restart', 'reset', 'uninstall', 'restore', 'backup', 'update'] as const;
type Action = (typeof actions)[number];
let module: TestingModule;
let service: AppLifecycleService;
let mutex: AsyncMutex;
let jobs: ReturnType<typeof mock<AppJobService>>;
let queue: ReturnType<typeof mock<AppEventsQueue>>;
let tasks: ReturnType<typeof mock<TasksService>>;
let backups: ReturnType<typeof mock<BackupManager>>;
let status: ReturnType<typeof mock<StatusManagerService>>;
let repository: ReturnType<typeof mock<AppsRepository>>;
let factory: ReturnType<typeof mock<AppLifecycleCommandFactory>>;
const execute = vi.fn(async () => ({ success: true, message: 'Complete' }));

const meant = { id: 7, createdAt: 5 };
const request = (action: Action) => {
  switch (action) {
    case 'start':
      return service.startApp({ appUrn: urn });
    case 'stop':
      return service.stopApp({ appUrn: urn });
    case 'restart':
      return service.restartApp({ appUrn: urn });
    case 'reset':
      return service.resetApp({ appUrn: urn });
    case 'uninstall':
      return service.uninstallApp({ appUrn: urn, removeBackups: true });
    case 'restore':
      return service.restoreApp({ appUrn: urn, filename: 'saved.tar.gz' });
    case 'backup':
      return service.backupApp({ appUrn: urn });
    case 'update':
      return service.updateApp({ appUrn: urn, performBackup: false });
  }
};

beforeEach(async () => {
  mutex = new AsyncMutex();
  jobs = mock<AppJobService>();
  queue = mock<AppEventsQueue>();
  queue.publish.mockResolvedValue({ success: true, message: 'Complete' });
  tasks = mock<TasksService>();
  backups = mock<BackupManager>();
  status = mock<StatusManagerService>();
  repository = mock<AppsRepository>();
  factory = mock<AppLifecycleCommandFactory>();
  execute.mockClear();
  jobs.hasUnsettledJob.mockResolvedValue(false);
  tasks.read.mockResolvedValue({ tasks: [] } as never);
  repository.getAppByUrn.mockResolvedValue(createMockApp({ id: 7, status: 'running', config: { VALUE: 'keep' } }));
  factory.createCommand.mockReturnValue({ execute } as never);
  module = await Test.createTestingModule({
    providers: [AppLifecycleService, AppStateHandler],
  })
    .useMocker((token) => {
      if (token === APP_ASYNC_MUTEX) return mutex;
      if (token === AppJobService) return jobs;
      if (token === AppEventsQueue) return queue;
      if (token === TasksService) return tasks;
      if (token === BackupManager) return backups;
      if (token === StatusManagerService) return status;
      if (token === AppsRepository) return repository;
      if (token === AppLifecycleCommandFactory) return factory;
      return mock();
    })
    .compile();
  service = module.get(AppLifecycleService);
});
it('lists apps that need access confirmation while updating the remaining apps', async () => {
  vi.spyOn(service, 'getAppsWithAvailableUpdates').mockResolvedValue(
    ['first', 'second'].map((appName) => ({
      app: createMockApp({ appName, appStoreSlug: 'store' }),
    })) as Awaited<ReturnType<typeof service.getAppsWithAvailableUpdates>>,
  );
  const update = vi.spyOn(service, 'updateApp').mockRejectedValueOnce(new AppAccessRequired()).mockResolvedValue({ requestId: randomUUID() });
  expect((await service.updateAllApps()).skipped).toEqual([expect.stringContaining('first:store: This update requests new access')]);
  expect(update).toHaveBeenLastCalledWith({ appUrn: 'second:store', performBackup: true });
});

afterEach(async () => {
  await module.close();
});

it.each(actions)('refuses %s admission before changing status while a durable operation is unfinished', async (action) => {
  jobs.hasUnsettledJob.mockResolvedValue(true);
  await expect(request(action)).rejects.toThrow('is not finished');
  expect(queue.publish).not.toHaveBeenCalled();
  expect(status.transitionTo).not.toHaveBeenCalled();
  expect(repository.updateAppById).not.toHaveBeenCalled();
  expect(mutex.resourceLocks.size).toBe(0);
});

it('checks the operation record again after acquiring the admission lock', async () => {
  jobs.hasUnsettledJob.mockResolvedValueOnce(false).mockResolvedValue(true);
  await expect(request('uninstall')).rejects.toThrow('is not finished');
  expect(queue.publish).not.toHaveBeenCalled();
  expect(mutex.resourceLocks.size).toBe(0);
});

it.each([
  ['start', () => service.startApp({ appUrn: urn, installation: meant })],
  ['stop', () => service.stopApp({ appUrn: urn, installation: meant })],
  ['restart', () => service.restartApp({ appUrn: urn, installation: meant })],
  ['update', () => service.updateApp({ appUrn: urn, performBackup: true, installation: meant })],
  ['uninstall', () => service.uninstallApp({ appUrn: urn, removeBackups: true, installation: meant })],
  ['reset', () => service.resetApp({ appUrn: urn, installation: meant })],
  ['restore', () => service.restoreApp({ appUrn: urn, filename: 'saved.tar.gz', installation: meant })],
  ['save the settings of', () => service.updateAppSettings({ appUrn: urn, form: {}, installation: meant })],
])('does not %s an app that was installed again since it was asked for', async (_action, ask) => {
  for (const app of [{ id: 8 }, { createdAt: 6 }]) {
    repository.getAppByUrn.mockImplementation(async () => {
      expect(mutex.resourceLocks.has(urn)).toBe(true);
      return createMockApp({ status: 'running', ...meant, ...app });
    });
    await expect(ask()).rejects.toThrow('installed again in the meantime');
  }
  repository.getAppByUrn.mockReset().mockResolvedValue(undefined);
  await expect(ask()).rejects.toThrow('removed or installed again');
  expect(status.transitionTo).not.toHaveBeenCalled();
  expect(queue.publish).not.toHaveBeenCalled();
});

describe('a request that must not begin any more', () => {
  const reason = 'The server that asked for this is no longer paired in the same way, so nothing was changed.';
  const event = (command: string, extra = {}) => appEventSchema.assert({ command, appUrn: urn, form: {}, requestId: randomUUID(), ...extra });
  const invoke = async (data: ReturnType<typeof event>, redelivered = false) => {
    const begin = vi.fn(async () => {});
    const reply = vi.fn(async (_result: unknown) => {});
    await service.invokeCommand(data, reply, { redelivered, begin });
    return { begin, result: reply.mock.lastCall?.[0] };
  };

  it.each(['start', 'uninstall', 'install', 'update'])('gives back what a waiting %s had reserved', async (command) => {
    const data = event(command, { pairing: 'ended', ...(command === 'update' ? { jobVersion: 1 } : {}) });
    service.checkPairings(async (pairing) => (pairing === 'ended' ? reason : undefined));
    const { begin, result } = await invoke(data);
    expect(result).toEqual({ success: false, statePreserved: true, message: reason });
    expect(begin).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
    if (command === 'update') expect(jobs.abandon).toHaveBeenCalledExactlyOnceWith(data, reason);
    else expect(tasks.finish).toHaveBeenCalledExactlyOnceWith(data, false, expect.objectContaining({ error: reason }));
    const { giveBack } = module.get<{ giveBack: ReturnType<typeof vi.fn> }>(InstallAppHandler as never);
    if (command === 'install') expect(giveBack).toHaveBeenCalledExactlyOnceWith(urn, data.requestId, reason);
    else expect(giveBack).not.toHaveBeenCalled();
  });

  it('is finished all the same once it had begun', async () => {
    const refusal = vi.fn(async () => reason);
    service.checkPairings(refusal);
    expect((await invoke(event('stop', { pairing: 'ended' }), true)).begin).toHaveBeenCalledOnce();
    expect(refusal).not.toHaveBeenCalled();
  });

  it('never keeps what this server asked for itself from beginning', async () => {
    const refusal = vi.fn(async () => reason);
    service.checkPairings(refusal);
    expect((await invoke(event('stop'))).begin).toHaveBeenCalledOnce();
    expect(refusal).not.toHaveBeenCalled();
  });

  it('is refused as long as nobody can check its pairing', async () => {
    expect((await invoke(event('stop', { pairing: 'any' }))).result).toMatchObject({ success: false });
    expect(execute).not.toHaveBeenCalled();
  });

  it.each(['start', 'stop', 'restart', 'uninstall'] as const)('carries its pairing through the queue: %s', async (action) => {
    const params = { appUrn: urn, requestId: randomUUID(), pairing: 'lasting', removeBackups: false };
    await service[`${action}App`](params);
    expect(queue.publish).toHaveBeenLastCalledWith(expect.objectContaining({ requestId: params.requestId, pairing: 'lasting' }));
    expect(appEventSchema.assert(queue.publish.mock.lastCall?.[0])).toMatchObject({ pairing: 'lasting' });
    await request(action);
    expect(appEventSchema.assert(queue.publish.mock.lastCall?.[0])).not.toHaveProperty('pairing');
  });

  it('leaves the app in the state that it had', async () => {
    queue.publish.mockResolvedValue({ success: false, statePreserved: true, message: reason });
    await request('restart');
    await vi.waitFor(() => expect(status.emitError).toHaveBeenCalledWith(expect.objectContaining({ status: 'running', error: reason })));
  });
});

it('preserves install-recovery stop and uninstall when no app job remains', async () => {
  module.get(InstallAppHandler).requireNoInstallHold = vi.fn(async () => {
    throw new Error('Held install');
  });
  queue.publish.mockResolvedValue({ success: true, message: 'Complete' });
  await request('stop');
  await request('uninstall');
  expect(queue.publish).toHaveBeenCalledTimes(2);
  expect(module.get(InstallAppHandler).requireNoInstallHold).not.toHaveBeenCalled();
});

it.each(['start', 'stop', 'restart', 'reset', 'uninstall', 'restore', 'backup', 'update', 'install'] as const)(
  'refuses a delayed legacy %s message before restore recovery or command execution',
  async (command) => {
    jobs.hasUnsettledJob.mockResolvedValue(true);
    const event = appEventSchema.assert({ command, appUrn: urn, requestId: randomUUID(), form: {}, filename: 'saved.tar.gz' });
    const reply = vi.fn(async (_result: unknown) => {});
    await service.invokeCommand(event, reply);
    expect(appEventResultSchema.assert(reply.mock.calls[0]?.[0])).toMatchObject({ success: false, operationBlocked: true, statePreserved: true });
    expect(factory.createCommand).not.toHaveBeenCalled();
    expect(backups.recoverRestore).not.toHaveBeenCalled();
    expect(tasks.start).not.toHaveBeenCalled();
    expect(tasks.finish).not.toHaveBeenCalled();
    expect(mutex.resourceLocks.size).toBe(0);
  },
);

it.each(['start', 'stop', 'restart', 'reset', 'uninstall', 'restore'] as const)(
  'does not overwrite the newer job status from a blocked %s response',
  async (action) => {
    queue.publish.mockImplementation((raw) => {
      jobs.hasUnsettledJob.mockResolvedValue(true); // Another admitted operation precedes delayed delivery.
      const event = appEventSchema.assert(raw);
      return new Promise((resolve, reject) => {
        void service.invokeCommand(event, async (result) => resolve(appEventResultSchema.assert(result))).catch(reject);
      });
    });
    await request(action);
    await vi.waitFor(() => expect(status.emitEvent).toHaveBeenCalledWith(expect.objectContaining({ event: `${action}_error` })));
    expect(status.emitError).not.toHaveBeenCalled();
    expect(status.emitSuccess).not.toHaveBeenCalled();
    expect(repository.deleteAppById).not.toHaveBeenCalled();
    expect(repository.updateAppById).not.toHaveBeenCalled();
    expect(factory.createCommand).not.toHaveBeenCalled();
    expect(queue.publish).toHaveBeenCalledOnce();
  },
);

it.each(['before-lock', 'under-lock'] as const)('does not mutate an app when the operation record is unavailable %s', async (phase) => {
  if (phase === 'before-lock') jobs.hasUnsettledJob.mockRejectedValue(new Error('Unavailable record'));
  else jobs.hasUnsettledJob.mockResolvedValueOnce(false).mockRejectedValue(new Error('Unavailable record'));
  await expect(request('uninstall')).rejects.toThrow('Unavailable record');
  expect(status.transitionTo).not.toHaveBeenCalled();
  expect(queue.publish).not.toHaveBeenCalled();
  expect(mutex.resourceLocks.size).toBe(0);
});

it.each(['record', 'history'] as const)('keeps the blocked response safe when the %s is unavailable', async (failure) => {
  if (failure === 'record') jobs.hasUnsettledJob.mockRejectedValue(new Error('Unavailable record'));
  else {
    jobs.hasUnsettledJob.mockResolvedValue(true);
    tasks.read.mockRejectedValue(new Error('Unavailable history'));
  }
  const event = appEventSchema.assert({ command: 'uninstall', appUrn: urn, requestId: randomUUID(), form: {}, removeBackups: true });
  const reply = vi.fn(async (_result: unknown) => {});
  await service.invokeCommand(event, reply);
  expect(reply.mock.calls[0]?.[0]).toMatchObject({ success: false, operationBlocked: true, statePreserved: true });
  expect(factory.createCommand).not.toHaveBeenCalled();
  expect(backups.recoverRestore).not.toHaveBeenCalled();
  expect(mutex.resourceLocks.size).toBe(0);
});

it.each(['queued', 'running', 'succeeded', 'failed', 'interrupted'] as const)(
  'preserves the recorded %s history when another job blocks a duplicate action',
  async (recorded) => {
    jobs.hasUnsettledJob.mockResolvedValue(true);
    const event = appEventSchema.assert({ command: 'uninstall', appUrn: urn, requestId: randomUUID(), form: {}, removeBackups: true });
    tasks.read.mockResolvedValue({
      tasks: [
        { id: event.requestId, appUrn: urn, action: 'uninstall', status: recorded, startedAt: recorded === 'queued' ? null : '2026-11-23T00:00:00Z' },
      ],
    } as never);
    const reply = vi.fn(async (_result: unknown) => {});
    await service.invokeCommand(event, reply);
    expect(reply.mock.calls[0]?.[0]).toMatchObject({ success: false, operationBlocked: true });
    if (recorded === 'queued')
      expect(tasks.finish).toHaveBeenCalledExactlyOnceWith(event, false, { error: expect.stringContaining('is not finished') });
    else expect(tasks.finish).not.toHaveBeenCalled();
    expect(factory.createCommand).not.toHaveBeenCalled();
  },
);

it('settles a queued uninstall under the app lock even when delivery of its reply fails', async () => {
  await request('uninstall');
  const data = appEventSchema.assert(queue.publish.mock.calls[0]?.[0]);
  expect(data).toMatchObject({ command: 'uninstall', appId: 7 });
  repository.getAppByUrn.mockResolvedValue(createMockApp({ id: 7, status: 'uninstalling' }));
  repository.deleteAppById.mockImplementation(async () => {
    expect(mutex.resourceLocks.has(urn)).toBe(true);
  });
  const reply = vi.fn().mockRejectedValue(new Error('caller disconnected'));
  await expect(service.invokeCommand(data, reply)).rejects.toThrow('caller disconnected');
  expect(repository.deleteAppById).toHaveBeenCalledExactlyOnceWith(7);
  expect(repository.deleteAppById).toHaveBeenCalledBefore(reply);
});

it('does not run a queued uninstall against a replacement installation', async () => {
  const data = appEventSchema.assert({ command: 'uninstall', appId: 6, appUrn: urn, requestId: randomUUID(), form: {} });
  repository.getAppByUrn.mockResolvedValue(createMockApp({ id: 7, status: 'uninstalling' }));
  const reply = vi.fn();
  await service.invokeCommand(data, reply);
  expect(reply).toHaveBeenCalledWith(expect.objectContaining({ success: false }));
  expect(execute).not.toHaveBeenCalled();
  expect(repository.deleteAppById).not.toHaveBeenCalled();
});

const state = path.join(DATA_DIR, 'state');
const marked = () => fs.promises.readdir(path.join(state, 'app-changes')).catch(() => []);
const hold = (value: object) => fs.promises.writeFile(path.join(state, 'app-hold.json'), JSON.stringify({ until: Date.now() + 60_000, ...value }));

it('marks the app from before its status changes until the outcome is recorded, without a gap', async () => {
  const answered = Promise.withResolvers<Awaited<ReturnType<AppEventsQueue['publish']>>>();
  const seen: string[][] = [];
  status.transitionTo.mockImplementation(async () => void seen.push(await marked()));
  status.emitSuccess.mockImplementation(async () => void seen.push(await marked()));
  queue.publish.mockImplementation(async (event) => {
    seen.push(await marked());
    await service.invokeCommand(appEventSchema.assert(event), async () => void seen.push(await marked()));
    seen.push(await marked());
    return answered.promise;
  });
  const { requestId, ...rest } = await request('start');
  expect(rest).toEqual({});
  expect(requestId).toEqual(expect.any(String));
  await vi.waitFor(() => expect(execute).toHaveBeenCalled());
  answered.resolve({ success: true, message: 'Complete' });
  await vi.waitFor(async () => expect(await marked()).toEqual([]));
  expect(seen).toEqual(Array.from({ length: 5 }, () => [urn]));
});

it.each(actions)('refuses to %s an app while it is copied, before anything changes', async (action) => {
  await hold({ all: false, waiting: [], app: urn });
  await expect(request(action)).rejects.toMatchObject({ status: 409 });
  await expect(service.installApp({ appUrn: urn, form: {} })).rejects.toMatchObject({ status: 409 });
  await expect(service.updateAppSettings({ appUrn: urn, form: {} })).rejects.toMatchObject({ status: 409 });
  expect(status.transitionTo).not.toHaveBeenCalled();
  expect(queue.publish).not.toHaveBeenCalled();
  expect(await marked()).toEqual([]);
});

it('answers a bulk action with the reason when a backup holds every app, but not when some could be changed', async () => {
  repository.getApps.mockResolvedValue([
    createMockApp({ appName: 'fixture', appStoreSlug: 'store', status: 'running' }),
    createMockApp({ appName: 'other', appStoreSlug: 'store', status: 'running' }),
  ] as never);
  await hold({ all: true, waiting: [], app: null });
  await expect(service.backupAllApps()).rejects.toMatchObject({ status: 409 });
  await hold({ all: false, waiting: [], app: urn });
  await service.stopAllApps();
  expect(queue.publish).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ command: 'stop', appUrn: 'other:store' }));
});

it.each(['startApp', 'stopApp', 'restartApp'] as const)(
  '%s keeps the identifier it was given and knows the request as unfinished',
  async (action) => {
    const requestId = randomUUID();
    const outcome = Promise.withResolvers<{ success: true; message: string }>();
    queue.publish.mockReturnValue(outcome.promise);
    queue.unfinishedRequests.mockResolvedValue(new Set());
    await expect(service[action]({ appUrn: urn, requestId })).resolves.toEqual({ requestId });
    expect(queue.publish).toHaveBeenCalledWith(expect.objectContaining({ requestId }));
    expect(await service.isUnfinished(requestId)).toBe(true);
    outcome.resolve({ success: true, message: 'Complete' });
    await vi.waitFor(async () => expect(await service.isUnfinished(requestId)).toBe(false));
  },
);
