import { absent, isMissing } from '@/common/read-private-file';
import type { ModuleRef } from '@nestjs/core';
import fs from 'node:fs/promises';
import { resetOperationActive, backupMaintenanceLeaseHeld } from '@/common/backup-maintenance';
import type Dockerode from 'dockerode';
import { BackupManager } from '@/modules/backups/backup.manager';
import { LoggerService } from '@/core/logger/logger.service';
import { AppFilesManager } from '@/modules/apps/app-files-manager';
import { DockerService } from '@/modules/docker/docker.service';
import type { AppUrn } from '@runtipi/common/types';
import { appContainers, appResourceFilters } from '../../docker/app-containers';
import { AppLifecycleCommand } from './command';

export class UninstallAppCommand extends AppLifecycleCommand {
  /** When an install began that never finished. Volumes from before that are not its own and stay. */
  unfinishedSince?: number;

  constructor(
    moduleRef: ModuleRef,
    docker: Dockerode,
    private readonly removeBackups = false,
  ) {
    super(moduleRef, docker);
  }

  public async execute(appUrn: AppUrn): Promise<{ success: boolean; message: string }> {
    const logger = this.moduleRef.get(LoggerService, { strict: false });
    const appFilesManager = this.moduleRef.get(AppFilesManager, { strict: false });
    const dockerService = this.moduleRef.get(DockerService, { strict: false });

    try {
      const preserveData = this.unfinishedSince !== undefined && !resetOperationActive();
      const finish = await dockerService.prepareAppUninstallCleanup(appUrn, preserveData);
      // Runs only after the worker's app, backup/recovery and image-pin guards.
      // Queueing a request alone must never remove its recovery archives.
      if (this.removeBackups) await this.moduleRef.get(BackupManager, { strict: false }).deleteAppBackupsByUrn(appUrn);
      logger.info(`Uninstalling app ${appUrn}`);

      const filters = appResourceFilters(appUrn);
      // A cancelled installation can leave an empty reservation with no
      // Compose file. Never infer that from a failed Compose command.
      if (resetOperationActive() && backupMaintenanceLeaseHeld()) {
        const { appInstalledDir, appDataDir } = appFilesManager.getAppPaths(appUrn);
        if ((await emptyDirectory(appInstalledDir)) && (await emptyDirectory(appDataDir))) {
          const [containers, networks, volumes] = await Promise.all([
            this.docker.listContainers({ all: true, filters }),
            this.docker.listNetworks({ filters }),
            this.docker.listVolumes({ filters }),
          ]);
          if (containers.length || networks.length || volumes.Volumes.length) throw new Error('App resources still exist.');
          // rmdir also refuses a directory populated after the check.
          for (const target of [appInstalledDir, appDataDir]) {
            await fs.rmdir(target).catch(absent);
          }
          await finish();
          return { success: true, message: 'Removed incomplete app installation.' };
        }
      }
      if ((await appContainers(this.docker, appUrn)).shared) {
        logger.warn(`Another Compose project has the name of ${appUrn}. Its containers, and the networks and volumes with that name, stay.`);
        await this.removeResources(appUrn);
      } else {
        const unfinished = this.unfinishedSince !== undefined;
        let composed = true;
        try {
          await dockerService.composeApp(appUrn, `down --remove-orphans ${unfinished ? '' : '-v '}--rmi all`);
        } catch (error) {
          composed = false;
          // An app whose files are gone or damaged must not stay forever. Docker knows what belongs to it as well.
          logger.warn(`${appUrn} is removed without its Compose file.`, error);
          try {
            await this.removeResources(appUrn);
          } catch {
            throw error;
          }
        }
        if (composed && unfinished) await this.removeVolumes(appUrn);
      }
      if ((await appContainers(this.docker, appUrn)).own.length)
        throw new Error('App containers could not be confirmed removed. App files were preserved.');
      logger.info(`Successfully cleaned up all Docker resources for ${appUrn}`);

      if (!preserveData) await appFilesManager.deleteAppDataDir(appUrn);
      await appFilesManager.deleteAppFolder(appUrn);
      await finish();

      return { success: true, message: `App ${appUrn} uninstalled successfully` };
    } catch (err) {
      return this.handleAppError(err);
    }
  }

  /** Networks and volumes only carry the name of the project, so they are removed only when all its containers are of the app. */
  private async removeResources(appUrn: AppUrn) {
    const { own, shared } = await appContainers(this.docker, appUrn);
    for (const { Id } of own) await this.docker.getContainer(Id).remove({ force: true, v: this.unfinishedSince === undefined });
    if (!own.length || shared) return;
    for (const { Id } of await this.docker.listNetworks({ filters: appResourceFilters(appUrn) })) await this.docker.getNetwork(Id).remove();
    await this.removeVolumes(appUrn);
  }

  private async removeVolumes(appUrn: AppUrn) {
    for (const volume of (await this.docker.listVolumes({ filters: appResourceFilters(appUrn) })).Volumes) {
      const created = Date.parse((volume as { CreatedAt?: string }).CreatedAt ?? '') / 1000;
      if (this.unfinishedSince === undefined || created >= this.unfinishedSince) await this.docker.getVolume(volume.Name).remove();
    }
  }
}

async function emptyDirectory(target: string) {
  try {
    return (await fs.lstat(target)).isDirectory() && (await fs.readdir(target)).length === 0;
  } catch (error) {
    if (isMissing(error)) return true;
    throw error;
  }
}
