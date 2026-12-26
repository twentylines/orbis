import { AppsRepository } from '../../apps/apps.repository';
import { AppPorts } from '../services/app-ports';
import type { AppUrn } from '@runtipi/common/types';
import { ConfigurationService } from '@/core/config/configuration.service';
import { LoggerService } from '@/core/logger/logger.service';
import { AppFilesManager } from '@/modules/apps/app-files-manager';
import { AppHelpers } from '@/modules/apps/app.helpers';
import { DockerService } from '@/modules/docker/docker.service';
import type { AppEventFormInput } from '@/modules/queue/entities/app-events';
import { hasHelpers } from '@/modules/docker/finished-containers';
import { AppLifecycleCommand } from './command';

abstract class PowerAppCommand extends AppLifecycleCommand {
  protected abstract readonly action: 'start' | 'stop' | 'restart';

  async execute(appUrn: AppUrn, form: AppEventFormInput): Promise<{ success: boolean; message: string }> {
    const logger = this.moduleRef.get(LoggerService, { strict: false });
    const docker = this.moduleRef.get(DockerService, { strict: false });
    try {
      const files = this.moduleRef.get(AppFilesManager, { strict: false });
      const config = await files.getInstalledAppInfo(appUrn);
      if (!config && this.action !== 'stop')
        return { success: false, message: `The installed configuration of ${appUrn} is missing or unreadable, so it was not started.` };

      if (config && this.action !== 'stop' && process.env.ORBIS_HOST_SOCKET) {
        const repository = this.moduleRef.get(AppsRepository, { strict: false });
        const app = await repository.getAppByUrn(appUrn);
        const changed = await this.moduleRef.get(AppPorts, { strict: false }).choose(appUrn, config, form, 'start');
        if (app && changed) {
          const settings = { ...form };
          delete settings.skipPull;
          await repository.updateSettingsIfCurrent(app, { port: form.port ?? app.port, config: { ...app.config, ...settings } });
        }
      }
      const down = () => docker.composeApp(appUrn, 'down --remove-orphans');
      await this.ensureAppDir(appUrn, form);
      const compose = this.action !== 'stop' && config?.catalog_format === 'umbrel' ? await files.getSourceDockerComposeYaml(appUrn) : undefined;
      if (compose) await files.prepareSharedFolders(appUrn, undefined, compose.content);
      if (this.action === 'restart') {
        await down().catch((error) => logger.error(`Failed to stop app ${appUrn}:`, error));
        await this.ensureAppDir(appUrn, form);
      }
      if (config && !form.skipEnv) await this.moduleRef.get(AppHelpers, { strict: false }).generateEnvFile(appUrn, form);

      if (this.action === 'stop') {
        await down();
      } else {
        const forcePull = !form.skipPull && (form.forcePull ?? config?.force_pull);
        // Compose waits for a helper as long as it takes, and nothing else can be done with the app meanwhile, not even removing it.
        // This ends well before the request itself does, which may have waited for its turn, so the reason is still told.
        const minutes = () => this.moduleRef.get(ConfigurationService, { strict: false }).get('userSettings').eventsTimeout;
        const options = hasHelpers(compose?.content) ? { signal: AbortSignal.timeout(minutes() * 48_000) } : undefined;
        await docker
          .composeApp(appUrn, `up --detach --force-recreate --remove-orphans ${forcePull ? '--pull always' : ''}`, options)
          .catch((error) => {
            throw options?.signal.aborted ? new Error('A helper of this app did not finish its work in time, so the app was not started.') : error;
          });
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
