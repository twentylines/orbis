import { AppJobService } from '../services/app-job.service';
import { TranslatableError } from '@/common/error/translatable-error';
import { ConfigurationService } from '@/core/config/configuration.service';
import { LoggerService } from '@/core/logger/logger.service';
import { AppsRepository } from '@/modules/apps/apps.repository';
import { MarketplaceService } from '@/modules/marketplace/marketplace.service';
import { type AppEvent, AppEventsQueue } from '@/modules/queue/entities/app-events';
import { createMockApp } from '@/tests/helpers/app-mocks';
import { Test } from '@nestjs/testing';
import type { AppUrn } from '@runtipi/common/types';
import { fromPartial } from '@total-typescript/shoehorn';
import { describe, expect, it, vi } from 'vitest';
import { mock } from 'vitest-mock-extended';
import { StatusManagerService } from '../services/status-manager.service';
import { AppStateHandler } from './app-state.handler';
import { UpdateAppHandler } from './update-app.handler';
import { UpdateConfigHandler } from './update-config.handler';

const appUrn = 'rehearsal-app:orbis-qa' as AppUrn;

const createFixture = async (maxBackups: number | null, status: 'running' | 'stopped' = 'stopped') => {
  const rawConfig = {
    SERVICE_LABEL: 'preserved label',
    maxBackups: 3,
    custom: { nested: ['keep', 7], nullable: null },
  };
  const original = createMockApp({
    id: 12,
    appName: 'rehearsal-app',
    appStoreSlug: 'orbis-qa',
    status,
    config: rawConfig,
    maxBackups,
    port: 18991,
    openPort: false,
    exposed: true,
    exposedLocal: true,
    domain: 'app.example.test',
    localSubdomain: 'preserved',
    enableAuth: true,
    isVisibleOnGuestDashboard: true,
    userConfigEnabled: true,
    pendingRestart: true,
    subnet: '10.10.4.0/24',
    ignoredVersion: 6,
    templateUrn: appUrn,
    templateVersion: 1,
    lastTemplateSyncAt: 123,
  });
  let stored = structuredClone(original);
  const appRepository = mock<AppsRepository>();
  const appEventsQueue = mock<AppEventsQueue>();
  const statusManager = mock<StatusManagerService>();
  const config = mock<ConfigurationService>();
  const marketplaceService = mock<MarketplaceService>();
  const appState = mock<AppStateHandler>();
  const updateConfigHandler = mock<UpdateConfigHandler>();
  const logger = mock<LoggerService>();
  const jobs = mock<AppJobService>();
  jobs.withCurrent.mockImplementation(async (_event, apply) => {
    await apply();
    return true;
  });
  appRepository.getAppByUrn.mockResolvedValue(original);
  appRepository.updateAppById.mockImplementation(async (_id, patch) => {
    stored = { ...stored, ...patch };
    return stored;
  });
  statusManager.transitionTo.mockImplementation(async (id, _urn, nextStatus) => {
    await appRepository.updateAppById(id, { status: nextStatus });
  });
  config.get.calledWith('version').mockReturnValue('4.0.0');
  marketplaceService.getAppUpdateInfo.mockResolvedValue(fromPartial({ minTipiVersion: '3.0.0' }));
  const confirmWorkerCommit = () => {
    stored = { ...stored, version: 2, status, ...(status === 'running' ? { pendingRestart: false } : {}) };
    return { success: true, message: 'updated', updateStatus: status };
  };
  appEventsQueue.publish.mockImplementation(async () => confirmWorkerCommit());
  const moduleRef = await Test.createTestingModule({
    providers: [
      UpdateAppHandler,
      { provide: AppJobService, useValue: jobs },
      { provide: LoggerService, useValue: logger },
      { provide: AppsRepository, useValue: appRepository },
      { provide: AppEventsQueue, useValue: appEventsQueue },
      { provide: StatusManagerService, useValue: statusManager },
      { provide: ConfigurationService, useValue: config },
      { provide: MarketplaceService, useValue: marketplaceService },
      { provide: AppStateHandler, useValue: appState },
      { provide: UpdateConfigHandler, useValue: updateConfigHandler },
    ],
  }).compile();
  return {
    handler: moduleRef.get(UpdateAppHandler),
    original,
    rawConfig,
    getStored: () => stored,
    appRepository,
    appEventsQueue,
    statusManager,
    config,
    marketplaceService,
    appState,
    updateConfigHandler,
    confirmWorkerCommit,
  };
};

