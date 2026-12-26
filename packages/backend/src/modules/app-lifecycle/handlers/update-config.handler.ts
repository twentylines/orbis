import { releasePorts } from '../../docker/published-ports';
import { AppPorts } from '../services/app-ports';
import { TranslatableError } from '@/common/error/translatable-error';
import { requireRevision } from '@/common/revision';
import { LoggerService } from '@/core/logger/logger.service';
import { ConflictException, HttpStatus, Injectable, Optional } from '@nestjs/common';
import type { AppUrn } from '@runtipi/common/types';
import { type } from 'arktype';
import { AppFilesManager } from '../../apps/app-files-manager';
import { AppsRepository } from '../../apps/apps.repository';
import { AppEventsQueue } from '../../queue/entities/app-events';
import { appFormSchema } from '../dto/app-lifecycle.dto';
import { AppValidationService } from '../services/app-validation.service';
import type { HandlerResult } from './app-state.handler';
import { randomUUID } from 'node:crypto';
import { appSettingsBinding, appSettingsRevision } from '../../apps/app-settings-binding';

export type UpdateConfigParams = {
  form: unknown;
  /** The settings the person saw before editing. */
  loaded?: string;
};

@Injectable()
export class UpdateConfigHandler {
  constructor(
    private readonly logger: LoggerService,
    private readonly appRepository: AppsRepository,
    private readonly appEventsQueue: AppEventsQueue,
    private readonly appFilesManager: AppFilesManager,
    private readonly validationService: AppValidationService,
    @Optional() private readonly ports?: AppPorts,
  ) {}

  async prepare(appUrn: AppUrn, params?: UpdateConfigParams) {
    const { form, loaded } = params ?? { form: {} };

    const parsedForm = appFormSchema(form);

    if (parsedForm instanceof type.errors) {
      throw new TranslatableError('SYSTEM_ERROR_INVALID_BODY', undefined, HttpStatus.BAD_REQUEST, { cause: parsedForm });
    }

    const app = await this.appRepository.getAppByUrn(appUrn);

    if (!app) {
      throw new TranslatableError('APP_ERROR_APP_NOT_FOUND', { id: appUrn }, HttpStatus.NOT_FOUND);
    }
    if (!['running', 'stopped'].includes(app.status)) throw new ConflictException('Wait for the current app operation to finish.');

    requireRevision(loaded, appSettingsRevision(app));

    const appInfo = await this.appFilesManager.getInstalledAppInfo(appUrn);

    if (!appInfo) {
      throw new TranslatableError('APP_ERROR_APP_NOT_FOUND', { id: appUrn }, HttpStatus.NOT_FOUND);
    }

    const requestId = randomUUID();
    await this.ports?.choose(appUrn, appInfo, parsedForm, 'settings', requestId);
    try {
      await this.validationService.validateUpdateConfigSettings(appUrn, appInfo, parsedForm, app.id);
    } catch (error) {
      releasePorts(requestId);
      throw error;
    }

    const completion = this.appEventsQueue
      .publish({
        command: 'generate_env',
        appUrn,
        requestId,
        form: parsedForm,
        settingsBinding: appSettingsBinding(app),
      })
      .then(
        (result) => ({ result }),
        (error) => {
          releasePorts(requestId);
          return { error };
        },
      );

    return {
      finished: completion,
      complete: async (): Promise<HandlerResult> => {
        const outcome = await completion;
        if ('error' in outcome) throw outcome.error;
        const { success, message } = outcome.result;
        if (!success) {
          this.logger.error(`Failed to update app ${appUrn}: ${message}`);
          throw new TranslatableError('APP_ERROR_APP_FAILED_TO_UPDATE', { id: appUrn }, HttpStatus.INTERNAL_SERVER_ERROR, { cause: message });
        }
        return { requestId, finished: completion };
      },
    };
  }
}
