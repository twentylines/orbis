import { LoggerService } from '@/core/logger/logger.service';
import { BackupManager } from '@/modules/backups/backup.manager';
import { DockerService } from '@/modules/docker/docker.service';
import type { AppUrn } from '@runtipi/common/types';
import { removeAppContainers, stopAppContainers } from '@/modules/docker/app-containers';
import { ReplaceAppDataCommand, type ReplaceOutcome } from './replace-app-data';

export class RestoreAppCommand extends ReplaceAppDataCommand {
  protected async replace(appUrn: AppUrn): Promise<ReplaceOutcome> {
    const logger = this.moduleRef.get(LoggerService, { strict: false });
    const backups = this.moduleRef.get(BackupManager, { strict: false });
    try {
      if (this.event.command !== 'restore') throw new Error('No backup was chosen.');
      logger.info(`Stopping app ${appUrn} for restore operation`);
      await this.stop(appUrn);
      await backups.restoreApp(appUrn, this.event.filename, {
        id: this.event.requestId,
        replaced: async () => this.delivery.saveCheckpoint?.('replaced'),
      });
      logger.info(`App ${appUrn} restored!`);
      await this.endUpdate(appUrn);
      return { success: true, message: `App ${appUrn} restored successfully` };
    } catch (err) {
      return { ...(await this.handleAppError(err)), unusable: await backups.hasPendingRestore(appUrn) };
    }
  }

  protected async resume(appUrn: AppUrn): Promise<ReplaceOutcome> {
    if (this.delivery.replaced || this.delivery.checkpoint === 'replaced') {
      await this.endUpdate(appUrn);
      return { success: true, message: `App ${appUrn} restored successfully` };
    }
    return { success: false, message: 'This restore was interrupted. The app kept its previous data.' };
  }

  /** After an unfinished update, neither its files nor its containers can be trusted. Without them, nothing can start the failed version on the restored data. */
  private async stop(appUrn: AppUrn) {
    const docker = this.moduleRef.get(DockerService, { strict: false });
    const unfinished = await docker.requireAppImagePinUpdate(appUrn).then(
      () => false,
      () => true,
    );
    if (!unfinished)
      return docker.composeApp(appUrn, 'stop').catch(async (error) => {
        try {
          await stopAppContainers(this.docker, appUrn);
        } catch (stopError) {
          throw new Error([error, stopError].map((cause) => (cause instanceof Error ? cause.message : String(cause))).join('. '));
        }
      });
    await stopAppContainers(this.docker, appUrn);
    await removeAppContainers(this.docker, appUrn);
  }

  private async endUpdate(appUrn: AppUrn) {
    const docker = this.moduleRef.get(DockerService, { strict: false });
    if (await docker.readAppImageUpdateGuard(appUrn).catch(() => true)) await docker.discardFailedAppUpdate(appUrn);
  }
}
