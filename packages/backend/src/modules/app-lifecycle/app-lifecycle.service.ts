import { dnsLabel, listeners, releasePorts, own } from '../docker/published-ports';
import type { App } from '@/core/database/drizzle/types';
import { isMissing } from '@/common/read-private-file';
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { hasPendingDockerAdoption } from '../docker-apps/docker-adoption-journal';
import { DATA_DIR } from '@/common/constants';
import { createAppUrn, validateAppUrn } from '@/common/helpers/app-helpers';
import { LoggerService } from '@/core/logger/logger.service';
import type { RestoreRequest } from '../backups/restore-transaction';
import { BackupManager } from '@/modules/backups/backup.manager';
import { DOCKERODE } from '@/modules/docker/docker.module';
import { APP_ASYNC_MUTEX } from '@/utils/mutex/mutex.module';
import type { AsyncMutex } from '@/utils/mutex/async-mutex';
import { ConflictException, HttpException, HttpStatus, Inject, Injectable } from '@nestjs/common';
import type { AppUrn } from '@runtipi/common/types';
import type Dockerode from 'dockerode';
import { AppsRepository } from '../apps/apps.repository';
import { AppsService } from '../apps/apps.service';
import { getMigrationProjectName } from '../backups/runtipi-recovery';
import { AppEventsQueue, type AppEvent, type appEventResultSchema } from '../queue/entities/app-events';
import { AppLifecycleCommandFactory } from './app-lifecycle-command.factory';
import { InstallAppHandler, type InstallAppParams } from './handlers/install-app.handler';
import { AppStateHandler } from './handlers/app-state.handler';
import { AppAccessRequired, UpdateAppHandler, type UpdateAppParams } from './handlers/update-app.handler';
import { UpdateConfigHandler } from './handlers/update-config.handler';
import { BackupAppHandler } from './handlers/backup-app.handler';
import { neverStarted, TasksService } from '../tasks/tasks.service';
import { failureReason, type TaskFailure } from '../tasks/task-failure';
import { AppHeldException, enterAppChange, pause, waitForAppChange, withAppChange } from '@/common/app-changes';
import { enterBackupMutation, backupMaintenanceLeaseHeld, resetOperationActive } from '@/common/backup-maintenance';
import { canonicalJson } from '@/common/values';
import { AppJobService, interrupted, type AppJobContext, type JobEvent } from './services/app-job.service';
import type { AppJobRecord } from './services/app-job.store';
import type { BackOption, CutOffOperation, UpdateChoice } from './commands/settle-app-update';
import type { HandlerResult, RequestOrigin } from './handlers/app-state.handler';
import type { QueueDelivery } from '../queue/pg-queue';

type Delivery = Partial<Pick<QueueDelivery, 'redelivered' | 'begin' | 'checkpoint' | 'saveCheckpoint'>>;

type AppResult = typeof appEventResultSchema.infer;
type UpdateEvent = Extract<AppEvent, { command: 'update' }>;

const refused = (message: string, extra: Omit<AppResult, 'success' | 'message'> = {}): AppResult => ({ success: false, message, ...extra });
const NOT_INSTALLED = 'The install of this app did not finish. Uninstall it, then install it again.';
const INSTALL_UNDONE = 'The install was cut off, so it was undone. Install the app again.';
const UNFINISHED = 'An update or backup of this app is not finished. Open the app to see how it goes on.';
const CHOOSE = ' Choose how to go on.';
const UNDECIDED = `This update did not finish, and Orbis cannot tell which version works.${CHOOSE}`;
const sentence = (text?: string) =>
  failureReason(text)
    ?.slice(0, 500)
    .replace(/[.\s]*$/, '.');
const SETTLED = 'This changed in the meantime. Look at the app again.';
/** An app may be stopped or removed whatever became of its last operation. */
const isEnding = (command: string) => command === 'stop' || command === 'uninstall';
/** A backup takes the place of whatever an update left halfway. */
const isFree = (command: string) => isEnding(command) || command === 'restore';
/** After a start or a failure it can still take a while until a new version is healthy. */
const settleDelays = [15, 30, 60, 120, 300].map((seconds) => seconds * 1000);

type Updatable = { app: { status: string; version: number; ignoredVersion?: number | null }; metadata: { latestVersion: number } };
export const hasAvailableUpdate = ({ app, metadata }: Updatable) =>
  (app.status === 'running' || app.status === 'stopped') &&
  Number(app.version) < Number(metadata.latestVersion) &&
  app.ignoredVersion !== metadata.latestVersion;

/** The installation that an action was meant for. The same app installed again is another one. */
export type AppInstallation = Pick<App, 'id' | 'createdAt'>;
type Asked = RequestOrigin & { appUrn: AppUrn; installation?: AppInstallation };
const originOf = ({ requestId, pairing }: RequestOrigin): RequestOrigin => ({ requestId, pairing });

const restoredApps = (directory: string) => path.join(directory, 'state', 'restored-apps.json');
/** What a restore of this server tells about its apps. */
const readRestoredApps = async (directory = DATA_DIR): Promise<{ ready: boolean; apps: AppUrn[]; requests?: Record<string, string> } | null> =>
  JSON.parse(
    await fs.promises.readFile(restoredApps(directory), 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (isMissing(error)) return 'null';
      throw error;
    }),
  );

@Injectable()
export class AppLifecycleService {
  /** What the user entered for an install that failed. It can hold secrets, so it never leaves this process except to the install form. */
  private readonly failedInstalls = new Map<AppUrn, { requestId: string; form: AppEvent['form'] }>();
  private readonly installers = new Map<AppUrn, { requestId: string; userId?: number }>();
  private readonly publishing = new Set<string>();
  private pairingRefusal: (pairing: string) => Promise<string | undefined> = async () => 'This server cannot check its pairing.';
  private deferred = false;
  private settling = false;
  /** Asked for again while the settling is at work. */
  private unsettled = false;

