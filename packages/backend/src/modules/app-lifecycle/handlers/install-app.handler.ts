import { releasePorts } from '../../docker/published-ports';
import { AppPorts } from '../services/app-ports';
import { hasPendingDockerAdoption } from '../../docker-apps/docker-adoption-journal';
import { readFreshInstallResult } from '../install-result';
import { requestInputHash } from '../commands/update-app-command';
import { enterBackupMutation } from '@/common/backup-maintenance';
import { TranslatableError } from '@/common/error/translatable-error';
import { createAppUrn, extractAppUrn } from '@/common/helpers/app-helpers';
import { ConfigurationService } from '@/core/config/configuration.service';
import { LoggerService } from '@/core/logger/logger.service';
import type { App } from '@/core/database/drizzle/types';
import { AsyncMutex } from '@/utils/mutex/async-mutex';
import { APP_ASYNC_MUTEX } from '@/utils/mutex/mutex.module';
import { AppStoreRepository, appStoreIdentity } from '@/modules/app-stores/app-store.repository';
import { appStoreLockKey } from '@/modules/app-stores/app-store-lock';
import { ConflictException, HttpStatus, Inject, Injectable, Optional } from '@nestjs/common';
import type { AppUrn } from '@runtipi/common/types';
import { type } from 'arktype';
import { AppsRepository, newInstallation, type InstallAppReservation } from '../../apps/apps.repository';
import { MarketplaceService } from '../../marketplace/marketplace.service';
import { AppEventsQueue, type AppEventFormInput, type appEventResultSchema } from '../../queue/entities/app-events';
import { appFormSchema } from '../dto/app-lifecycle.dto';
import {
  forgetInstallRequests,
  hasInstallRequestHold,
  installRequestDirectory,
  onlySpentInstallRequests,
  readInstallHold,
  readUnclaimedInstallRequests,
  reopenSpentInstallRequest,
  reserveInstallRequest,
  takeInstallRequestReceipt,
} from '../install-request-receipt';
import { AppValidationService } from '../services/app-validation.service';
import { resetInstallReceipt } from '../services/install-recovery-review.service';
import { AppJobService } from '../services/app-job.service';
import { StatusManagerService } from '../services/status-manager.service';
import { AppStateHandler } from './app-state.handler';
import type { HandlerResult, RequestOrigin } from './app-state.handler';
import { randomUUID } from 'node:crypto';

export type InstallAppParams = RequestOrigin & {
  form: unknown;
  skipRun?: boolean;
  requireNew?: boolean;
  previous?: string;
  /** The store repository that the person reviewed. A new installation from any other one is refused. */
  repository?: string;
};

const sameReservation = (row: InstallAppReservation, app: InstallAppReservation) =>
  row.id === app.id && row.createdAt === app.createdAt && row.version === app.version;

@Injectable()
export class InstallAppHandler {
  private readonly owner = randomUUID();
  /** Requests of an earlier process that still wait in the queue, with the owner that their untouched receipts name. */
  private readonly inherited = new Map<string, string>();

  constructor(
    private readonly appRepository: AppsRepository,
    private readonly appEventsQueue: AppEventsQueue,
    private readonly statusManager: StatusManagerService,
    private readonly validationService: AppValidationService,
    private readonly marketplaceService: MarketplaceService,
    private readonly appState: AppStateHandler,
    private readonly appStoreRepository: AppStoreRepository,
    @Inject(APP_ASYNC_MUTEX) private readonly mutex: AsyncMutex,
    private readonly config: ConfigurationService,
    private readonly logger: LoggerService,
    private readonly jobs: AppJobService,
    @Optional() private readonly ports?: AppPorts,
  ) {}

