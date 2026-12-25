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
import { AppLifecycleCommand } from './command';

export class UninstallAppCommand extends AppLifecycleCommand {
  /** Its first install never finished, so volumes it did not make may be older and stay. */
  unfinished = false;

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
      const finish = await dockerService.prepareAppUninstallCleanup(appUrn);
      // Runs only after the worker's app, backup/recovery and image-pin guards.
      // Queueing a request alone must never remove its recovery archives.
      if (this.removeBackups) await this.moduleRef.get(BackupManager, { strict: false }).deleteAppBackupsByUrn(appUrn);
      logger.info(`Uninstalling app ${appUrn}`);

      const filters = { label: [`com.docker.compose.project=${appUrn.replace(':', '_')}`] };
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
      try {
        await dockerService.composeApp(appUrn, 'down --remove-orphans -v --rmi all');
      } catch (error) {
        // An app whose files are gone or damaged must not stay forever. Docker knows what belongs to it as well.
        logger.warn(`${appUrn} is removed without its Compose file.`, error);
        try {
          await this.removeResources(filters);
        } catch {
          throw error;
        }
      }
      const remaining = await this.docker.listContainers({
        all: true,
        filters,
      });
      if (!Array.isArray(remaining) || remaining.length) throw new Error('App containers could not be confirmed removed. App files were preserved.');
      logger.info(`Successfully cleaned up all Docker resources for ${appUrn}`);

      await appFilesManager.deleteAppDataDir(appUrn);
      await appFilesManager.deleteAppFolder(appUrn);
      await finish();

      return { success: true, message: `App ${appUrn} uninstalled successfully` };
    } catch (err) {
      return this.handleAppError(err);
    }
  }

  private async removeResources(filters: { label: string[] }) {
    for (const { Id } of await this.docker.listContainers({ all: true, filters }))
      await this.docker.getContainer(Id).remove({ force: true, v: true });
    for (const { Id } of await this.docker.listNetworks({ filters })) await this.docker.getNetwork(Id).remove();
    if (this.unfinished) return;
    for (const { Name } of (await this.docker.listVolumes({ filters })).Volumes) await this.docker.getVolume(Name).remove();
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