  constructor(
    private readonly logger: LoggerService,
    private readonly appEventsQueue: AppEventsQueue,
    private readonly commandFactory: AppLifecycleCommandFactory,
    private readonly appRepository: AppsRepository,
    private readonly appsService: AppsService,
    @Inject(APP_ASYNC_MUTEX) private mutex: AsyncMutex,
    private readonly appState: AppStateHandler,
    private readonly installAppHandler: InstallAppHandler,
    private readonly updateConfigHandler: UpdateConfigHandler,
    private readonly updateAppHandler: UpdateAppHandler,
    private readonly backupAppHandler: BackupAppHandler,
    private readonly tasks: TasksService,
    private readonly backups: BackupManager,
    @Inject(DOCKERODE) private readonly docker: Dockerode,
    private readonly jobs: AppJobService,
  ) {
    this.logger.debug('Subscribing to app events...');
    this.appEventsQueue.onEvent((data, reply, delivery) => this.invokeCommand(data, reply, delivery));
  }

  /** Asked right before a request of a paired server begins. An answer says why it must not begin any more. */
  checkPairings(refusal: (pairing: string) => Promise<string | undefined>) {
    this.pairingRefusal = refusal;
  }

  async invokeCommand(
    data: AppEvent,
    deliver: (response: AppResult) => Promise<void>,
    delivery: Delivery = {},
    verifyBeforeExecution?: () => Promise<void>,
  ) {
    await this.tasks.enqueue(data);
    const leave = await waitForAppChange(data.appUrn, data.command).catch(async (error) => {
      await this.tasks.finish(data, false, this.failure(data, failureReason(error instanceof Error ? error.message : undefined)));
      throw error;
    });
    const release = await this.mutex.acquire(data.appUrn);
    let job: AppJobContext | undefined;
    try {
      let result: AppResult;
      try {
        result = await this.runCommand(data, delivery, verifyBeforeExecution, (context) => {
          job = context;
        });
      } catch (error) {
        if (!job) throw error;
        result = interrupted();
      }
      const failure = result.success ? undefined : this.failure(data, result.message);
      if (job)
        result = await this.jobs.finish(data as JobEvent, job, result, failure).catch((error) => {
          // Without space the outcome cannot be recorded, and nobody else would come back to this app.
          void this.keepSettling(settleDelays[0]);
          throw error;
        });
      if ('jobVersion' in data && data.jobVersion === 1 && !result.success && !result.statePreserved && !result.cancelled)
        result = (await this.settleNow(data.appUrn, failure, result.startFailed)) ?? result;
      await deliver(result);
    } finally {
      release();
      await leave();
    }
  }