  async execute(appUrn: AppUrn, params?: InstallAppParams): Promise<HandlerResult> {
    const { form, skipRun = false } = params ?? { form: {} };

    this.statusManager.emitEvent({ appUrn, event: 'status_change' });

    const parsedForm = appFormSchema(form);
    if (parsedForm instanceof type.errors) {
      throw new TranslatableError('SYSTEM_ERROR_INVALID_BODY', undefined, HttpStatus.BAD_REQUEST, { cause: parsedForm });
    }

    const release = enterBackupMutation();
    if (!release) throw new ConflictException('A full backup or app recovery is in progress. Retry when it finishes.');
    let releaseApp: (() => void) | undefined;
    const requestId = params?.requestId ?? randomUUID();
    const origin = params?.pairing ? { pairing: params.pairing } : {};
    try {
      if (await this.jobs.hasUnsettledJob(appUrn))
        throw new ConflictException('Review the unfinished app operation before installing or starting this app.');
      if (this.mutex.resourceLocks.has(appUrn)) await this.requireNoInstallHold(appUrn);
      releaseApp = await this.mutex.acquire(appUrn);
      if (await this.jobs.hasUnsettledJob(appUrn))
        throw new ConflictException('Review the unfinished app operation before installing or starting this app.');
      await this.forgetOrphan(appUrn);
      await this.requireNoInstallHold(appUrn);
      const request = { requestId, owner: this.owner, skipRun };
      const createdApp = await this.reserveApp(appUrn, parsedForm, request, params).catch((error) => {
        releasePorts(requestId);
        throw error;
      });
      if (!createdApp) return await this.appState.start(appUrn, { requestId, ...origin });

      const finished = this.appEventsQueue
        .publish({
          appUrn,
          command: 'install',
          requestId,
          form: { ...parsedForm, skipRun },
          ...(params?.previous && { previous: params.previous }),
          ...origin,
        })
        .catch(() => ({ success: false, message: 'The app install outcome could not be confirmed.' }))
        .then(async (result) => {
          const { success, message } = result;
          if ('operationBlocked' in result && result.operationBlocked) return;
          if (success) return;
          const leave = enterBackupMutation();
          if (!leave) return;
          let releaseReservation: (() => void) | undefined;
          try {
            releaseReservation = await this.mutex.acquire(appUrn);
            await this.giveBack(appUrn, requestId, message);
          } finally {
            releaseReservation?.();
            leave();
          }
        })
        .catch(() => this.statusManager.emitEvent({ appUrn, event: 'install_error', error: 'The app install outcome could not be confirmed.' }));

      return { requestId, finished: finished.finally(() => releasePorts(requestId)) };
    } finally {
      releaseApp?.();
      release();
    }
  }

  private unclaimed() {
    return readUnclaimedInstallRequests(this.config.get('directories').dataDir);
  }

  /** The row goes first, so that an interruption leaves nothing but a receipt that is taken back at the next start. The caller holds the app. */
  private async retire(remove: () => Promise<void>, app?: InstallAppReservation) {
    const row = app && (await this.appRepository.getAppByUrn(createAppUrn(app.appName, app.appStoreSlug)));
    if (app && row && !sameReservation(row, app)) return false;
    if (app && row?.status === 'installing' && !(await this.appRepository.deleteInstallReservation(app))) return false;
    await remove();
    return true;
  }

  /** For an install that no worker began. The caller holds the app. */
  async giveBack(appUrn: AppUrn, requestId: string, error: string) {
    const receipt = (await this.unclaimed()).find((unclaimed) => unclaimed.requestId === requestId);
    if (!receipt?.reserved || !(await this.retire(receipt.remove, receipt.reserved.app))) return;
    const { preserveExisting } = receipt.reserved.app;
    this.statusManager.emitEvent({ appUrn, event: 'install_error', error, ...(preserveExisting ? { appStatus: 'missing' as const } : {}) });
  }

  /** For an install whose worker was cut off. Its own receipt tells it from a later install of the same app. The caller holds the app. */
  async takeBack(appUrn: AppUrn, requestId: string, undo: () => Promise<boolean>, error: string, form?: AppEventFormInput) {
    const spent = await reopenSpentInstallRequest(this.config.get('directories').dataDir, appUrn, requestId).catch(() => undefined);
    const row = await this.appRepository.getAppByUrn(appUrn);
    if (!spent?.reservation || (row && (row.status !== 'installing' || !sameReservation(row, spent.reservation)))) return;
    if (
      row &&
      form &&
      (typeof form.umbrelRevision === 'string' || typeof row.config.umbrelRevision === 'string') &&
      (spent.skipRun !== (form.skipRun === true) || requestInputHash({ ...row.config, skipRun: spent.skipRun }) !== requestInputHash(form))
    )
      return false;
    if (!(await undo()) || !(await this.retire(() => spent.retire(), spent.reservation))) return false;
    const { preserveExisting } = spent.reservation;
    this.statusManager.emitEvent({ appUrn, event: 'install_error', error, ...(preserveExisting ? { appStatus: 'missing' as const } : {}) });
    return true;
  }

