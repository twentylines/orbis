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
import { appContainers, appResourceFilters, removeAppContainers, stopAppContainers } from '../../docker/app-containers';
import {
  forgetGoingBack,
  type GoingBack,
  noteGoingBack,
  placeUpdateFiles,
  readBackupNote,
  readGoingBack,
  removeAppImagePins,
  stagedUpdate,
} from '../../docker/app-image-pins';
import { type AppUpdateContext, AppUpdateStage, type AppUpdateStageState } from '../../docker/app-update-stage';
import { AppUpdateMigrations } from '../../docker/app-update-migrations';
import { DockerService } from '../../docker/docker.service';
import type { AppJobRecord } from '../services/app-job.store';
import { currentContainers, originalStopped, targetFailed, verifyAppUpdateRuntime } from './app-update-runtime';
import { resumeAppContainers } from './backup-app-runtime';
import { StartAppCommand } from './power-app-commands';
import { rollbackMigratingAppUpdate } from './rollback-app-update';

export type UpdateChoice = 'back' | 'keep';
/** What going back would do. */
export type BackOption = { withData: boolean; keepsVolumes: boolean };
type Started = { problem?: string; updateStatus: 'running' | 'stopped' };
/** What became of an operation that nobody worked on any more. */
export type SettledOperation = { success: boolean; message: string; updateStatus: 'running' | 'stopped'; statePreserved?: true };
type Began = Pick<AppJobRecord, 'requestId' | 'command' | 'appVersion' | 'previousStatus'> | null;

const NO_IMAGES = 'its images from before are not on this server any more. Start the app to download them again.';
const HALF_CONVERTED =
  'Orbis cannot tell whether the data of this app was converted completely. Go back to the version before, restore a backup, or uninstall the app.';