  private async runCommand(
    data: AppEvent,
    { redelivered = false, begin, checkpoint, saveCheckpoint }: Delivery,
    verifyBeforeExecution: (() => Promise<void>) | undefined,
    onJob: (context: AppJobContext) => void,
  ): Promise<AppResult> {
    const history = await this.tasks.read().then(
      ({ tasks }) => tasks,
      () => [],
    );
    const previous = history.find((task) => task.id === data.requestId);
    const matches = !previous || (previous.appUrn === data.appUrn && previous.action === data.command);
    const fresh = !redelivered && neverStarted(previous);
    // What had already begun is finished in any case.
    const refusal = !redelivered && 'pairing' in data && data.pairing ? await this.pairingRefusal(data.pairing) : undefined;
    if (refusal) return this.withdraw(data, refusal);
    if (await hasPendingDockerAdoption(DATA_DIR, data.appUrn)) {
      return this.refuse(data, 'Finish the pending Docker adoption first.', { operationBlocked: true, statePreserved: true });
    }
    const restore = data.command === 'restore' && !fresh ? { id: data.requestId, replaced: async () => saveCheckpoint?.('replaced') } : undefined;
    // From here on this attempt can change something. Until then another one simply does it.
    await begin?.();
    let job: AppJobContext | undefined;
    let freshJob = false;
    if ('jobVersion' in data && data.jobVersion === 1) {
      if (data.command !== 'backup' && data.command !== 'update') throw new Error('Invalid app operation command.');
      const begun = await this.jobs.begin(data as JobEvent, !fresh);
      if (begun.result) return begun.result;
      job = begun.context;
      if (!job) throw new Error('The app operation worker could not be verified.');
      freshJob = begun.fresh === true;
      onJob(job);
    } else if (await this.isBlocked(data.appUrn, isFree(data.command))) {
      try {
        if (previous && matches && neverStarted(previous)) await this.tasks.finish(data, false, { error: UNFINISHED });
      } catch {
        this.logger.warn('The blocked app action could not be recorded in task history.');
      }
      return refused(UNFINISHED, { statePreserved: true, operationBlocked: true });
    }

    let install: Awaited<ReturnType<InstallAppHandler['claim']>>;
    if (data.command === 'install') {
      if (!matches) return refused('This install request does not match its recorded operation.');
      if (previous?.status === 'cancelled' || previous?.status === 'cancelling') return refused('Download cancelled.', { cancelled: true });
      if (previous?.status === 'succeeded')
        return (
          (await this.reconcileInstall(data, true)) ?? {
            success: true,
            message: 'This install request has already completed.',
            alreadyCompleted: true,
          }
        );
      try {
        // Claiming moves the receipt away, so one that is still there was never worked on.
        install = await this.installAppHandler.claim(data.appUrn, data.requestId, data.form.skipRun === true);
      } catch {
        this.logger.warn('An app install receipt could not be verified. Its files were preserved.');
      }
      if (!install) {
        const undone = await this.installAppHandler.takeBack(data.appUrn, data.requestId, () => this.undoInstall(data), INSTALL_UNDONE, data.form);
        if (undone) {
          this.keepForm(data, refused(INSTALL_UNDONE));
          await this.tasks.finish(data, false, { error: INSTALL_UNDONE });
          return refused(INSTALL_UNDONE, { statePreserved: true });
        }
        const completed = await this.reconcileInstall(data, undone === false);
        if (completed) {
          await this.tasks.finish(data, true);
          return completed;
        }
        await this.tasks.interrupt(data, { error: NOT_INSTALLED });
        return refused(NOT_INSTALLED);
      }
    } else if (data.command !== 'stop' && data.command !== 'uninstall') {
      try {
        await this.installAppHandler.requireNoInstallHold(data.appUrn);
      } catch (error) {
        return this.refuse(data, error instanceof ConflictException ? error.message : 'The app install hold could not be verified.');
      }
    }
    if (data.command === 'generate_env') {
      if (!matches) throw new Error('Settings request identity does not match its task.');
      if (previous?.status === 'succeeded') return { success: true, alreadyCompleted: true, message: 'These settings have already been saved.' };
      if (!fresh) {
        const message = 'This settings request was interrupted. Refresh before saving again.';
        if (previous?.status !== 'failed') await this.tasks.interrupt(data, { error: message });
        return refused(message);
      }
      if (!data.settingsBinding || (await this.backups.hasPendingRestore(data.appUrn))) {
        return this.refuse(data, 'Refresh the app and resolve any unfinished operation before saving its settings.', { statePreserved: true });
      }
    }
    if (data.command === 'update') {
      if (!matches) return refused('This update request does not match its recorded operation.');
      if (previous?.status === 'succeeded') return { success: true, message: 'This update request has already completed.', alreadyCompleted: true };
      if (!freshJob && !fresh) return this.continueUpdate(data, previous?.status === 'failed', !job);
    }
    if (data.command === 'restore' && !matches) throw new Error('Restore request identity does not match its task');
    if ((data.command === 'restore' || data.command === 'reset') && previous?.finishedAt && ['succeeded', 'failed'].includes(previous.status)) {
      await this.recoverInterruptedRestore(data.appUrn, data.command, restore);
      const success = previous.status === 'succeeded';
      return {
        success,
        message: `This ${data.command} request has already ${success ? 'completed.' : 'failed. Review the app before retrying.'}`,
        settled: true,
      };
    }

    await this.tasks.start(data);
    let result: AppResult;
    let replaced = false;
    try {
      if (install) {
        if (await this.backups.hasPendingRestore(data.appUrn))
          throw new Error('An interrupted restore requires recovery before installing this app.');
      } else
        replaced = await this.recoverInterruptedRestore(data.appUrn, data.command, restore).catch((error) => {
          if (!isEnding(data.command)) throw error;
          this.logger.warn(`${data.appUrn} has an unfinished restore that could not be recovered.`, error);
          return false;
        });
      // Inline reset has its own inventory and receipt. Queued removals must finish
      // under the worker's app mutex even when the original caller has gone away.
      let uninstallId: number | undefined;
      if (verifyBeforeExecution) await verifyBeforeExecution();
      else if (data.command === 'uninstall') {
        const current = await this.appRepository.getAppByUrn(data.appUrn);
        if (!current || current.status !== 'uninstalling' || (data.appId !== undefined && data.appId !== current.id))
          throw new ConflictException('The app changed before uninstall.');
        uninstallId = current.id;
      }
      const begun = previous?.startedAt ?? previous?.createdAt ?? '';
      const command = this.commandFactory.createCommand(data, install?.ownership, job, {
        checkpoint,
        saveCheckpoint,
        resumed: !fresh,
        superseded:
          !fresh &&
          ((checkpoint !== undefined && !previous?.startedAt) ||
            history.some(({ id, appUrn, startedAt }) => id !== data.requestId && appUrn === data.appUrn && startedAt && startedAt > begun)),
        replaced,
      });
      result = await command.execute(data.appUrn, install?.form ?? data.form);
      if (result.success && data.command === 'stop') await this.jobs.rememberStopped(data.appUrn);
      if (result.success && data.command === 'restore') await this.endReplaced(data.appUrn);
      if (result.success && uninstallId !== undefined) {
        // Receipts first: without its row nothing could remove them, and the app could not be installed again.
        await this.installAppHandler.forgetRequests(data.appUrn);
        await this.jobs.forgetInterrupted(data.appUrn);
        await this.backups.discardRestore(data.appUrn);
        await this.appRepository.deleteAppById(uninstallId);
      }
    } catch (err) {
      this.logger.error('Error invoking command:', err);
      result = refused(String(err));
    }
    result = await this.withoutSecrets(data, result);
    if (install) {
      if (!result.success && result.statePreserved !== true) {
        if (!result.cancelled) result = (await this.reconcileInstall(data, true)) ?? result;
        if (!result.success && (await this.undoInstall(data))) result = { ...result, statePreserved: true };
      }
      try {
        await install.settle(result);
      } catch (err) {
        this.logger.error('Error settling app install:', err);
        result = refused('The app install outcome could not be recorded. Review the app before retrying.');
      }
    }
    if (data.command === 'update' && !result.success && result.statePreserved !== true) result = (await this.reconcileUpdate(data)) ?? result;
    if (data.command === 'install') this.keepForm(data, result);
    const changes = releasePorts(data.requestId);
    if (result.success && changes.length) await this.tasks.portChanges(data, changes).catch(() => undefined);
    if (install && result.cancelled && result.statePreserved) await this.tasks.cancelled(data);
    else if (!job) await this.tasks.finish(data, result.success, result.success ? undefined : this.failure(data, result.message));
    return result;
  }

  /** The history, the queue reply and the live events all repeat this message, so what is private leaves it here, before any of them. */
  private async withoutSecrets(data: Pick<AppEvent, 'appUrn'> & { form?: AppEvent['form'] }, result: AppResult): Promise<AppResult> {
    if (result.success) return result;
    const settings = await (async () => (await this.appRepository.getAppByUrn(data.appUrn))?.config)().catch(() => undefined);
    return { ...result, message: failureReason(result.message, data.form ?? {}, settings ?? {}) ?? 'The app operation failed.' };
  }

  private failure({ appUrn }: Pick<AppEvent, 'appUrn'>, error?: string): TaskFailure {
    try {
      return { error, log: this.commandFactory.takeFailureLog(appUrn) };
    } catch {
      return { error };
    }
  }

  private async refuse(data: AppEvent, message: string, extra?: Omit<AppResult, 'success' | 'message'>) {
    await this.tasks.finish(data, false, this.failure(data, message));
    return refused(message, extra);
  }

  /** Gives back what the request had reserved. */
  private async withdraw(data: AppEvent, message: string): Promise<AppResult> {
    const extra: Omit<AppResult, 'success' | 'message'> = { statePreserved: true };
    if (data.command === 'install') await this.installAppHandler.giveBack(data.appUrn, data.requestId, message);
    if (!('jobVersion' in data && data.jobVersion === 1)) return this.refuse(data, message, extra);
    await this.jobs.abandon(data as JobEvent, message);
    return refused(message, extra);
  }

  private keepForm({ appUrn, requestId, form }: AppEvent, { success, cancelled }: AppResult) {
    this.failedInstalls.delete(appUrn);
    if (success || cancelled) return;
    const entered = Object.entries(form).filter(([name]) => !['skipRun', 'skipPull', 'skipEnv'].includes(name));
    this.failedInstalls.set(appUrn, { requestId, form: Object.fromEntries(entered) });
    const oldest = this.failedInstalls.size > 20 && this.failedInstalls.keys().next().value;
    if (oldest) this.failedInstalls.delete(oldest);
  }