  /** What a killed Orbis had only reserved goes on with its request if that still waits, and is given back otherwise. Runs before any command. */
  async settleUnclaimed(queued: ReadonlySet<string>) {
    const receipts = await this.unclaimed();
    const reserved = receipts.length ? (await this.appRepository.getApps()).filter(({ status }) => status === 'installing') : [];
    for (const { requestId, directory, reserved: request, remove } of receipts) {
      // Only its row can say which app an unfinished receipt was written for. A draft of a custom app stays one.
      const row = reserved.find(
        (app) => installRequestDirectory(this.config.get('directories').dataDir, createAppUrn(app.appName, app.appStoreSlug)) === directory,
      );
      const app = request?.app ?? (row && { ...row, ...(row.appStoreSlug === '_user' ? { preserveExisting: true as const } : {}) });
      const release = app && (await this.mutex.acquire(createAppUrn(app.appName, app.appStoreSlug)));
      try {
        if (request && queued.has(requestId) && row && sameReservation(row, request.app)) this.inherited.set(requestId, request.owner);
        else await this.retire(remove, app);
      } catch (error) {
        this.logger.warn('An app install that never began could not be given back. Its records were kept.', error);
      } finally {
        release?.();
      }
    }
  }

  async settleSpent(queued: ReadonlySet<string>, settle: (urn: AppUrn, requestId: string) => Promise<void>) {
    for (const app of await this.appRepository.getApps()) {
      if (app.status !== 'installing') continue;
      const urn = createAppUrn(app.appName, app.appStoreSlug);
      const release = await this.mutex.acquire(urn);
      try {
        const hold = await readInstallHold(this.config.get('directories').dataDir, urn);
        if (hold?.phase === 'spent' && !queued.has(hold.requestId)) await settle(urn, hold.requestId);
      } catch (error) {
        this.logger.warn('An interrupted install could not be undone. Its files were kept.', error);
      } finally {
        release();
      }
    }
  }

  async resetReceipt(urn: AppUrn, app: Parameters<typeof resetInstallReceipt>[2]) {
    try {
      return await resetInstallReceipt(this.config.get('directories').dataDir, urn, app);
    } catch {
      throw new ConflictException('Review the interrupted installation in Apps before erasing data.');
    }
  }

  forgetRequests(appUrn: AppUrn) {
    return forgetInstallRequests(this.config.get('directories').dataDir, appUrn);
  }

  /** A worker keeps the app for as long as it needs its receipt. One without a worker and without an app holds nothing. */
  private async forgetOrphan(appUrn: AppUrn) {
    if ((await onlySpentInstallRequests(this.config.get('directories').dataDir, appUrn)) && !(await this.appRepository.getAppByUrn(appUrn)))
      await this.forgetRequests(appUrn);
  }

  async requireNoInstallHold(appUrn: AppUrn) {
    if (await hasPendingDockerAdoption(this.config.get('directories').dataDir, appUrn))
      throw new ConflictException('Finish the pending Docker adoption first.');
    if (await hasInstallRequestHold(this.config.get('directories').dataDir, appUrn)) {
      const app = await this.appRepository.getAppByUrn(appUrn);
      throw new ConflictException(
        app && app.status !== 'installing'
          ? 'The install of this app did not finish. Uninstall it, then install it again.'
          : 'This app is still being installed. Check its task before retrying.',
      );
    }
  }

