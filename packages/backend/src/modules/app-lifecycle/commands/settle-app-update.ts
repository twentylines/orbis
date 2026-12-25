import fs from 'node:fs/promises';
import path from 'node:path';
import type { ModuleRef } from '@nestjs/core';
import type { AppUrn } from '@runtipi/common/types';
import type Dockerode from 'dockerode';
import { canonicalJson, sha256Hex } from '@/common/values';
import { writePrivateFile } from '@/common/write-private-file';
import { absent } from '@/common/read-private-file';
import { ArchiveService } from '@/core/archive/archive.service';
import { ConfigurationService } from '@/core/config/configuration.service';
import { LoggerService } from '@/core/logger/logger.service';
import { AppFilesManager } from '../../apps/app-files-manager';
import type { AppUpdateSettings } from '../../apps/app-update-settings';
import { AppsRepository } from '../../apps/apps.repository';
import { AppMigrationJournal } from '../../backups/app-migration-journal';
import { BackupManager } from '../../backups/backup.manager';
import { awaitedHelpers, hasFinished } from '../../docker/finished-containers';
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
import { targetFailed, targetNeverStarted, verifyAppUpdateRuntime } from './app-update-runtime';
import { resumeAppContainers } from './backup-app-runtime';
import { StartAppCommand } from './power-app-commands';
import { rollbackMigratingAppUpdate } from './rollback-app-update';

export type UpdateChoice = 'back' | 'keep';
/** What going back would do. */
export type BackOption = { withData: boolean; keepsVolumes: boolean; snapshot?: string };
type Started = { problem?: string; updateStatus: 'running' | 'stopped' };
/** What became of an operation that nobody worked on any more. */
export type SettledOperation = { success: boolean; message: string; updateStatus: 'running' | 'stopped'; statePreserved?: true };
type Began = Pick<AppJobRecord, 'requestId' | 'command' | 'appVersion' | 'previousStatus' | 'activeContainers'> | null;

