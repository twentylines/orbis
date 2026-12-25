import fs from 'node:fs/promises';
import path from 'node:path';
import type { ModuleRef } from '@nestjs/core';
import type { AppUrn } from '@runtipi/common/types';
import type Dockerode from 'dockerode';
import { absent } from '@/common/read-private-file';
import { ArchiveService } from '@/core/archive/archive.service';
import { ConfigurationService } from '@/core/config/configuration.service';
import { LoggerService } from '@/core/logger/logger.service';
import { AppFilesManager } from '../../apps/app-files-manager';
import type { AppUpdateSettings } from '../../apps/app-update-settings';
import { AppsRepository } from '../../apps/apps.repository';
import { AppMigrationJournal } from '../../backups/app-migration-journal';
import { BackupManager } from '../../backups/backup.manager';
import { appContainers, appResourceFilters, stopAppContainers } from '../../docker/app-containers';
import { placeUpdateFiles, readUpdateBackup, removeAppImagePins } from '../../docker/app-image-pins';
import { type AppUpdateContext, AppUpdateStage, type AppUpdateStageState } from '../../docker/app-update-stage';
import { AppUpdateMigrations } from '../../docker/app-update-migrations';
import { DockerService } from '../../docker/docker.service';
import type { AppJobRecord } from '../services/app-job.store';
import { currentContainers, originalStopped, targetFailed, verifyAppUpdateRuntime } from './app-update-runtime';
import { StartAppCommand } from './power-app-commands';
import { rollbackMigratingAppUpdate } from './rollback-app-update';

export type UpdateChoice = 'back' | 'keep';
/** What became of an operation that nobody worked on any more. */
export type SettledOperation = { success: boolean; message: string; updateStatus: 'running' | 'stopped'; statePreserved?: true };
type Began = Pick<AppJobRecord, 'requestId' | 'command' | 'appVersion' | 'previousStatus'> | null;

const converts = (context: AppUpdateContext) => context.targetMigrationIds.some((id) => !context.previousLedger.migrationIds.includes(id));

/** Ends an update or backup that no worker can continue. Every step can be repeated, so a cut in here only means that it is done again. */
export class CutOffOperation {
  private readonly service: DockerService;
  private readonly repository: AppsRepository;
  private readonly files: AppFilesManager;
  private readonly backups: BackupManager;

  constructor(
    private readonly moduleRef: ModuleRef,
    private readonly docker: Dockerode,
    private readonly appUrn: AppUrn,
    private readonly began: Began,
  ) {
    this.service = moduleRef.get(DockerService, { strict: false });
    this.repository = moduleRef.get(AppsRepository, { strict: false });
    this.files = moduleRef.get(AppFilesManager, { strict: false });
    this.backups = moduleRef.get(BackupManager, { strict: false });
  }

  /** Nothing when only the user can decide. `reason` says why the update failed. */
  async settle(reason?: string): Promise<SettledOperation | undefined> {
    if (this.began?.command === 'backup') return this.endBackup(reason);
    if (!(await this.isGuarded())) return this.ended(reason);
    const state = await this.read();
    if (!state) return;
    const live = await fs.lstat(state.metadata).catch(absent);
    // A restore took the place of both versions, and only the notes about the update are left.
    if (live && ![state.originalIdentity, state.targetIdentity].some((one) => one?.dev === live.dev && one.ino === live.ino)) {
      await this.service.discardFailedAppUpdate(this.appUrn);
      return this.ended(reason);
    }
    const choice = await this.decide(state).catch(() => undefined);
    if (choice === 'keep') return this.keep();
    if (choice === 'back') {
      const wanted = await this.wanted();
      await this.placeFiles('back');
      await this.service.discardFailedAppUpdate(this.appUrn);
      return this.wentBack(await this.bringUp(wanted), reason);
    }
  }