describe('UpdateAppHandler settings preservation', () => {
  it('acknowledges a completed replay without inventing runtime or queuing another start', async () => {
    const fixture = await createFixture(null, 'running');
    fixture.appEventsQueue.publish.mockImplementation(async () => {
      fixture.confirmWorkerCommit();
      return { success: true, message: 'Already completed', alreadyCompleted: true };
    });
    await fixture.handler.execute(appUrn);
    await vi.waitFor(() => expect(fixture.statusManager.emitEvent).toHaveBeenCalledExactlyOnceWith({ appUrn, event: 'update_success' }));
    expect(fixture.appRepository.updateAppById).toHaveBeenCalledExactlyOnceWith(12, { status: 'updating' });
    expect(fixture.appState.start).not.toHaveBeenCalled();
    expect(fixture.getStored()).toEqual({ ...fixture.original, version: 2, status: 'running', pendingRestart: false });
  });

  it.each([null, 0, 9])('keeps raw config and operational settings when stored retention is %s', async (maxBackups) => {
    const fixture = await createFixture(maxBackups);

    const result = await fixture.handler.execute(appUrn, { performBackup: true });
    await vi.waitFor(() => expect(fixture.getStored().status).toBe('stopped'));

    expect(fixture.appEventsQueue.publish).toHaveBeenCalledExactlyOnceWith({
      jobVersion: 1,
      command: 'update',
      appUrn,
      requestId: result.requestId,
      form: fixture.rawConfig,
      performBackup: true,
    });
    const event = fixture.appEventsQueue.publish.mock.calls[0]?.[0] as AppEvent | undefined;
    expect(event?.form).toBe(fixture.rawConfig);
    expect(fixture.updateConfigHandler.prepare).not.toHaveBeenCalled();
    expect(fixture.appRepository.updateAppById.mock.calls).toEqual([[12, { status: 'updating' }]]);
    expect(fixture.getStored()).toEqual({ ...fixture.original, version: 2 });
    expect(fixture.getStored().config).toEqual(fixture.rawConfig);
    expect(fixture.statusManager.emitEvent).toHaveBeenCalledExactlyOnceWith({ appUrn, event: 'update_success' });
    expect(fixture.appState.start).not.toHaveBeenCalled();
  });

  it('emits success only after the worker commit and never queues a second start', async () => {
    const fixture = await createFixture(null, 'running');
    let finish!: () => void;
    fixture.appEventsQueue.publish.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = () => resolve(fixture.confirmWorkerCommit());
        }),
    );

    await fixture.handler.execute(appUrn);
    expect(fixture.getStored()).toMatchObject({ version: 1, status: 'updating' });
    expect(fixture.statusManager.emitEvent).not.toHaveBeenCalled();
    finish();
    await vi.waitFor(() => expect(fixture.statusManager.emitEvent).toHaveBeenCalledExactlyOnceWith({ appUrn, event: 'update_success' }));

    expect(fixture.updateConfigHandler.prepare).not.toHaveBeenCalled();
    expect(fixture.appState.start).not.toHaveBeenCalled();
    expect(fixture.getStored()).toEqual({ ...fixture.original, version: 2, status: 'running', pendingRestart: false });
    expect(fixture.appRepository.updateAppById).toHaveBeenCalledExactlyOnceWith(12, { status: 'updating' });
    expect(fixture.appEventsQueue.publish.mock.calls[0]?.[0]).toMatchObject({ performBackup: true });
  });

  it.each([
    [true, true, true],
    [false, true, false],
    [true, false, false],
  ])('resolves server backup preference %s and request %s at admission', async (enabled, requested, expected) => {
    const fixture = await createFixture(null, 'running');
    fixture.config.get.calledWith('userSettings').mockReturnValue(fromPartial({ backupBeforeAppUpdate: enabled }));
    await fixture.handler.execute(appUrn, { performBackup: requested });
    expect(fixture.appEventsQueue.publish.mock.calls[0]?.[0]).toMatchObject({ performBackup: expected });
  });

  it('leaves a running app untouched until the exact new access is confirmed and queues the confirmation separately', async () => {
    const f = await createFixture(null, 'running');
    const confirmation = 'a'.repeat(64);
    f.marketplaceService.getAppUpdateInfo.mockResolvedValue(fromPartial({ latestVersion: 2, umbrel: true }));
    f.marketplaceService.getSourceDockerComposeYaml.mockResolvedValue(fromPartial({ accessReview: { confirmation } }));
    const update = (accessConfirmation?: string) => f.handler.execute(appUrn, { performBackup: true, accessConfirmation });
    await expect(update()).rejects.toThrow('Open the app page');
    await expect(update('b'.repeat(64))).rejects.toThrow('Open the app page');
    expect(f.statusManager.transitionTo).not.toHaveBeenCalled();
    expect(f.appEventsQueue.publish).not.toHaveBeenCalled();
    await update(confirmation);
    expect(f.appEventsQueue.publish).toHaveBeenCalledWith(expect.objectContaining({ accessConfirmation: confirmation, form: f.original.config }));
  });

  it('refuses an update that is not the one somebody agreed to', async () => {
    const fixture = await createFixture(null, 'running');
    fixture.marketplaceService.getAppUpdateInfo.mockResolvedValue(fromPartial({ latestVersion: 2 }));
    const update = (expected: { version: number; latestVersion: number }) => fixture.handler.execute(appUrn, { performBackup: true, expected });
    await expect(update({ version: 1, latestVersion: 3 })).rejects.toThrow('not the update that was looked at');
    await expect(update({ version: 0, latestVersion: 2 })).rejects.toThrow('not the update that was looked at');
    fixture.config.get.calledWith('userSettings').mockReturnValue(fromPartial({ backupBeforeAppUpdate: false }));
    await expect(update({ version: 1, latestVersion: 2 })).rejects.toThrow('not the update that was looked at');
    expect(fixture.appEventsQueue.publish).not.toHaveBeenCalled();
    fixture.config.get.calledWith('userSettings').mockReturnValue(fromPartial({ backupBeforeAppUpdate: true }));
    await update({ version: 1, latestVersion: 2 });
    expect(fixture.appEventsQueue.publish).toHaveBeenCalledOnce();
  });

  it('reports an unresolved worker failure without making up a stopped deployment', async () => {
    const fixture = await createFixture(9, 'running');
    fixture.appEventsQueue.publish.mockResolvedValue({ success: false, message: 'NEW_REQUIRED must be configured' });

    await fixture.handler.execute(appUrn, { performBackup: true });
    await vi.waitFor(() => expect(fixture.statusManager.emitEvent).toHaveBeenCalled());

    expect(fixture.getStored()).toEqual({ ...fixture.original, status: 'updating' });
    expect(fixture.updateConfigHandler.prepare).not.toHaveBeenCalled();
    expect(fixture.appState.start).not.toHaveBeenCalled();
    expect(fixture.statusManager.emitEvent).toHaveBeenCalledExactlyOnceWith({
      appUrn,
      event: 'update_error',
      error: 'NEW_REQUIRED must be configured',
    });
    expect(fixture.appRepository.updateAppById).toHaveBeenCalledExactlyOnceWith(12, { status: 'updating' });
  });

  it('uses the observed preserved runtime even if the previous app row was stale', async () => {
    const fixture = await createFixture(null, 'running');
    fixture.appEventsQueue.publish.mockResolvedValue({ success: false, message: 'Pull failed', statePreserved: true, updateStatus: 'stopped' });
    await fixture.handler.execute(appUrn);
    await vi.waitFor(() => expect(fixture.getStored().status).toBe('stopped'));
    expect(fixture.getStored().version).toBe(1);
    expect(fixture.appState.start).not.toHaveBeenCalled();
  });

  it('keeps an unconfirmed queue reply in review rather than replaying activation', async () => {
    const fixture = await createFixture(null, 'running');
    fixture.appEventsQueue.publish.mockRejectedValue(new Error('Reply lost'));
    await fixture.handler.execute(appUrn);
    await vi.waitFor(() =>
      expect(fixture.statusManager.emitEvent).toHaveBeenCalledExactlyOnceWith({
        appUrn,
        event: 'update_error',
        error: 'The app update outcome could not be confirmed.',
      }),
    );
    expect(fixture.getStored().status).toBe('updating');
    expect(fixture.appState.start).not.toHaveBeenCalled();
  });

  it('keeps the previous status, version and settings when a failed backup restored the original containers', async () => {
    const fixture = await createFixture(9, 'running');
    fixture.appEventsQueue.publish.mockResolvedValue({ success: false, message: 'Backup storage failed', statePreserved: true });

    await fixture.handler.execute(appUrn, { performBackup: true });
    await vi.waitFor(() => expect(fixture.getStored().status).toBe('running'));

    expect(fixture.getStored()).toEqual(fixture.original);
    expect(fixture.appState.start).not.toHaveBeenCalled();
    expect(fixture.statusManager.emitEvent).toHaveBeenCalledExactlyOnceWith({ appUrn, event: 'update_error', error: 'Backup storage failed' });
    expect(fixture.appRepository.updateAppById.mock.calls).toEqual([
      [12, { status: 'updating' }],
      [12, { status: 'running' }],
    ]);
  });

  it('rejects an unknown app before queuing or changing any status', async () => {
    const fixture = await createFixture(null);
    fixture.appRepository.getAppByUrn.mockResolvedValue(undefined);

    const error = await fixture.handler.execute(appUrn).catch((failure: unknown) => failure);

    expect(error).toBeInstanceOf(TranslatableError);
    expect((error as TranslatableError).getStatus()).toBe(404);
    expect(fixture.appEventsQueue.publish).not.toHaveBeenCalled();
    expect(fixture.statusManager.transitionTo).not.toHaveBeenCalled();
  });

  it('preserves the minimum core version gate before queueing the update', async () => {
    const fixture = await createFixture(null);
    fixture.marketplaceService.getAppUpdateInfo.mockResolvedValue(fromPartial({ minTipiVersion: '5.0.0' }));

    const error = await fixture.handler.execute(appUrn).catch((failure: unknown) => failure);

    expect(error).toBeInstanceOf(TranslatableError);
    expect((error as TranslatableError).getResponse()).toEqual({
      message: 'APP_UPDATE_ERROR_MIN_TIPI_VERSION',
      intlParams: { id: appUrn, minVersion: '5.0.0' },
    });
    expect(fixture.appEventsQueue.publish).not.toHaveBeenCalled();
    expect(fixture.statusManager.transitionTo).not.toHaveBeenCalled();
  });
});