  async claim(appUrn: AppUrn, requestId: string, skipRun: boolean) {
    const app = await this.appRepository.getAppByUrn(appUrn);
    if (app?.status !== 'installing') return undefined;
    const receipt = { app, requestId, owner: this.inherited.get(requestId) ?? this.owner, skipRun };
    const dataDir = this.config.get('directories').dataDir;
    const cleanup =
      (await takeInstallRequestReceipt(dataDir, receipt)) ??
      (await takeInstallRequestReceipt(dataDir, { ...receipt, app: { ...app, preserveExisting: true } }));
    if (cleanup) {
      return {
        form: { ...app.config, skipRun },
        ownership: cleanup.ownership,
        settle: async (result: typeof appEventResultSchema.infer) => {
          const alreadyRetired = await this.settle(cleanup.ownership.reservation, appUrn, skipRun, result, requestId);
          if (!alreadyRetired && (result.success || result.statePreserved === true)) await this.removeSpentReceipt(cleanup);
        },
      };
    }
  }

  private async removeSpentReceipt(cleanup: () => Promise<void>) {
    try {
      await cleanup();
    } catch {
      this.logger.warn('Cleanup of a spent install request receipt could not be confirmed.');
    }
  }

  private async settle(app: InstallAppReservation, appUrn: AppUrn, skipRun: boolean, result: typeof appEventResultSchema.infer, requestId: string) {
    const stored = result.success ? await readFreshInstallResult(this.config.get('directories').dataDir, appUrn, requestId) : undefined;
    if (stored) {
      const current = await this.appRepository.getAppByUrn(appUrn);
      if (
        !current ||
        stored.appId !== app.id ||
        stored.appCreatedAt !== app.createdAt ||
        stored.version !== app.version ||
        current.id !== app.id ||
        current.createdAt !== app.createdAt ||
        current.version !== app.version ||
        current.status !== stored.status ||
        !current.migrationsBaselined ||
        stored.requestInputSha256 !== requestInputHash({ ...current.config, skipRun }) ||
        (stored.status === 'stopped') !== skipRun ||
        !(await this.appRepository.readFreshInstallCommit(stored))
      )
        throw new Error('The committed app installation could not be verified.');
      this.statusManager.emitEvent({ appUrn, event: 'install_success', appStatus: stored.status });
      return result.alreadyCompleted === true;
    }
    const appStatus = result.success && !skipRun ? 'running' : 'stopped';
    const unchanged = !result.success && result.statePreserved === true;
    const settled = unchanged
      ? await this.appRepository.deleteInstallReservation(app)
      : await this.appRepository.finishInstallReservation(app, appStatus);
    if (!settled) throw new Error('The app install reservation changed before completion. Review the app task.');
    if (result.cancelled && unchanged) this.statusManager.emitEvent({ appUrn, event: 'status_change' });
    else if (result.success) this.statusManager.emitEvent({ appUrn, event: 'install_success', appStatus });
    else
      this.statusManager.emitEvent({
        appUrn,
        event: 'install_error',
        error: result.message,
        ...(unchanged ? (app.preserveExisting ? { appStatus: 'missing' as const } : {}) : { appStatus }),
      });
    return false;
  }

