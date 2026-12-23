import { LoggerService } from '@/core/logger/logger.service';
import { AppFilesManager } from '@/modules/apps/app-files-manager';
import { AppHelpers } from '@/modules/apps/app.helpers';
import { DockerService } from '@/modules/docker/docker.service';
import { EnvUtils } from '@/modules/env/env.utils';
import { MarketplaceService } from '@/modules/marketplace/marketplace.service';
import type { AppEventFormInput } from '@/modules/queue/entities/app-events';
import type { AppUrn } from '@runtipi/common/types';
import { isActiveAppContainer } from './backup-app-runtime';
import { ReplaceAppDataCommand, type ReplaceOutcome } from './replace-app-data';

export class ResetAppCommand extends ReplaceAppDataCommand {
  protected async replace(appUrn: AppUrn, form: AppEventFormInput): Promise<ReplaceOutcome> {
    const logger = this.moduleRef.get(LoggerService, { strict: false });
    const appFilesManager = this.moduleRef.get(AppFilesManager, { strict: false });
    const dockerService = this.moduleRef.get(DockerService, { strict: false });
    const marketplaceService = this.moduleRef.get(MarketplaceService, { strict: false });
    const appHelpers = this.moduleRef.get(AppHelpers, { strict: false });
    const envUtils = this.moduleRef.get(EnvUtils, { strict: false });
    const erasing = this.delivery.checkpoint === 'erasing';
    let unusable = erasing;

    try {
      logger.info(`Resetting app ${appUrn}`);
      if (!erasing) await this.ensureAppDir(appUrn, form);
      await appHelpers.generateEnvFile(appUrn, form);

      if (!erasing) {
        await dockerService.composeApp(appUrn, 'stop');
        // Docker's list still calls a container running for a moment after it stopped.
        for (const { Id } of await this.containers(appUrn)) {
          if (isActiveAppContainer((await this.docker.getContainer(Id).inspect()).State))
            throw new Error('App containers could not be confirmed stopped. App data was preserved.');
        }
        await this.delivery.saveCheckpoint?.('erasing');
      }
      unusable = true;
      // Repeating this only removes what is still there. Compose knows which volumes belong to the app, and removes them after every container.
      const failure = await dockerService.composeApp(appUrn, 'down --remove-orphans --volumes').then(
        () => undefined,
        (error: unknown) => error,
      );
      if ((await this.containers(appUrn)).length) {
        unusable = erasing;
        throw failure ?? new Error('App containers could not be confirmed removed. App data was preserved.');
      }
      if (failure) throw failure;
      await appFilesManager.deleteAppDataDir(appUrn);
      await appFilesManager.createAppDataDir(appUrn);

      logger.info(`Creating app.env file for app ${appUrn}`);
      await appHelpers.generateEnvFile(appUrn, form);

      logger.info(`Copying data dir for app ${appUrn}`);
      const env = await appFilesManager.getAppEnv(appUrn);
      await marketplaceService.copyDataDir(appUrn, envUtils.envStringToMap(env.content));
      await this.ensureAppDir(appUrn, form);
      await appFilesManager.setAppDataDirPermissions(appUrn);

      await this.delivery.saveCheckpoint?.('replaced');
      return { success: true, message: `App ${appUrn} reset successfully` };
    } catch (err) {
      return { ...(await this.handleAppError(err)), unusable };
    }
  }

  protected async resume(appUrn: AppUrn, form: AppEventFormInput): Promise<ReplaceOutcome> {
    if (this.delivery.checkpoint === 'replaced') return { success: true, message: `App ${appUrn} reset successfully` };
    if (this.delivery.checkpoint !== 'erasing') return { success: false, message: 'This reset was interrupted before anything was erased.' };
    if (this.delivery.superseded)
      return { success: false, message: 'This reset was interrupted, and the app was used again since. Nothing more was erased.' };
    return this.replace(appUrn, form);
  }
}