  /** Only for whoever entered it. Nothing after a restart of Orbis: the install form then opens as it does the first time. */
  failedInstallForm(appUrn: AppUrn, requestId: string, userId: number) {
    const failed = this.failedInstalls.get(appUrn);
    const installer = this.installers.get(appUrn);
    return failed?.requestId === requestId && installer?.requestId === requestId && installer.userId === userId ? failed.form : null;
  }

  private async isBlocked(appUrn: AppUrn, ending: boolean) {
    try {
      return await this.jobs.hasUnsettledJob(appUrn, ending);
    } catch {
      this.logger.warn('The current app operation could not be verified. The queued action was preserved without execution.');
      return true;
    }
  }

  private async continueUpdate(data: UpdateEvent, failed: boolean, recordTask: boolean): Promise<AppResult> {
    if (failed) {
      const committed = await this.reconcileUpdate(data);
      if (committed) await this.tasks.finish(data, true);
      return committed ?? refused('This update request has already failed. Review the app before retrying.');
    }
    let resumed: AppResult;
    try {
      // A competing restore must never be promoted as a side effect of update redelivery.
      if (await this.backups.hasPendingRestore(data.appUrn)) throw new Error('Restore recovery is pending.');
      await this.tasks.start(data);
      resumed = await this.commandFactory.resumeUpdate(data);
      if (!resumed) throw new Error('The saved update could not be verified.');
      resumed = await this.withoutSecrets(data, resumed);
    } catch {
      resumed = refused('The update was cut off, and Orbis could not continue it.');
    }
    if (recordTask) {
      const failure = resumed.success ? undefined : this.failure(data, resumed.message);
      if (resumed.success || resumed.statePreserved === true) await this.tasks.finish(data, resumed.success, failure);
      else await this.tasks.interrupt(data, failure);
    }
    return resumed;
  }

  private reconcileInstall(data: Pick<AppEvent, 'appUrn' | 'requestId' | 'form'>, verifyOnly = false) {
    return this.committed(() => this.commandFactory.reconcileInstall(data, verifyOnly));
  }

  private async undoInstall(data: Pick<AppEvent, 'appUrn' | 'requestId'>) {
    try {
      if (await this.backups.hasPendingRestore(data.appUrn)) return false;
      return (await this.commandFactory.undoInstall(data)) === true;
    } catch (error) {
      this.logger.warn(`The failed install of ${data.appUrn} could not be undone. It can still be uninstalled.`, error);
      return false;
    }
  }

  private reconcileUpdate(data: UpdateEvent) {
    return this.committed(async () => {
      if (!(await this.backups.hasPendingRestore(data.appUrn))) return this.commandFactory.reconcileUpdate(data);
    });
  }

  private async committed(reconcile: () => Promise<AppResult | undefined>) {
    try {
      const result = await reconcile();
      return result?.success && result.alreadyCompleted ? result : undefined;
    } catch {
      return;
    }
  }

  /** Says whether this restore had already replaced the app when it was interrupted. */
  private async recoverInterruptedRestore(appUrn: AppUrn, command?: string, restore?: RestoreRequest) {
    const finished = await this.backups.finishRestore(appUrn, restore);
    if (!(await this.backups.hasPendingRestore(appUrn))) return finished;
    const containers = await this.docker.listContainers({
      all: true,
      filters: { label: [`com.docker.compose.project=${appUrn.replace(':', '_')}`] },
    });
    for (const info of containers) {
      const container = this.docker.getContainer(info.Id);
      const inspect = () =>
        container.inspect().catch((error: unknown) => {
          if ((error as { statusCode?: number } | null)?.statusCode === 404) return null;
          throw error;
        });
      const state = await inspect();
      if (state && (state.State.Running || state.State.Restarting || state.State.Paused)) {
        if (state.State.Paused) await container.unpause();
        await container.stop({ t: 30 }).catch((error: unknown) => {
          if ((error as { statusCode?: number } | null)?.statusCode !== 304) throw error;
        });
        const stopped = await inspect();
        if (stopped && (stopped.State.Running || stopped.State.Restarting || stopped.State.Paused))
          throw new Error('App containers must be stopped before restore recovery');
      }
    }
    if (await this.backups.getRuntipiRecovery(appUrn))
      for (const { Id } of await this.docker.listContainers({
        all: true,
        filters: { label: [`com.docker.compose.project=${getMigrationProjectName(appUrn)}`] },
      }))
        await this.docker
          .getContainer(Id)
          .remove({ force: true })
          .catch((error: { statusCode?: number }) => {
            if (error.statusCode !== 404) throw error;
          });
    const replaced = await this.backups.recoverRestore(appUrn, command === 'restore' || command === 'uninstall', restore);
    this.logger.info(`Recovered interrupted restore for ${appUrn}; app remains stopped`);
    return replaced;
  }

  /** Commands that were still waiting when Orbis ended begin now. What the queue lost meanwhile is given back. Returns the apps that a command still waits for. */
  async resumeUnfinished() {
    if ((await readRestoredApps())?.ready === false) {
      this.deferred = true;
      return;
    }
    try {
      const queued = await this.appEventsQueue.unfinishedRequests();
      await this.jobs.release(queued);
      await this.tasks.settleInherited(queued);
      await this.installAppHandler.settleUnclaimed(queued);
      await this.installAppHandler.settleSpent(queued, async (appUrn, requestId) => {
        const event = { appUrn, requestId, command: 'install' as const };
        if (await this.installAppHandler.takeBack(appUrn, requestId, () => this.undoInstall(event), INSTALL_UNDONE))
          await this.tasks.finish(event, false, { error: INSTALL_UNDONE });
      });
      // A restore that is still queued needs its journal to tell how far it got.
      const waiting = (await this.tasks.read()).tasks.filter(({ id }) => queued.has(id));
      const resumed = new Set(waiting.filter(({ action }) => action === 'restore').map(({ appUrn }) => appUrn));
      for (const appUrn of await this.backups.getPendingRestores()) if (!resumed.has(appUrn)) await this.recoverApp(appUrn, enterAppChange);
      if (waiting.length === queued.size) return new Set(waiting.map(({ appUrn }) => appUrn));
    } catch (error) {
      this.logger.error('Unfinished app work could not be resumed. Each app is checked again before its next change.', error);
    } finally {
      this.appEventsQueue.start();
    }
  }