  async choose(choice: UpdateChoice, reason?: string): Promise<SettledOperation> {
    if (choice === 'keep') return this.keep();
    const options = await this.options();
    if (!options.back) throw new Error('This app cannot go back to the version before: there is no backup from before the update.');
    const wanted = await this.wanted();
    await stopAppContainers(this.docker, this.appUrn);
    const backup = options.back.backup;
    if (backup) {
      try {
        // What this backup says about the app has to fit what is in it.
        await this.useInstalledVersion();
        await this.backups.backupApp(this.appUrn);
      } catch (error) {
        await this.bringUp(wanted);
        throw new Error(`The app as it is now could not be saved, so nothing was changed: ${error instanceof Error ? error.message : String(error)}`);
      }
      try {
        await this.backups.restoreApp(this.appUrn, backup);
      } catch (error) {
        // Started only if the restore left nothing half replaced.
        await this.backups.recoverRestore(this.appUrn).then(
          () => this.bringUp(wanted),
          () => undefined,
        );
        throw new Error(
          `The version before could not be put back, so the app was left as it was: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    } else {
      await this.placeFiles('back');
      await this.useInstalledVersion();
    }
    await this.service.discardFailedAppUpdate(this.appUrn);
    return this.wentBack(await this.bringUp(wanted, true), reason, backup !== null);
  }

  /** Whether going back needs no question: the new version does not run, and the backup of this update holds everything from before. */
  async mustGoBack() {
    const state = await this.read();
    if (state?.phase !== 'activation-attempted' || !state.context || !state.pulledImages || (await this.wanted()) !== 'running') return false;
    const { back } = await this.options();
    return !!back?.backup && !back.volumes && targetFailed(this.docker, this.appUrn, state.context, state.pulledImages.imageIds);
  }

  /** What the user can choose from. */
  async options() {
    const name = await readUpdateBackup(this.service.stagedAppUpdate(this.appUrn).directory, this.appUrn).catch(() => null);
    const backup =
      name &&
      (await this.backups.getBackupPath(this.appUrn, name).then(
        () => name,
        () => null,
      ));
    const context = (await this.read())?.context;
    const volumes = await this.docker.listVolumes({ filters: appResourceFilters(this.appUrn) }).then(
      ({ Volumes }) => (Volumes ?? []).length > 0,
      () => true,
    );
    // Without the backup only the files can go back, and converted data would not fit them.
    return { back: backup || (context && !converts(context)) ? { backup, volumes } : null };
  }

  /** The notes of an update. One of a first install belongs to that install. */
  async isUpdate() {
    if (!(await this.isGuarded())) return false;
    const state = await this.read();
    return !state?.freshPreparation && state?.context?.purpose === undefined;
  }

  async status() {
    return (await this.isRunning()) ? ('running' as const) : ('stopped' as const);
  }

  async requestId() {
    return this.began?.requestId ?? (await this.read())?.requestId;
  }

  private isGuarded() {
    return this.service.readAppImageUpdateGuard(this.appUrn).then(
      (guard) => guard !== null,
      () => true,
    );
  }

  private read(): Promise<AppUpdateStageState | null> {
    return AppUpdateStage.peek(this.service.stagedAppUpdate(this.appUrn)).catch(() => null);
  }

  private placeFiles(choice: UpdateChoice) {
    const { directory, metadata, env } = this.service.stagedAppUpdate(this.appUrn);
    return placeUpdateFiles(directory, this.appUrn, metadata, env, choice);
  }

  private async decide(state: AppUpdateStageState): Promise<UpdateChoice | undefined> {
    const { context, phase } = state;
    if (phase === 'committing' || phase === 'commit-verified') return 'keep';
    if (phase === 'activation-attempted') {
      if (!context || !state.pulledImages) return;
      const healthy = await verifyAppUpdateRuntime(this.docker, this.appUrn, context, state.id, state.pulledImages.imageIds).then(
        () => true,
        () => false,
      );
      if (healthy) return 'keep';
      if (converts(context)) return;
      originalStopped(await currentContainers(this.docker, this.appUrn), context);
      return 'back';
    }
    if (!context || !converts(context) || !(await AppMigrationJournal.operationExists(this.migrationRoot, state.requestId))) return 'back';
    await this.undoMigrations(state.requestId);
    return 'back';
  }

  private get migrationRoot() {
    const { dataDir } = this.moduleRef.get(ConfigurationService, { strict: false }).get('directories');
    return path.join(dataDir, 'state', 'orbis-app-migrations');
  }

  private async undoMigrations(requestId: string) {
    const { appUrn, docker, service, repository } = this;
    const stage = await service.reopenStagedAppUpdate(appUrn, requestId);
    let migrations: AppUpdateMigrations | undefined;
    try {
      migrations = await AppUpdateMigrations.resume({
        stage,
        appUrn,
        docker,
        service,
        localDirectory: this.files.getAppPaths(appUrn).appDataDir,
        journalRoot: this.migrationRoot,
        archive: this.moduleRef.get(ArchiveService, { strict: false }),
      });
      await rollbackMigratingAppUpdate({ stage, migrations, repository, docker, appUrn });
    } finally {
      await migrations?.close().catch(() => undefined);
      await stage.close();
    }
  }

  private async keep(): Promise<SettledOperation> {
    const state = await this.read();
    const wanted = await this.wanted();
    const version = await this.placeFiles('keep');
    if (version === 'new') {
      await this.useInstalledVersion(state?.context?.settings ?? state?.updateSettings);
      await removeAppImagePins(this.service.stagedAppUpdate(this.appUrn).directory, this.appUrn);
    } else await this.useInstalledVersion();
    await this.service.discardFailedAppUpdate(this.appUrn);
    const { problem, updateStatus } = await this.bringUp(wanted);
    if (problem)
      return { success: false, statePreserved: true, updateStatus, message: `The app was kept as it is, but it did not start: ${problem}` };
    return { success: true, updateStatus, message: 'The app was kept as it is.' };
  }

  /** The files of the app decide, whatever the database still says about the update. */
  private async useInstalledVersion(settings?: AppUpdateSettings) {
    const app = await this.repository.getAppByUrn(this.appUrn);
    const info = await this.files.getInstalledAppInfo(this.appUrn);
    if (!app || !info) throw new Error('The installed configuration of this app is missing or unreadable. Restore a backup of it, or uninstall it.');
    const data = { version: info.tipi_version, ...settings?.values };
    const ledger = await this.repository.getMigrationLedger(app.id);
    const missing = ledger.baselined ? (await this.files.getAppMigrationIds(this.appUrn)).filter((id) => !ledger.migrationIds.includes(id)) : [];
    if (missing.length)
      await this.repository.replaceMigrationLedger(app.id, { baselined: true, migrationIds: [...ledger.migrationIds, ...missing] }, data);
    else await this.repository.updateAppById(app.id, data);
  }

  /** Without notes, the database tells whether the update had already finished. */
  private async ended(reason?: string) {
    const app = await this.repository.getAppByUrn(this.appUrn);
    const started = await this.bringUp(await this.wanted());
    if (!this.began || app?.version === this.began.appVersion) return this.wentBack(started, reason);
    return { success: true, updateStatus: started.updateStatus, message: 'The update had already finished.' };
  }

  private wentBack(
    { problem, updateStatus }: Awaited<ReturnType<CutOffOperation['bringUp']>>,
    reason = 'The update did not finish.',
    withData = false,
  ): SettledOperation {
    const data = withData ? ', with its data from then. What the new version left is saved as a backup.' : '.';
    const outcome = `${reason} The app is on the version from before${data}`;
    return {
      success: false,
      statePreserved: true,
      updateStatus,
      message: problem ? `${outcome} It did not start: ${problem}` : `${outcome} You can update it again.`,
    };
  }

  private async endBackup(reason = 'The backup did not finish.'): Promise<SettledOperation> {
    const { problem, updateStatus } = await this.bringUp(await this.wanted());
    const outcome = `${reason} The app and its data were not changed.`;
    return {
      success: false,
      statePreserved: true,
      updateStatus,
      message: problem ? `${outcome} It did not start again: ${problem}` : `${outcome} You can make the backup again.`,
    };
  }

  private async isRunning(every = false) {
    const { own } = await appContainers(this.docker, this.appUrn);
    return own.length > 0 && own[every ? 'every' : 'some'](({ State }) => State === 'running');
  }

  private async wanted() {
    return this.began?.previousStatus ?? (await this.read())?.context?.updateStatus ?? this.status();
  }

  /** An app that ran before runs again. `anew` when its containers belong to other files. */
  private async bringUp(wanted: 'running' | 'stopped', anew = false): Promise<{ problem?: string; updateStatus: 'running' | 'stopped' }> {
    try {
      if (wanted === 'stopped') return { updateStatus: await this.status() };
      if (!anew) {
        if (await this.isRunning(true)) return { updateStatus: 'running' };
        // The containers from before still have their images, even if an image name means a newer one by now.
        await this.service.composeApp(this.appUrn, 'start').catch(() => undefined);
        if (await this.isRunning()) return { updateStatus: 'running' };
      }
      const app = await this.repository.getAppByUrn(this.appUrn);
      const started = await new StartAppCommand(this.moduleRef, this.docker).execute(this.appUrn, { ...app?.config, skipPull: true });
      if (started.success) return { updateStatus: 'running' };
      return { problem: started.message, updateStatus: 'stopped' };
    } catch (error) {
      this.moduleRef.get(LoggerService, { strict: false }).warn(`${this.appUrn} could not be started again.`, error);
      return { problem: error instanceof Error ? error.message : String(error), updateStatus: 'stopped' };
    }
  }
}