const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));
/** All conversions are done before the new version is started. */
const isMigrated = (state: AppUpdateStageState | null) => !!state && ['activation-attempted', 'committing', 'commit-verified'].includes(state.phase);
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
    const going = await this.goingBack();
    if (going) return this.goBack(going, reason);
    const state = await this.read();
    if (!state) return;
    if (!(await this.isLive(state.originalIdentity)) && !(await this.isLive(state.targetIdentity)) && (await this.liveFolder()))
      return this.settleReplaced(state, reason);
    const choice = await this.decide(state).catch(() => undefined);
    if (choice === 'keep') return this.keep();
    if (choice === 'back') {
      const wanted = await this.wanted();
      await this.placeFiles('back');
      await this.discard();
      return this.wentBack(await this.bringUp(wanted), reason);
    }
  }

  /** Does what the user confirmed. `back` is what they were told about it. */
  async choose(choice: UpdateChoice, back?: BackOption | null): Promise<SettledOperation> {
    const going = await this.goingBack();
    // Once the data from before is in place, there is nothing else to keep.
    if (going?.backup && !(await this.isLive(going.live))) return this.finishGoingBack(going);
    if (choice === 'keep') return this.keep();
    if (!back) throw new Error('This app cannot go back to the version before: there is no backup from before the update.');
    return this.goBack(await this.planBack(back.withData));
  }

  /** Without asking: the new version does not run, and the backup of this update holds everything from before. */
  async returnByItself(reason?: string): Promise<SettledOperation | undefined> {
    if (!(await this.mustGoBack())) return;
    return this.goBack(await this.planBack(true), reason);
  }

  async mustGoBack() {
    const state = await this.read();
    if (state?.phase !== 'activation-attempted' || !state.context || !state.pulledImages || (await this.wanted()) !== 'running') return false;
    const { back } = await this.options();
    return !!back?.withData && !back.keepsVolumes && targetFailed(this.docker, this.appUrn, state.context, state.pulledImages.imageIds);
  }

  /** What the user can choose from. */
  async options(): Promise<{ back: BackOption | null; keep: boolean }> {
    const state = await this.read();
    const withData = (await this.notedBackup().catch(() => null)) !== null;
    // Without the backup only the files can go back, and converted data would not fit them.
    const back = withData || (state?.context && !converts(state.context)) ? { withData, keepsVolumes: await this.hasVolumes() } : null;
    return { back, keep: await this.canKeep(state).catch(() => false) };
  }

  /** The backup that this very update made of the app before it changed anything. */
  private async notedBackup() {
    const staged = await this.staged();
    const name = staged && (await readBackupNote(staged.staging));
    if (!name) return null;
    await this.backups.getBackupPath(this.appUrn, name);
    return name;
  }

  /** Data that no backup holds. Volumes without a name are new for every container, so nothing in them outlives a normal restart either. */
  private async hasVolumes() {
    try {
      const labelled = await this.docker.listVolumes({ filters: appResourceFilters(this.appUrn) });
      if ((labelled.Volumes ?? []).length) return true;
      return (await this.inspected()).some(({ Mounts }) => Mounts?.some(({ Type, Name }) => Type === 'volume' && !/^[a-f0-9]{64}$/.test(Name ?? '')));
    } catch {
      return true;
    }
  }

  private async inspected() {
    const { own } = await appContainers(this.docker, this.appUrn);
    return Promise.all(own.map(({ Id }) => this.docker.getContainer(Id).inspect()));
  }

  private async planBack(withData: boolean): Promise<GoingBack> {
    const backup = withData ? await this.notedBackup() : null;
    if (withData && !backup) throw new Error('The backup from before the update is not there any more, so nothing was changed.');
    const context = (await this.read())?.context;
    const live = await this.liveFolder();
    return {
      backup,
      wanted: await this.wanted(),
      live: live && { dev: live.dev, ino: live.ino },
      images: context ? Object.fromEntries(context.originalContainers.map(({ service, imageId }) => [service, imageId])) : null,
      containers: (await this.inspected()).map(({ Id, State, HostConfig }) => ({
        id: Id,
        active: State.Running || State.Restarting,
        restart: HostConfig?.RestartPolicy ?? { Name: '' },
      })),
    };
  }

  /** The new version never starts on the data from before: Docker may not restart it, and its containers are gone before anything can start the app again. */
  private async goBack(plan: GoingBack, reason?: string): Promise<SettledOperation> {
    const staged = await this.staged();
    if (!staged) throw new Error('The records of this update cannot be read. Restore a backup, or uninstall the app.');
    if (plan.backup && !(await this.isLive(plan.live))) return this.finishGoingBack(plan, reason);
    if (plan.backup)
      try {
        await stopAppContainers(this.docker, this.appUrn);
        await this.backups.backupApp(this.appUrn, undefined, undefined, undefined, await this.ledgerOf(await this.read()));
      } catch (error) {
        throw new Error(`The app as it is now could not be saved, so nothing was changed: ${messageOf(error)}${await this.resume(plan)}`);
      }
    else await stopAppContainers(this.docker, this.appUrn);
    await noteGoingBack(staged.staging, plan);
    try {
      for (const { id } of plan.containers) await this.setRestart(id, { Name: 'no' });
      if (plan.backup) await this.backups.restoreApp(this.appUrn, plan.backup);
      else {
        await this.placeFiles('back');
        await this.useInstalledVersion();
      }
    } catch (error) {
      if (!plan.backup) throw error;
      await this.backups.recoverRestore(this.appUrn);
      if (await this.isLive(plan.live))
        throw new Error(`The version before could not be put back, so the app was left as it was: ${messageOf(error)}${await this.resume(plan)}`);
    }
    return this.finishGoingBack(plan, reason);
  }

  private async finishGoingBack({ backup, wanted, images }: GoingBack, reason?: string) {
    const data = backup !== null;
    await removeAppContainers(this.docker, this.appUrn);
    const pinned = !!images && (await this.pin(images));
    await this.discard();
    if (wanted === 'running' && !pinned) return this.wentBack({ problem: NO_IMAGES, updateStatus: 'stopped' }, reason, data);
    return this.wentBack(await this.bringUp(wanted), reason, data);
  }

  /** Nothing was replaced, so the containers go on as they were. Says what did not work about that. */
  private async resume({ containers }: GoingBack) {
    try {
      for (const { id, restart } of containers) await this.setRestart(id, restart);
      await resumeAppContainers(
        containers
          .filter(({ active }) => active)
          .map(({ id }) => ({ container: this.docker.getContainer(id), state: { Running: true } as Dockerode.ContainerInspectInfo['State'] })),
      );
      const staged = await this.staged();
      if (staged) await forgetGoingBack(staged.staging);
      return '';
    } catch (error) {
      return ` It did not start again: ${messageOf(error)}`;
    }
  }

  private setRestart(id: string, RestartPolicy: GoingBack['containers'][number]['restart']) {
    return this.docker
      .getContainer(id)
      .update({ RestartPolicy })
      .catch((error: { statusCode?: number }) => {
        if (error.statusCode !== 404) throw error;
      });
  }

  /** A name like "latest" can mean the new version by now. */
  private async pin(images: Record<string, string>) {
    try {
      for (const image of Object.values(images)) await this.docker.getImage(image).inspect();
      await this.service.pinAppImages(this.appUrn, images);
      return true;
    } catch (error) {
      this.moduleRef.get(LoggerService, { strict: false }).warn(`The images of ${this.appUrn} from before the update cannot be used.`, error);
      return false;
    }
  }

  /** A restore put other files in the place of both versions. Those decide which version the app has. */
  private async settleReplaced(state: AppUpdateStageState, reason?: string) {
    const wanted = await this.wanted();
    const info = await this.files.getInstalledAppInfo(this.appUrn);
    const isNew = !!state.context && info?.tipi_version === state.context.toVersion;
    await this.useInstalledVersion(isNew ? state.context?.settings : undefined, isMigrated(state));
    await removeAppContainers(this.docker, this.appUrn);
    await this.discard();
    const started = await this.bringUp(wanted);
    return isNew ? this.kept(started) : this.wentBack(started, reason);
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

  private staged() {
    return stagedUpdate(this.service.stagedAppUpdate(this.appUrn).directory, this.appUrn, this.began?.requestId);
  }

  private async goingBack() {
    const staged = await this.staged();
    return staged ? readGoingBack(staged.staging) : null;
  }

  private discard() {
    return this.service.discardFailedAppUpdate(this.appUrn, this.began?.requestId ?? 'unknown');
  }

  private liveFolder() {
    return fs.lstat(this.service.stagedAppUpdate(this.appUrn).metadata).catch(absent);
  }

  private async isLive(expected: { dev: number; ino: number } | null | undefined) {
    const live = await this.liveFolder();
    return live ? expected?.dev === live.dev && expected.ino === live.ino : !expected;
  }

  private async placeFiles(choice: UpdateChoice) {
    const { directory, metadata, env } = this.service.stagedAppUpdate(this.appUrn);
    const staged = await this.staged();
    return staged && placeUpdateFiles(directory, staged.id, metadata, env, choice);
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
    if (!context || !converts(context)) return 'back';
    if (!(await AppMigrationJournal.operationExists(this.migrationRoot, state.requestId)))
      return state.migrationPreparation?.phase === 'ready' ? undefined : 'back';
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
    if (!(await this.canKeep(state))) throw new Error(HALF_CONVERTED);
    const wanted = await this.wanted();
    const staged = await this.staged();
    const stoppedForGood = (await this.goingBack()) !== null;
    const isNew = (await this.placeFiles('keep')) === 'new';
    await this.useInstalledVersion(isNew ? (state?.context?.settings ?? state?.updateSettings) : undefined, isMigrated(state));
    if (isNew) await removeAppImagePins(this.service.stagedAppUpdate(this.appUrn).directory, this.appUrn);
    await this.discard();
    // Containers of the other version would run it on these files.
    const belongs = ({ Labels }: Dockerode.ContainerInfo) => !stoppedForGood && (Labels?.['io.orbis.app-update.stage'] === staged?.id) === isNew;
    return this.kept(await this.bringUp(wanted, belongs));
  }

  private kept({ problem, updateStatus }: Started): SettledOperation {
    if (problem)
      return { success: false, statePreserved: true, updateStatus, message: `The app was kept as it is, but it did not start: ${problem}` };
    return { success: true, updateStatus, message: 'The app was kept as it is.' };
  }

  /** Data that was converted halfway fits neither version. */
  private async canKeep(state: AppUpdateStageState | null) {
    if (isMigrated(state)) return true;
    if (state?.context) return !converts(state.context);
    return (await this.unknownMigrations()).missing.length === 0;
  }

  private async unknownMigrations() {
    const app = await this.repository.getAppByUrn(this.appUrn);
    if (!app) throw new Error('This app is not installed any more.');
    const ledger = await this.repository.getMigrationLedger(app.id);
    const missing = ledger.baselined ? (await this.files.getAppMigrationIds(this.appUrn)).filter((id) => !ledger.migrationIds.includes(id)) : [];
    return { app, ledger, missing };
  }

  /** What the data of the installed version went through. Only an update that got as far as its start has done all of it. */
  private async ledgerOf(state: AppUpdateStageState | null) {
    const { ledger, missing } = await this.unknownMigrations();
    return missing.length && isMigrated(state) ? { baselined: true, migrationIds: [...ledger.migrationIds, ...missing] } : ledger;
  }

  /** The files of the app decide, whatever the database still says about the update. */
  private async useInstalledVersion(settings?: AppUpdateSettings, migrated = false) {
    const { app, ledger, missing } = await this.unknownMigrations();
    const info = await this.files.getInstalledAppInfo(this.appUrn);
    if (!info) throw new Error('The installed configuration of this app is missing or unreadable. Restore a backup of it, or uninstall it.');
    if (missing.length && !migrated) throw new Error(HALF_CONVERTED);
    const data = { version: info.tipi_version, ...settings?.values };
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

  private wentBack({ problem, updateStatus }: Started, reason = 'The update did not finish.', withData = false): SettledOperation {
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

  /** An app that ran before runs again. Its containers are only used if they belong to the files it has now. */
  private async bringUp(wanted: 'running' | 'stopped', belongs: (container: Dockerode.ContainerInfo) => boolean = () => true): Promise<Started> {
    try {
      if (wanted === 'stopped') return { updateStatus: await this.status() };
      const { own } = await appContainers(this.docker, this.appUrn);
      if (own.length && own.every(belongs)) {
        if (await this.isRunning(true)) return { updateStatus: 'running' };
        // The containers from before still have their images, even if an image name means a newer one by now.
        const started = await this.service.composeApp(this.appUrn, 'start').then(
          () => true,
          () => false,
        );
        if (started && (await this.isRunning())) return { updateStatus: 'running' };
      }
      const app = await this.repository.getAppByUrn(this.appUrn);
      const started = await new StartAppCommand(this.moduleRef, this.docker).execute(this.appUrn, { ...app?.config, skipPull: true });
      if (started.success) return { updateStatus: 'running' };
      return { problem: started.message, updateStatus: await this.status() };
    } catch (error) {
      this.moduleRef.get(LoggerService, { strict: false }).warn(`${this.appUrn} could not be started again.`, error);
      return { problem: messageOf(error), updateStatus: 'stopped' };
    }
  }
}