  /** What a restore of this server or a takeover from Runtipi left to do for the apps. Nothing else waits for it. */
  async finishAppsAfterStart() {
    if (this.deferred) {
      while ((await readRestoredApps())?.ready === false) await pause(2000);
      await this.resumeUnfinished();
    }
    const report = (error: unknown) => this.logger.error('Unfinished app work could not be resumed.', error);
    if (process.env.ORBIS_HOST_SOCKET && !this.dnsTimer) this.watchDns();
    await Promise.all([this.startRestoredApps().catch(report), this.finishRuntipiRestores().catch(report), this.keepSettling()]);
  }

  /** Until every app is free again, or waits for a choice of the user that can still become unnecessary. */
  private async keepSettling(wait = 0) {
    this.unsettled = true;
    if (this.settling) return;
    this.settling = true;
    try {
      await pause(wait);
      for (let attempt = 0; this.unsettled; attempt++) {
        this.unsettled = false;
        if (await this.settleApps().catch(() => true)) this.unsettled = true;
        if (this.unsettled) await pause(settleDelays[attempt] ?? 300_000);
      }
    } finally {
      this.settling = false;
    }
  }

  /** Says whether an app is left that could not be settled. */
  private async settleApps() {
    // Until a restore of this server is final, the previous Orbis can still come back to these files.
    if ((await readRestoredApps())?.ready === false) return true;
    let left = false;
    for (const { appName, appStoreSlug } of await this.appRepository.getApps()) {
      const appUrn = createAppUrn(appName, appStoreSlug);
      try {
        const found = await this.findCutOff(appUrn);
        if (!found) continue;
        // What the queue still has is continued by its worker.
        const requestId = await found.operation.requestId();
        left = true;
        if (requestId && (await this.appEventsQueue.unfinishedRequests()).has(requestId)) continue;
        const leave = await enterAppChange(appUrn, 'update');
        const release = await this.mutex.acquire(appUrn);
        try {
          await this.settleCutOff(appUrn);
        } finally {
          release();
          await leave();
        }
      } catch (error) {
        this.logger.warn(`The unfinished operation of ${appUrn} could not be settled yet.`, error);
        left = true;
      }
    }
    return left;
  }

  /** What an update or backup left half done, once nobody works on it any more. */
  private async findCutOff(appUrn: AppUrn) {
    const began = await this.jobs.cutOff(appUrn).catch(() => undefined);
    if (began === null && (await this.jobs.hasUnsettledJob(appUrn))) return;
    const operation = this.commandFactory.cutOff(appUrn, began ?? null);
    if (began === null) {
      if (!(await operation.isUpdate())) return;
      const held = await this.installAppHandler.requireNoInstallHold(appUrn).then(
        () => false,
        () => true,
      );
      if (held) return;
    }
    return { began, operation };
  }

  private async settleNow(appUrn: AppUrn, failure: TaskFailure = {}, startFailed = false) {
    const settled = await this.settleCutOff(appUrn, { failure, startFailed }).catch((error) => {
      this.logger.error(`The unfinished operation of ${appUrn} could not be settled.`, error);
      return undefined;
    });
    if (!settled) void this.keepSettling(settleDelays[0]);
    return settled;
  }

  /** The caller holds the app. Without an outcome only the user can decide, and the app then shows what they can choose. */
  private async settleCutOff(
    appUrn: AppUrn,
    {
      failure,
      startFailed,
      decided,
    }: { failure?: TaskFailure; startFailed?: boolean; decided?: { choice: UpdateChoice; back?: BackOption | null } } = {},
  ): Promise<AppResult | undefined> {
    const found = await this.findCutOff(appUrn);
    if (!found) return;
    const { began, operation } = found;
    await this.recoverInterruptedRestore(appUrn, undefined, await operation.restoreRequest());
    let reason = sentence(began?.reason ?? failure?.error);
    let outcome = decided
      ? await operation.choose(decided.choice, decided.back, reason)
      : began === undefined && !(await operation.isUpdate())
        ? { success: false, message: '', updateStatus: await operation.status() }
        : await operation.settle(reason);
    // Only for a start that failed just now. Later, the app may have been in use with the new version.
    if (!outcome && startFailed && began) {
      const returned = await this.goBack(began, operation, reason);
      if (typeof returned === 'string') reason = reason ? `${reason} ${returned}` : returned;
      else outcome = returned;
    }
    if (began === undefined && outcome) await this.jobs.setAside(appUrn);
    if (!outcome) {
      if (began) await this.jobs.hold(began, { error: reason ? reason + CHOOSE : UNDECIDED, log: failure?.log }, reason);
      await this.appState.show(appUrn, await operation.status());
      return;
    }
    const settled = await this.withoutSecrets({ appUrn }, outcome);
    await this.appState.show(appUrn, outcome.updateStatus);
    if (began) await this.jobs.settle(began, settled.success, { error: settled.success ? reason : settled.message, log: failure?.log });
    return settled;
  }

  /** A backup took the place of what an update had left halfway. */
  private async endReplaced(appUrn: AppUrn) {
    const began = await this.jobs.cutOff(appUrn).catch(() => undefined);
    if (began) await this.jobs.settle(began, false, { error: 'A backup was restored, so this is over.' });
    else if (began === undefined) await this.jobs.setAside(appUrn);
  }

  /** The outcome, or why it could not go back. */
  private async goBack(began: AppJobRecord, operation: CutOffOperation, reason?: string) {
    return operation.returnByItself(reason).catch((error) => this.failedChoice(began.appUrn, error));
  }

  private async failedChoice(appUrn: AppUrn, error: unknown) {
    const { message } = await this.withoutSecrets({ appUrn }, refused(error instanceof Error ? error.message : String(error)));
    return sentence(message);
  }

  private async findUndecided(appUrn: AppUrn) {
    const app = await this.appRepository.getAppByUrn(appUrn);
    if (app?.status !== 'running' && app?.status !== 'stopped') return;
    if ((await readRestoredApps())?.ready === false) return;
    const found = await this.findCutOff(appUrn);
    if (!found || (found.began && (found.began.command !== 'update' || found.began.state !== 'interrupted'))) return;
    const id = await found.operation.requestId();
    if (id && (await this.isUnfinished(id))) return;
    if (await found.operation.isUpdate()) return found;
  }

