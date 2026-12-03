import { castAppUrn } from '@/common/helpers/app-helpers';
import type { LoggerService } from '@/core/logger/logger.service';
import type { SSEService } from '@/core/sse/sse.service';
import type { AppsRepository } from '@/modules/apps/apps.repository';
import { createMockApp } from '@/tests/helpers/app-mocks';
import { expect, it } from 'vitest';
import { mock } from 'vitest-mock-extended';
import { StatusManagerService } from './status-manager.service';

const appUrn = castAppUrn('fixture:store');

it.each(['restart_success', 'restart_error'] as const)('publishes %s only after the app status has been persisted', async (event) => {
  const repository = mock<AppsRepository>();
  const sse = mock<SSEService>();
  const service = new StatusManagerService(repository, sse, mock<LoggerService>());
  const app = createMockApp({ status: 'restarting' });
  const write = Promise.withResolvers<typeof app>();
  repository.updateAppById.mockReturnValue(write.promise);

  const completion =
    event === 'restart_success'
      ? service.emitSuccess({ appId: app.id, appUrn, event, status: 'running', clearPendingRestart: true })
      : service.emitError({ appId: app.id, appUrn, event, status: 'stopped', error: 'Restart failed' });
  const status = event === 'restart_success' ? 'running' : 'stopped';

  try {
    expect(repository.updateAppById).toHaveBeenCalledExactlyOnceWith(
      app.id,
      event === 'restart_success' ? { status, pendingRestart: false } : { status },
    );
    expect(sse.emit).not.toHaveBeenCalled();
  } finally {
    write.resolve({ ...app, status });
    await completion;
  }

  expect(sse.emit).toHaveBeenCalledExactlyOnceWith('app', {
    appUrn,
    appStatus: status,
    event,
    ...(event === 'restart_error' ? { error: 'Restart failed' } : {}),
  });
});

it('does not report completion when the status write fails', async () => {
  const repository = mock<AppsRepository>();
  const sse = mock<SSEService>();
  const service = new StatusManagerService(repository, sse, mock<LoggerService>());
  const error = new Error('App status store unavailable');
  repository.updateAppById.mockRejectedValue(error);

  await expect(service.emitSuccess({ appId: 7, appUrn, event: 'start_success', status: 'running' })).rejects.toBe(error);
  expect(sse.emit).not.toHaveBeenCalled();
});

it('does not broadcast a stale result when the app was removed', async () => {
  const repository = mock<AppsRepository>();
  const sse = mock<SSEService>();
  const service = new StatusManagerService(repository, sse, mock<LoggerService>());
  repository.updateAppById.mockResolvedValue(undefined);

  await service.emitSuccess({ appId: 7, appUrn, event: 'start_success', status: 'running' });
  await service.emitError({ appId: 7, appUrn, event: 'stop_error', status: 'running', error: 'Stop failed' });

  expect(sse.emit).not.toHaveBeenCalled();
});
