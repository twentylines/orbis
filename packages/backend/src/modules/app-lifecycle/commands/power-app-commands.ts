import type { AppUrn } from '@runtipi/common/types';
import { LoggerService } from '@/core/logger/logger.service';
import { AppFilesManager } from '@/modules/apps/app-files-manager';
import { AppHelpers } from '@/modules/apps/app.helpers';
import { DockerService } from '@/modules/docker/docker.service';
import type { AppEventFormInput } from '@/modules/queue/entities/app-events';
import { AppLifecycleCommand } from './command';

abstract class PowerAppCommand extends AppLifecycleCommand {
  protected abstract readonly action: 'start' | 'stop' | 'restart';

  async execute(appUrn: AppUrn, form: AppEventFormInput): Promise<{ success: boolean; message: string }> {
    const logger = this.moduleRef.get(LoggerService, { strict: false });
    const docker = this.moduleRef.get(DockerService, { strict: false });
    try {
      const config = await this.moduleRef.get(AppFilesManager, { strict: false }).getInstalledAppInfo(appUrn);
      if (!config && this.action !== 'stop')
        return { success: false, message: `The installed configuration of ${appUrn} is missing or unreadable, so it was not started.` };

      const down = () => docker.composeApp(appUrn, 'down --remove-orphans');
      await this.ensureAppDir(appUrn, form);
      if (this.action === 'restart') {
        await down().catch((error) => logger.error(`Failed to stop app ${appUrn}:`, error));
        await this.ensureAppDir(appUrn, form);
      }
      if (config && !form.skipEnv) await this.moduleRef.get(AppHelpers, { strict: false }).generateEnvFile(appUrn, form);

      if (this.action === 'stop') {
        await down();
      } else {
        const forcePull = !form.skipPull && (form.forcePull ?? config?.force_pull);
        await docker.composeApp(appUrn, `up --detach --force-recreate --remove-orphans ${forcePull ? '--pull always' : ''}`);
      }

      const message = `App ${appUrn} ${{ start: 'started', stop: 'stopped', restart: 'restarted' }[this.action]} successfully`;
      logger.info(message);
      return { success: true, message };
    } catch (error) {
      return this.handleAppError(error);
    }
  }
}

export class StartAppCommand extends PowerAppCommand {
  protected readonly action = 'start';
}

export class StopAppCommand extends PowerAppCommand {
  protected readonly action = 'stop';
}

export class RestartAppCommand extends PowerAppCommand {
  protected readonly action = 'restart';
}