  /** What the user can choose for an update that Orbis could not settle by itself. */
  async unfinishedUpdate(appUrn: AppUrn) {
    const release = await this.mutex.acquire(appUrn);
    try {
      const found = await this.findUndecided(appUrn);
      if (!found) return null;
      const requestId = await found.operation.requestId();
      const { back, keep } = await found.operation.options();
      const error = found.began?.reason;
      return {
        requestId: requestId ?? null,
        ...(error && { error }),
        back,
        keep,
      };
    } finally {
      release();
    }
  }

  /** Answers once the choice is accepted. Its task tells how it goes on. `back` is what the user was told about going back. */
  async finishUpdate(appUrn: AppUrn, { choice, requestId, back }: { choice: UpdateChoice; requestId: string | null; back?: BackOption | null }) {
    const work = async () => {
      const release = await this.mutex.acquire(appUrn);
      try {
        const found = await this.findUndecided(appUrn);
        if (!found || !requestId || (await found.operation.requestId()) !== requestId) throw new ConflictException(SETTLED);
        const options = await found.operation.options();
        if (choice === 'back' ? !back || canonicalJson(options.back) !== canonicalJson(back) : !options.keep) throw new ConflictException(SETTLED);
        const task = { requestId, appUrn, command: 'update' as const };
        return { requestId: task.requestId, finished: this.carryOut(task, { choice, back }, found.began).finally(release) };
      } catch (error) {
        release();
        throw error;
      }
    };
    return this.accepted(await withAppChange(appUrn, work, 'update'));
  }

  private async carryOut(
    task: { requestId: string; appUrn: AppUrn; command: 'update' },
    decided: { choice: UpdateChoice; back?: BackOption | null },
    began?: AppJobRecord | null,
  ) {
    const { appUrn } = task;
    await this.appState.show(appUrn, 'updating');
    await this.tasks.start(task);
    await this.tasks.progress(task, 'recovering');
    try {
      const settled = await this.settleCutOff(appUrn, { decided });
      if (!began) await this.tasks.finish(task, settled?.success === true, { error: settled?.message ?? SETTLED });
    } catch (error) {
      const reason = [began?.reason, await this.failedChoice(appUrn, error)].filter(Boolean).join(' ');
      const failure = { error: reason ? reason + CHOOSE : UNDECIDED };
      if (began) await this.jobs.hold(began, failure, failureReason(reason));
      else await this.tasks.interrupt(task, failure);
      void this.keepSettling(settleDelays[0]);
      await this.appState.show(appUrn, await this.commandFactory.cutOff(appUrn, null).status());
    }
  }

  private async finishRuntipiRestores() {
    await this.backups.removeRuntipiLeftovers();
    for (const { urn } of await this.backups.getRuntipiRecoveries()) {
      const task = { requestId: randomUUID(), appUrn: urn as AppUrn, command: 'restore' as const };
      await this.tasks.start(task);
      const failed = await this.recoverApp(task.appUrn, waitForAppChange);
      await this.tasks.finish(task, !failed, { error: failureReason(failed) });
    }
  }

  /** An app that cannot be recovered stays held with the reason, without keeping the others from starting. Returns that reason. */
  private async recoverApp(appUrn: AppUrn, enter: typeof enterAppChange) {
    try {
      const leave = await enter(appUrn, 'restore');
      const release = await this.mutex.acquire(appUrn);
      try {
        await this.recoverInterruptedRestore(appUrn, undefined, await this.commandFactory.cutOff(appUrn, null)?.restoreRequest());
        return;
      } finally {
        release();
        await leave();
      }
    } catch (error) {
      this.logger.error(`An interrupted restore of ${appUrn} could not be recovered.`, error);
      return String(error);
    }
  }

  private async admitAppRequest(
    { appUrn, installation }: Asked,
    command: string,
    request: () => Promise<HandlerResult>,
    allowInstallRecovery = false,
  ): Promise<Pick<HandlerResult, 'requestId'>> {
    const checked = async () => {
      if (installation) await this.requireInstallation(appUrn, installation);
      return request();
    };
    return this.accepted(await this.admit(appUrn, command, checked, allowInstallRecovery));
  }

  private async requireInstallation(appUrn: AppUrn, { id, createdAt }: AppInstallation) {
    const app = await this.appRepository.getAppByUrn(appUrn);
    if (app?.id !== id || app.createdAt !== createdAt)
      throw new ConflictException('This app was removed or installed again in the meantime, so nothing was changed. Look at it again first.');
  }

  private accepted({ requestId, finished }: HandlerResult) {
    this.publishing.add(requestId);
    const settled = () => void this.publishing.delete(requestId);
    void Promise.resolve(finished).then(settled, settled);
    return { requestId };
  }

  private admit<T extends Pick<HandlerResult, 'finished'>>(appUrn: AppUrn, command: string, request: () => Promise<T>, allowInstallRecovery = false) {
    return withAppChange(appUrn, () => this.whileIdle(appUrn, request, allowInstallRecovery, isFree(command)), command);
  }

  private async whileIdle<T>(appUrn: AppUrn, request: () => Promise<T>, allowInstallRecovery: boolean, ending: boolean) {
    if (await this.jobs.hasUnsettledJob(appUrn, ending)) throw new ConflictException(UNFINISHED);
    if (!allowInstallRecovery && this.mutex.resourceLocks.has(appUrn)) await this.installAppHandler.requireNoInstallHold(appUrn);
    const release = await this.mutex.acquire(appUrn);
    try {
      if (await this.jobs.hasUnsettledJob(appUrn, ending)) throw new ConflictException(UNFINISHED);
      if (await hasPendingDockerAdoption(DATA_DIR, appUrn)) throw new ConflictException('Finish the pending Docker adoption first.');
      if (!allowInstallRecovery) await this.installAppHandler.requireNoInstallHold(appUrn);
      return await request();
    } finally {
      release();
    }
  }

  /** Whether this request still waits for its worker or its outcome. */
  async isUnfinished(requestId: string) {
    return this.publishing.has(requestId) || (await this.appEventsQueue.unfinishedRequests()).has(requestId);
  }