const NO_IMAGES = 'Orbis could not verify the previous images. Restore the missing images before starting the app.';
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
    if (!state || (await this.replaced(state))) return;
    const choice = await this.decide(state).catch(() => undefined);
    if (choice === 'keep') return this.keep(true);
    if (choice === 'back') {
      const wanted = await this.wanted();
      await this.placeFiles('back');
      await this.discard();
      if (!state.context || wanted === 'stopped') return this.wentBack({ updateStatus: await this.status() }, reason);
      let problem: string | undefined;
      try {
        await this.resumeActive(state.context.originalContainers.filter(({ running, restarting, paused }) => running || restarting || paused));
      } catch (error) {
        problem = messageOf(error);
      }
      return this.wentBack({ problem, updateStatus: await this.status() }, reason);
    }
  }

  async choose(choice: UpdateChoice, back?: BackOption | null, reason?: string): Promise<SettledOperation> {
    const going = await this.goingBack();
    if (going) return this.goBack(going, reason);
    const current = await this.options();
    if (choice === 'keep' && current.keep) return this.keep();
    if (choice !== 'back' || !back || canonicalJson(current.back) !== canonicalJson(back))
      throw new Error('This changed in the meantime. Look at the app again.');
    return this.goBack(await this.planBack(back), reason);
  }

  async returnByItself(reason?: string): Promise<SettledOperation | undefined> {
    const { back } = await this.options();
    if (!back?.withData || back.keepsVolumes) return;
    const state = await this.read();
    if (
      state?.phase !== 'activation-attempted' ||
      !state.context ||
      !state.pulledImages ||
      !(await targetFailed(this.docker, this.appUrn, state.context, state.pulledImages.imageIds, state.id))
    )
      return;
    const plan = await this.planBack(back);
    if (plan.wanted !== 'running') return;
    return this.goBack({ ...plan, automatic: true }, reason, true);
  }

  private async replaced(state: AppUpdateStageState) {
    return !!(await this.liveFolder()) && !(await this.isLive(state.originalIdentity)) && !(await this.isLive(state.targetIdentity));
  }

  async options(): Promise<{ back: BackOption | null; keep: boolean }> {
    const state = await this.read();
    if (!state?.context || (await this.replaced(state)) || (await this.goingBack())) return { back: null, keep: false };
    const keep = this.canKeep(state);
    const backup = await this.notedBackup().catch(() => undefined);
    if (backup === undefined || (!backup && converts(state.context))) return { back: null, keep };
    const keepsVolumes = state.context.hasVolumes !== false || (await this.hasVolumes());
    return { back: { withData: !!backup, keepsVolumes, ...(backup && { snapshot: backup.snapshot }) }, keep };
  }

  private async notedBackup() {
    const staged = await this.staged();
    if (!staged) throw new Error(HALF_CONVERTED);
    const name = await readBackupNote(staged.staging);
    if (!name) return null;
    const { dev, ino, size, ctimeMs } = await fs.lstat(await this.backups.getBackupPath(this.appUrn, name));
    return { name, snapshot: sha256Hex(JSON.stringify([name, dev, ino, size, ctimeMs])) };
  }

  private async hasVolumes() {
    try {
      const labelled = await this.docker.listVolumes({ filters: appResourceFilters(this.appUrn) });
      if (!Array.isArray(labelled.Volumes) || labelled.Volumes.length) return true;
      return (await this.inspected()).some(({ Mounts }) => !Array.isArray(Mounts) || Mounts.some(({ Type }) => Type === 'volume'));
    } catch {
      return true;
    }
  }

  private async inspected() {
    const { own } = await appContainers(this.docker, this.appUrn);
    return Promise.all(own.map(({ Id }) => this.docker.getContainer(Id).inspect()));
  }

  private async planBack(back: BackOption): Promise<GoingBack> {
    const saved = await this.notedBackup();
    if (saved?.snapshot !== back.snapshot || !!saved !== back.withData) throw new Error('The backup changed. Look at the app again.');
    const context = (await this.read())?.context;
    const live = await this.liveFolder();
    return {
      phase: 'stopping',
      backup: saved?.name ?? null,
      snapshot: saved?.snapshot,
      wanted: await this.wanted(),
      live: live && { dev: live.dev, ino: live.ino },
      images: context ? Object.fromEntries(context.originalContainers.map(({ service, imageId }) => [service, imageId])) : null,
      containers: (await this.inspected()).map(({ Id, State, HostConfig }) => ({
        id: Id,
        active: State.Running || State.Restarting || State.Paused,
        paused: State.Paused,
        restart: HostConfig.RestartPolicy ?? { Name: 'no' },
      })),
    };
  }

  async restoreRequest() {
    if (this.began?.command === 'backup' || !(await this.isGuarded())) return;
    const staged = await this.staged();
    if (!staged) return;
    const plan = await readGoingBack(staged.staging);
    if (!plan?.backup || plan.phase !== 'stopping') return;
    return {
      id: staged.id,
      replaced: async () => {
        const live = await this.liveFolder();
        if (!live) throw new Error(HALF_CONVERTED);
        await noteGoingBack(staged.staging, { ...plan, phase: 'restored', live: { dev: live.dev, ino: live.ino } });
      },
    };
  }

  private async goBack(input: GoingBack, reason?: string, automatic = false): Promise<SettledOperation> {
    let plan = input;
    const staged = await this.staged();
    if (!staged) throw new Error('The records of this update cannot be read. Restore a backup of the app.');
    const state = await this.read();
    if (!state?.context || state.context.purpose) throw new Error(HALF_CONVERTED);
    if (plan.phase === 'resuming' || (plan.automatic && !automatic && plan.phase === 'stopping')) {
      if (!(await this.isLive(plan.live))) throw new Error(HALF_CONVERTED);
      const problem = await this.resume(plan);
      throw new Error(`The app could not go back.${problem}`);
    }
    if (plan.phase !== 'stopping') return this.finishGoingBack(plan, reason);
    if (plan.backup && !(await this.isLive(plan.live))) throw new Error(HALF_CONVERTED);
    if (
      automatic &&
      (state.phase !== 'activation-attempted' ||
        !state.pulledImages ||
        (await this.hasVolumes()) ||
        !(await targetFailed(this.docker, this.appUrn, state.context, state.pulledImages.imageIds, state.id)))
    )
      throw new Error('The app changed while Orbis checked it.');
    await noteGoingBack(staged.staging, plan);
    try {
      if (plan.backup && (await this.notedBackup())?.snapshot !== plan.snapshot) throw new Error('The backup changed. Look at the app again.');
      for (const { id } of plan.containers) await this.setRestart(id, { Name: 'no' });
      await stopAppContainers(this.docker, this.appUrn);
      const stopped = await this.inspected();
      if (stopped.some(({ Id, HostConfig }) => !plan.containers.some(({ id }) => id === Id) || HostConfig.RestartPolicy?.Name !== 'no'))
        throw new Error('The containers of this app changed. Look at the app again.');
      if (plan.backup) {
        if (!(await this.files.getInstalledAppInfo(this.appUrn))) throw new Error('The installed app configuration cannot be read.');
        await this.backups.backupApp(this.appUrn, undefined, undefined, undefined, await this.ledgerOf(await this.read()));
      }
    } catch (error) {
      throw new Error(`The app as it is now could not be saved, so nothing was changed: ${messageOf(error)}${await this.resume(plan)}`);
    }
    if (plan.backup) {
      const receipt = await this.restoreRequest();
      if (!receipt) throw new Error(HALF_CONVERTED);
      try {
        await this.backups.restoreApp(this.appUrn, plan.backup, receipt);
      } catch (error) {
        const committed = await this.backups.recoverRestore(this.appUrn, false, receipt);
        if (!committed && (await this.isLive(plan.live)))
          throw new Error(`The version before could not be put back, so the app was left as it was: ${messageOf(error)}${await this.resume(plan)}`);
      }
      const restored = await this.goingBack();
      if (restored?.phase !== 'restored') throw new Error('The backup restore could not be confirmed.');
      plan = restored;
    } else {
      await this.placeFiles('back');
      await this.useInstalledVersion();
      const live = await this.liveFolder();
      if (!live) throw new Error(HALF_CONVERTED);
      plan = { ...plan, phase: 'restored', live: { dev: live.dev, ino: live.ino } };
      await noteGoingBack(staged.staging, plan);
    }
    return this.finishGoingBack(plan, reason);
  }

  private async finishGoingBack(plan: GoingBack, reason?: string) {
    const { images } = plan;
    const staged = await this.staged();
    if (!staged || !(await this.isLive(plan.live))) throw new Error(HALF_CONVERTED);
    if (plan.phase === 'restored') {
      await removeAppContainers(this.docker, this.appUrn);
      await noteGoingBack(staged.staging, { ...plan, phase: 'starting' });
    }
    let problem: string | undefined;
    if (!images || !Object.keys(images).length) problem = NO_IMAGES;
    else problem = await this.pin(images);
    if (!problem && images && plan.wanted === 'running' && (await this.wanted()) === 'running') {
      try {
        const matches = ({ Config, Image }: Dockerode.ContainerInspectInfo) => images[Config.Labels?.['com.docker.compose.service'] ?? ''] === Image;
        if (!(await this.inspected()).every(matches)) throw new Error('The installed images changed.');
        await this.service.composeApp(this.appUrn, 'up --detach --no-recreate', { imagePinUpdate: staged.id, requiredImages: images });
        const current = await this.inspected();
        const awaited = awaitedHelpers(current.map(({ Config }) => Config.Labels));
        if (
          !current.every(matches) ||
          !Object.keys(images).every((name) =>
            current.some(
              (item) =>
                item.Config.Labels?.['com.docker.compose.service'] === name &&
                ((item.State.Running && !item.State.Restarting && !item.State.Paused) || hasFinished(item, awaited)),
            ),
          )
        )
          throw new Error('Docker did not start every service with its previous image.');
      } catch (error) {
        problem = messageOf(error);
      }
    }
    const updateStatus = await this.status();
    await this.discard();
    return this.wentBack({ problem, updateStatus }, reason, plan.backup !== null);
  }

  /** Nothing was replaced, so the containers go on as they were. Says what did not work about that. */
  private async resume(plan: GoingBack) {
    const { containers } = plan;
    try {
      const staged = await this.staged();
      if (staged && plan.phase !== 'resuming') await noteGoingBack(staged.staging, { ...plan, phase: 'resuming' }).catch(() => undefined);
      for (const { id, restart } of containers) await this.setRestart(id, restart);
      if ((await this.wanted()) !== 'stopped') await this.resumeActive(containers.filter(({ active }) => active));
      if (staged) await forgetGoingBack(staged.staging);
      return '';
    } catch (error) {
      return ` It did not start again: ${messageOf(error)}`;
    }
  }

  private resumeActive(active: { id: string; paused: boolean }[]) {
    return resumeAppContainers(
      active.map(({ id, paused }) => ({
        container: this.docker.getContainer(id),
        state: { Running: true, Paused: paused } as Dockerode.ContainerInspectInfo['State'],
      })),
    );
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
      await this.service.pinAppImages(this.appUrn, images);
      for (const image of Object.values(images)) await this.docker.getImage(image).inspect();
    } catch (error) {
      this.moduleRef.get(LoggerService, { strict: false }).warn(`The images of ${this.appUrn} from before the update cannot be used.`, error);
      return `${NO_IMAGES} ${messageOf(error)}`;
    }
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

  private async read(): Promise<AppUpdateStageState | null> {
    const state = await AppUpdateStage.peek(this.service.stagedAppUpdate(this.appUrn), this.began?.requestId).catch(() => null);
    if (state?.context) {
      const app = await this.repository.getAppByUrn(this.appUrn);
      if (app?.id !== state.context.appId || app.createdAt !== state.context.appCreatedAt) return null;
    }
    return state;
  }

  private staged() {
    return stagedUpdate(this.service.stagedAppUpdate(this.appUrn).directory, this.appUrn, this.began?.requestId);
  }

  private async goingBack() {
    const staged = await this.staged();
    return staged ? readGoingBack(staged.staging) : null;
  }

  private async discard() {
    return this.service.discardFailedAppUpdate(this.appUrn, await this.requestId());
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
      if (!converts(context) && (await targetNeverStarted(this.docker, this.appUrn, context))) return 'back';
      return;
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

  private async keep(verified = false): Promise<SettledOperation> {
    const state = await this.read();
    if (!this.canKeep(state)) throw new Error(HALF_CONVERTED);
    const wanted = await this.wanted();
    const staged = await this.staged();
    if (!state?.context || (await this.replaced(state))) throw new Error(HALF_CONVERTED);
    const isNew = (await this.placeFiles('keep')) === 'new';
    await this.useInstalledVersion(isNew ? (state?.context?.settings ?? state?.updateSettings) : undefined, isMigrated(state));
    if (isNew) await removeAppImagePins(this.service.stagedAppUpdate(this.appUrn).directory, this.appUrn);
    await this.discard();
    // Containers of the other version would run it on these files.
    if (verified) return this.kept({ updateStatus: await this.status() });
    const belongs = ({ Labels }: Dockerode.ContainerInfo) => (Labels?.['io.orbis.app-update.stage'] === staged?.id) === isNew;
    return this.kept(await this.bringUp(wanted, belongs));
  }

  private kept({ problem, updateStatus }: Started): SettledOperation {
    if (problem)
      return { success: false, statePreserved: true, updateStatus, message: `The app was kept as it is, but it did not start: ${problem}` };
    return { success: true, updateStatus, message: 'The app was kept as it is.' };
  }

  /** Data that was converted halfway fits neither version. */
  private canKeep(state: AppUpdateStageState | null) {
    if (isMigrated(state)) return true;
    return !!state?.context && !converts(state.context);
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
    if (missing.some((id) => !state?.context?.targetMigrationIds.includes(id))) throw new Error(HALF_CONVERTED);
    return missing.length && isMigrated(state) ? { baselined: true, migrationIds: [...ledger.migrationIds, ...missing] } : ledger;
  }

  /** The files of the app decide, whatever the database still says about the update. */
  private async useInstalledVersion(settings?: AppUpdateSettings, migrated = false) {
    const { app, ledger, missing } = await this.unknownMigrations();
    const info = await this.files.getInstalledAppInfo(this.appUrn);
    if (!info) throw new Error('The installed configuration of this app is missing or unreadable. Restore a backup of it, or uninstall it.');
    if (missing.length) {
      const state = await this.read();
      if (!migrated || missing.some((id) => !state?.context?.targetMigrationIds.includes(id))) throw new Error(HALF_CONVERTED);
    }
    const data = { version: info.tipi_version, ...settings?.values };
    if (missing.length)
      await this.repository.replaceMigrationLedger(app.id, { baselined: true, migrationIds: [...ledger.migrationIds, ...missing] }, data);
    else await this.repository.updateAppById(app.id, data);
  }

  /** Without notes, the database tells whether the update had already finished. */
  private async ended(reason?: string) {
    const app = await this.repository.getAppByUrn(this.appUrn);
    const started = { updateStatus: await this.status() };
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
    const active = this.began?.activeContainers;
    let started: Started;
    if (active) {
      let problem: string | undefined;
      try {
        if (this.began?.previousStatus !== 'stopped') await this.resumeActive(active);
      } catch (error) {
        problem = messageOf(error);
      }
      started = { problem, updateStatus: await this.status() };
    } else started = await this.bringUp(await this.wanted());
    const { problem, updateStatus } = started;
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
    if (!own.some(({ State }) => State === 'running')) return false;
    if (!every) return true;
    const awaited = awaitedHelpers(own.map(({ Labels }) => Labels));
    for (const item of own)
      if (item.State !== 'running' && (!awaited.size || !hasFinished(await this.docker.getContainer(item.Id).inspect(), awaited))) return false;
    return true;
  }

  async rememberStopped() {
    const staged = await this.staged();
    if (staged) await writePrivateFile(path.join(staged.staging, 'stopped'), 'yes');
  }

  private async wanted() {
    if (this.began?.command === 'backup') return this.began.previousStatus;
    const staged = await this.staged();
    if (staged && (await fs.lstat(path.join(staged.staging, 'stopped')).catch(absent))) return 'stopped';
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
        if (started && (await this.isRunning(true))) return { updateStatus: 'running' };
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
