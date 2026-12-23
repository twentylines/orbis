import { LoggerService } from '@/core/logger/logger.service';
import { BackupManager } from '@/modules/backups/backup.manager';
import { DockerService } from '@/modules/docker/docker.service';
import type { AppUrn } from '@runtipi/common/types';
import { ReplaceAppDataCommand, type ReplaceOutcome } from './replace-app-data';

export class RestoreAppCommand extends ReplaceAppDataCommand {
  protected async replace(appUrn: AppUrn): Promise<ReplaceOutcome> {
    const logger = this.moduleRef.get(LoggerService, { strict: false });
    const backups = this.moduleRef.get(BackupManager, { strict: false });
    try {
      if (this.event.command !== 'restore') throw new Error('No backup was chosen.');
      logger.info(`Stopping app ${appUrn} for restore operation`);
      await this.moduleRef.get(DockerService, { strict: false }).composeApp(appUrn, 'stop');
      await backups.restoreApp(appUrn, this.event.filename, {
        id: this.event.requestId,
        replaced: async () => this.delivery.saveCheckpoint?.('replaced'),
      });
      logger.info(`App ${appUrn} restored!`);
      return { success: true, message: `App ${appUrn} restored successfully` };
    } catch (err) {
      return { ...(await this.handleAppError(err)), unusable: await backups.hasPendingRestore(appUrn) };
    }
  }

  protected async resume(appUrn: AppUrn): Promise<ReplaceOutcome> {
    if (this.delivery.replaced || this.delivery.checkpoint === 'replaced') return { success: true, message: `App ${appUrn} restored successfully` };
    return { success: false, message: 'This restore was interrupted. The app kept its previous data.' };
  }
}