  private dnsTimer?: ReturnType<typeof setTimeout>;
  onModuleDestroy() {
    clearTimeout(this.dnsTimer);
    this.dnsTimer = undefined;
  }
  private watchDns() {
    this.dnsTimer = setTimeout(async () => {
      try {
        const rows = await this.docker.listContainers({ all: true, filters: { label: [dnsLabel, 'runtipi.managed=true'] } });
        const sample = rows.length ? await listeners() : undefined;
        if (!sample?.addresses.length) return;
        for (const row of rows) {
          const appUrn = validateAppUrn(row.Labels['runtipi.appurn'] ?? '');
          if (row.Labels['com.docker.compose.project'] !== appUrn.replace(':', '_')) continue;
          const changed = row.Labels[dnsLabel] !== sample.addresses.join(',');
          if (
            row.State === 'running'
              ? !changed
              : !/cannot assign requested address|address not available/i.test((await this.docker.getContainer(row.Id).inspect()).State.Error)
          )
            continue;
          if (sample.listeners.some((l) => l.port === 53 && !own(appUrn, l) && ['', '::', '0.0.0.0', ...sample.addresses].includes(l.address)))
            continue;
          this.accepted(
            await this.admit(appUrn, 'start', async () => {
              const app = await this.appRepository.getAppByUrn(appUrn);
              if (
                !app ||
                app.pendingRestart ||
                !['running', 'stopped'].includes(app.status) ||
                !(await this.docker.getContainer(row.Id).inspect()).Id
              )
                throw new Error('The DNS app changed.');
              return this.appState.start(appUrn, { skipPull: true });
            }),
          );
        }
      } catch (error) {
        this.logger.debug(`Could not refresh DNS addresses: ${error}`);
      } finally {
        if (this.dnsTimer) this.watchDns();
      }
    }, 20000);
    this.dnsTimer.unref();
  }

  async startApp(params: Asked & { skipPull?: boolean }) {
    const { appUrn, skipPull } = params;
    return this.admitAppRequest(params, 'start', () => this.appState.start(appUrn, { skipPull, ...originOf(params) }));
  }

  async installApp(params: InstallAppParams & { appUrn: AppUrn; userId?: number }) {
    const { appUrn, userId, ...rest } = params;
    const accepted = this.accepted(await withAppChange(appUrn, () => this.installAppHandler.execute(appUrn, rest), 'install'));
    this.installers.set(appUrn, { requestId: accepted.requestId, userId });
    return accepted;
  }

  public async stopApp(params: Asked) {
    return this.admitAppRequest(params, 'stop', () => this.appState.stop(params.appUrn, originOf(params)), true);
  }

  public async restartApp(params: Asked & { skipPull?: boolean }) {
    return this.admitAppRequest(params, 'restart', () => this.appState.restart(params.appUrn, params.skipPull, originOf(params)));
  }

  public async uninstallApp(params: Asked & { removeBackups: boolean }) {
    const { appUrn, removeBackups } = params;
    return this.admitAppRequest(params, 'uninstall', () => this.appState.uninstall(appUrn, removeBackups, originOf(params)), true);
  }

  /** Only installed Orbis rows can enter a reset. Never discover targets by enumerating Docker or storage. */
  async resetInventory() {
    const apps = await this.appRepository.getApps();
    const targets = [];
    for (const app of apps) {
      const urn = validateAppUrn(createAppUrn(app.appName, app.appStoreSlug));
      if (
        !['running', 'stopped'].includes(app.status) ||
        this.mutex.resourceLocks.has(urn) ||
        (await this.jobs.hasUnsettledJob(urn)) ||
        (await this.backups.hasPendingOrbisRestore(urn)) ||
        (await hasPendingDockerAdoption(DATA_DIR, urn))
      )
        throw new ConflictException('Finish pending app operations before erasing data.');
      await this.installAppHandler.resetReceipt(urn, app);
      targets.push({ id: app.id, urn });
    }
    return targets;
  }

  async eraseResetApps(targets: { id: number; urn: string }[]) {
    if (!backupMaintenanceLeaseHeld() || !resetOperationActive()) throw new Error('Reset maintenance is not active.');
    const remaining = await this.resetInventory();
    const approved = new Map(targets.map(({ id, urn }) => [id, urn]));
    if (remaining.some((app) => approved.get(app.id) !== app.urn)) throw new ConflictException('Installed apps changed. Review this reset again.');
    for (const { id, urn } of remaining) {
      // Execute the normal guarded uninstall inline while the reset owns maintenance.
      // A queued job could outlive the authority to erase this particular installation.
      let removed = false;
      let receipt: Awaited<ReturnType<InstallAppHandler['resetReceipt']>>;
      await this.invokeCommand(
        { command: 'uninstall', appUrn: urn, requestId: crypto.randomUUID(), form: {}, removeBackups: false },
        async (result) => {
          if (!result.success) return;
          await receipt?.retire();
          await this.appRepository.deleteAppById(id);
          removed = true;
        },
        {},
        async () => {
          // Revalidate after acquiring the app mutex, even if another request held it during admission.
          const current = await this.appRepository.getAppByUrn(urn);
          if (!current || current.id !== id) throw new ConflictException('The app changed during reset.');
          receipt = await this.installAppHandler.resetReceipt(urn, current);
          await this.commandFactory.discardResetAppUpdate(urn);
        },
      );
      if (!removed) throw new Error('App removal failed. Review this reset again.');
    }
    if ((await this.appRepository.getApps()).length) throw new Error('App removal is incomplete.');
  }

  public async resetApp(params: Asked) {
    return this.admitAppRequest(params, 'reset', () => this.appState.reset(params.appUrn));
  }

  public async updateAppSettings(params: { appUrn: AppUrn; form: unknown; loaded?: string; installation?: AppInstallation }) {
    if (this.mutex.resourceLocks.has(params.appUrn)) throw new ConflictException('Wait for the current app operation to finish.');
    const pending = await this.admit(params.appUrn, 'generate_env', async () => {
      if (params.installation) await this.requireInstallation(params.appUrn, params.installation);
      if (await this.backups.hasPendingRestore(params.appUrn))
        throw new ConflictException('Review the unfinished app operation before changing its settings.');
      return this.updateConfigHandler.prepare(params.appUrn, { form: params.form, loaded: params.loaded });
    });
    // Publication is admitted under the app lock; waiting for its worker must happen after release.
    const { requestId } = await pending.complete();
    return { requestId };
  }

