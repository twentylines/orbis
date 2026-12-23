import { AppJobService } from '../services/app-job.service';
const jobService = () => {
  const jobs = mock<AppJobService>();
  jobs.withCurrent.mockImplementation(async (_event, apply) => {
    await apply();
    return true;
  });
  return jobs;
};
import { ConfigurationService } from '@/core/config/configuration.service';
import { AppsRepository } from '@/modules/apps/apps.repository';
import { AppEventsQueue } from '@/modules/queue/entities/app-events';
import type { AppUrn } from '@runtipi/common/types';
import { fromPartial } from '@total-typescript/shoehorn';
import { beforeEach, describe, expect, it } from 'vitest';
import { mock } from 'vitest-mock-extended';
import { BackupAppHandler } from './backup-app.handler';
import { AppStateHandler } from './app-state.handler';
import { StatusManagerService } from '../services/status-manager.service';

const flushPromises = async () => {
  await Promise.resolve();
  await Promise.resolve();
};

describe('BackupAppHandler', () => {
  const appUrn = 'test:store' as AppUrn;
  const appRepository = mock<AppsRepository>();
  const appEventsQueue = mock<AppEventsQueue>();
  const statusManager = mock<StatusManagerService>();
  const config = mock<ConfigurationService>();

  beforeEach(() => {
    appRepository.getAppByUrn.mockReset();
    appEventsQueue.publish.mockReset();
    statusManager.transitionTo.mockReset();
    statusManager.emitSuccess.mockReset();
    statusManager.emitError.mockReset();
    config.get.mockReset();

    config.get.calledWith('demoMode').mockReturnValue(false);
    appEventsQueue.publish.mockResolvedValue({ success: true, message: 'ok' });
  });

  it('publishes a backup job and restores the previous stopped status on success', async () => {
    appRepository.getAppByUrn.mockResolvedValue(fromPartial({ id: 12, status: 'stopped', config: { foo: 'bar' } }));

    const handler = new BackupAppHandler(appRepository, appEventsQueue, statusManager, config, jobService());
    const result = await handler.execute(appUrn);
    await flushPromises();

    expect(result.requestId).toEqual(expect.any(String));
    expect(statusManager.transitionTo).toHaveBeenCalledWith(12, appUrn, 'backing_up');
    expect(appEventsQueue.publish).toHaveBeenCalledWith({
      appUrn,
      command: 'backup',
      requestId: result.requestId,
      form: { foo: 'bar' },
      jobVersion: 1,
    });
    expect(statusManager.emitSuccess).toHaveBeenCalledWith({
      appId: 12,
      appUrn,
      event: 'backup_success',
      status: 'stopped',
    });
  });
});

describe('restoring an app', () => {
  const appUrn = 'test:store' as AppUrn;
  const fixture = (status: 'running' | 'stopped', reply: object) => {
    const appRepository = mock<AppsRepository>();
    const appEventsQueue = mock<AppEventsQueue>();
    const statusManager = mock<StatusManagerService>();
    appRepository.getAppByUrn.mockResolvedValue(fromPartial({ id: 21, status, config: { baz: 'qux' } }));
    appEventsQueue.publish.mockResolvedValue(reply as never);
    return { appEventsQueue, statusManager, handler: new AppStateHandler(appRepository, appEventsQueue, statusManager) };
  };

  it.each(['running', 'stopped'] as const)('tells the worker that the app was %s and leaves the outcome to it', async (status) => {
    const { handler, appEventsQueue, statusManager } = fixture(status, { success: true, message: 'ok', settled: true });
    const { requestId, finished } = await handler.restore(appUrn, 'test-store-1.tar.gz');
    await finished;
    expect(statusManager.transitionTo).toHaveBeenCalledWith(21, appUrn, 'restoring');
    expect(appEventsQueue.publish).toHaveBeenCalledExactlyOnceWith({
      appUrn,
      command: 'restore',
      requestId,
      filename: 'test-store-1.tar.gz',
      form: { baz: 'qux' },
      wasRunning: status === 'running',
    });
    expect(statusManager.emitSuccess).not.toHaveBeenCalled();
    expect(statusManager.emitError).not.toHaveBeenCalled();
  });

  it('puts the previous status back when the restore never began', async () => {
    const { handler, statusManager } = fixture('running', { success: false, message: 'Restore failed' });
    await (await handler.restore(appUrn, 'saved.tar.gz')).finished;
    expect(statusManager.emitError).toHaveBeenCalledWith({
      appId: 21,
      appUrn,
      event: 'restore_error',
      status: 'running',
      error: 'Restore failed',
    });
  });
});