  private async reserveApp(
    appUrn: AppUrn,
    parsedForm: typeof appFormSchema.infer,
    request: Parameters<typeof reserveInstallRequest>[2],
    { requireNew = false, repository }: Pick<InstallAppParams, 'requireNew' | 'repository'> = {},
  ): Promise<(App & { preserveExisting?: true }) | undefined> {
    const { appName, appStoreId } = extractAppUrn(appUrn);
    const release = await this.mutex.acquire(appStoreLockKey(appStoreId));
    try {
      const app = await this.appRepository.getAppByUrn(appUrn);
      if (app) {
        // A custom app that is not installed has its draft here.
        if (app.status === 'installing') throw new ConflictException('Wait for the current app install to finish.');
        if (requireNew && app.status === 'uninstalling')
          throw new ConflictException('This app is being removed. Install it again when that is done.');
        if (requireNew && !(appStoreId === '_user' && app.status === 'missing')) throw new ConflictException('This app is already installed.');
        if (appStoreId === '_user' && app.status === 'missing') {
          if (app.migrationsBaselined) throw new ConflictException('Review the existing app storage before installing this app again.');
          const appInfo = await this.marketplaceService.getAppInfoFromAppStoreOrInstalled(appUrn);
          if (!appInfo) throw new TranslatableError('APP_ERROR_APP_NOT_FOUND', { id: appUrn }, HttpStatus.NOT_FOUND);
          await this.ports?.choose(appUrn, appInfo, parsedForm, 'install', request.requestId);
          await this.validationService.validateInstallSettings(appUrn, appInfo, parsedForm, app.id);
          return await reserveInstallRequest(this.config.get('directories').dataDir, appUrn, request, async () => {
            const reserved = await this.appRepository.reserveCustomDraft(app, {
              config: parsedForm,
              version: appInfo.tipi_version,
              port: parsedForm.port ?? appInfo.port,
              exposed: parsedForm.exposed ?? false,
              domain: parsedForm.domain ?? null,
              localSubdomain: parsedForm.localSubdomain ?? null,
              openPort: parsedForm.openPort ?? false,
              exposedLocal: parsedForm.exposedLocal ?? false,
              isVisibleOnGuestDashboard: parsedForm.isVisibleOnGuestDashboard,
              enableAuth: parsedForm.enableAuth ?? false,
              maxBackups: parsedForm.maxBackups ?? null,
            });
            if (!reserved) throw new ConflictException('The custom app changed before its installation could be reserved.');
            return { ...reserved, preserveExisting: true as const };
          });
        }
        this.validationService.validateDomainSettings(parsedForm);
        const { port, exposed, exposedLocal, openPort, domain, isVisibleOnGuestDashboard, enableAuth, localSubdomain, maxBackups } = parsedForm;
        await this.appRepository.updateAppById(app.id, {
          config: parsedForm,
          port,
          exposed,
          exposedLocal,
          openPort,
          domain,
          isVisibleOnGuestDashboard,
          enableAuth,
          localSubdomain,
          maxBackups,
          // It can be a draft that was never installed, although it no longer looks like one.
          ...(appStoreId === '_user' && !app.migrationsBaselined ? { createdAt: newInstallation(app) } : {}),
        });
        return undefined;
      }

      const store = await this.appStoreRepository.getAppStoreBySlug(appStoreId);
      if (!store) throw new TranslatableError('APP_ERROR_APP_NOT_FOUND', { id: appUrn }, HttpStatus.NOT_FOUND);
      if (!store.enabled) throw new ConflictException('The store of this app is turned off. Turn the store on, then try again.');
      if (repository !== undefined && repository !== appStoreIdentity(store))
        throw new ConflictException('The store of this app was replaced by another one. Reload the page and look at the app again.');
      const { isVisibleOnGuestDashboard } = parsedForm;

      const appInfo = await this.marketplaceService.getAppInfoFromAppStoreOrInstalled(appUrn);

      if (!appInfo) {
        throw new TranslatableError('APP_ERROR_APP_NOT_FOUND', { id: appUrn }, HttpStatus.NOT_FOUND);
      }

      await this.ports?.choose(appUrn, appInfo, parsedForm, 'install', request.requestId);
      await this.validationService.validateInstallSettings(appUrn, appInfo, parsedForm);

      return await reserveInstallRequest(this.config.get('directories').dataDir, appUrn, request, () =>
        this.appRepository.createApp({
          appName,
          status: 'installing',
          config: parsedForm,
          port: parsedForm.port ?? appInfo.port,
          version: appInfo.tipi_version,
          exposed: parsedForm.exposed ?? false,
          domain: parsedForm.domain ?? null,
          localSubdomain: parsedForm.localSubdomain ?? null,
          openPort: parsedForm.openPort ?? false,
          exposedLocal: parsedForm.exposedLocal ?? false,
          appStoreSlug: appStoreId,
          isVisibleOnGuestDashboard,
          enableAuth: parsedForm.enableAuth ?? false,
          maxBackups: parsedForm.maxBackups ?? null,
          templateUrn: appUrn,
          lastTemplateSyncAt: Math.floor(Date.now() / 1000),
          templateVersion: appInfo.tipi_version,
        }),
      );
    } finally {
      release();
    }
  }
}