  public async deleteAppBackup(params: { appUrn: AppUrn; filename: string }) {
    const leave = enterBackupMutation();
    if (!leave) throw new ConflictException('A full backup or app recovery is in progress. Retry when it finishes.');
    let release: (() => void) | undefined;
    try {
      if (this.mutex.resourceLocks.has(params.appUrn)) throw new ConflictException('Wait for the current app operation to finish.');
      release = await this.mutex.acquire(params.appUrn);
      await this.installAppHandler.requireNoInstallHold(params.appUrn);
      if ((await this.jobs.hasUnsettledJob(params.appUrn)) || (await this.backups.hasPendingRestore(params.appUrn)))
        throw new ConflictException('Review the unfinished app operation before deleting its backups.');
      await withAppChange(params.appUrn, () => this.backups.deleteBackup(params.appUrn, params.filename), 'backup');
    } finally {
      release?.();
      leave();
    }
  }

  public async updateApp(params: Asked & Pick<UpdateAppParams, 'performBackup' | 'expected' | 'accessConfirmation'>) {
    const { appUrn, performBackup, expected } = params;
    return this.admitAppRequest(params, 'update', () =>
      this.updateAppHandler.execute(appUrn, {
        performBackup,
        expected,
        ...(params.accessConfirmation !== undefined && { accessConfirmation: params.accessConfirmation }),
        ...originOf(params),
      }),
    );
  }

  public async backupApp(params: { appUrn: AppUrn }) {
    return this.admitAppRequest(params, 'backup', () => this.backupAppHandler.execute(params.appUrn));
  }

  public async restoreApp(params: Asked & { filename: string }) {
    return this.admitAppRequest(params, 'restore', () => this.appState.restore(params.appUrn, params.filename));
  }

  async getAppsWithAvailableUpdates() {
    return (await this.appsService.getInstalledApps()).filter(hasAvailableUpdate);
  }

  /** One app that cannot be changed does not keep the others from it. Only when a backup holds all of them, that is the answer. */
  private async forEach(apps: AppUrn[], operation: (appUrn: AppUrn) => Promise<unknown>) {
    let held: unknown;
    for (const appUrn of apps) {
      try {
        await operation(appUrn);
        held = null;
      } catch (error) {
        if (held !== null && error instanceof AppHeldException) held = error;
        this.logger.warn(`A bulk app action failed for ${appUrn}. Review its app task before retrying.`, error);
      }
    }
    if (held) throw held;
  }

  async updateAllApps() {
    const apps = (await this.getAppsWithAvailableUpdates()).map(({ app }) => createAppUrn(app.appName, app.appStoreSlug));
    const skipped: string[] = [];
    await this.forEach(apps, async (appUrn) => {
      try {
        await this.updateApp({ appUrn, performBackup: true });
      } catch (error) {
        if (!(error instanceof AppAccessRequired)) throw error;
        skipped.push(`${appUrn}: ${error.message}`);
      }
    });
    return { skipped };
  }

  private async forApps(status: 'running' | 'stopped', operation: (appUrn: AppUrn) => Promise<unknown>) {
    const release = enterBackupMutation();
    if (!release) throw new ConflictException('A full backup or app recovery is in progress. Retry when it finishes.');
    try {
      const apps = (await this.appRepository.getApps()).filter((app) => app.status === status);
      await this.forEach(
        apps.map((app) => createAppUrn(app.appName, app.appStoreSlug)),
        operation,
      );
    } finally {
      release();
    }
  }

  /** A restore leaves the list of apps that ran when the backup was made. Each one leaves it when the outcome of its start is known. */
  async startRestoredApps(directory = DATA_DIR) {
    const file = restoredApps(directory);
    let wanted = await readRestoredApps(directory);
    // Until the restore is final this Core can still be replaced by the previous one.
    while (wanted && wanted.ready !== true) {
      await pause(2000);
      wanted = await readRestoredApps(directory);
    }
    if (!wanted) return;
    const requests = new Map(wanted.apps.map((appUrn) => [appUrn, wanted.requests?.[appUrn] ?? randomUUID()]));
    let saved: Promise<void> = Promise.resolve();
    const save = () => {
      saved = saved.then(async () => {
        if (!requests.size) return fs.promises.rm(file, { force: true });
        const body = JSON.stringify({ ready: true, apps: [...requests.keys()], requests: Object.fromEntries(requests) });
        await fs.promises.writeFile(`${file}.tmp`, body, { mode: 0o600 });
        await fs.promises.rename(`${file}.tmp`, file);
      });
      return saved;
    };
    await save();
    await Promise.all(
      [...requests].map(async ([appUrn, requestId]) => {
        await this.startUntilSettled(appUrn, requestId);
        requests.delete(appUrn);
        await save();
      }),
    );
  }

  private async startUntilSettled(appUrn: AppUrn, requestId: string) {
    for (let attempt = 0; ; attempt++) {
      const task = (await this.tasks.read()).tasks.find(({ id }) => id === requestId);
      if (task && ['succeeded', 'failed', 'cancelled'].includes(task.status)) return;
      if (attempt) await pause(Math.min(attempt * 5000, 300_000));
      try {
        if ((await this.appEventsQueue.unfinishedRequests()).has(requestId)) continue;
        const { finished } = await this.admit(appUrn, 'start', () => this.appState.start(appUrn, { requestId }));
        await finished;
      } catch (error) {
        if (error instanceof HttpException && error.getStatus() === HttpStatus.NOT_FOUND) {
          await this.tasks.finish({ appUrn, requestId, command: 'start' }, false, {
            error: `Orbis could not find ${appUrn} after restoring. Check its app store and disk.`,
          });
          return;
        }
        if (!attempt) this.logger.warn(`${appUrn} could not be started after the restore yet.`, error);
      }
    }
  }

  startAllApps() {
    return this.forApps('stopped', (appUrn) => this.startApp({ appUrn, skipPull: true }));
  }
  stopAllApps() {
    return this.forApps('running', (appUrn) => this.stopApp({ appUrn }));
  }
  backupAllApps() {
    return this.forApps('running', (appUrn) => this.backupApp({ appUrn }));
  }
  restartAllApps() {
    return this.forApps('running', (appUrn) => this.restartApp({ appUrn }));
  }
}
