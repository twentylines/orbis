import { TranslatableError } from '@/common/error/translatable-error';
import { minimumVersionProblem, UNREADABLE_MINIMUM } from '@/common/minimum-version';
import { ConfigurationService } from '@/core/config/configuration.service';
import { LoggerService } from '@/core/logger/logger.service';
import { ConflictException, HttpStatus, Injectable } from '@nestjs/common';
import type { AppUrn } from '@runtipi/common/types';
import { AppsRepository } from '../../apps/apps.repository';
import { MarketplaceService } from '../../marketplace/marketplace.service';
import { AppEventsQueue } from '../../queue/entities/app-events';
import { StatusManagerService } from '../services/status-manager.service';
import type { HandlerResult, RequestOrigin } from './app-state.handler';
import { randomUUID } from 'node:crypto';
import { AppJobService, type JobEvent } from '../services/app-job.service';
import { REVIEW_ACCESS } from '../../app-stores/umbrel-catalog';

export class AppAccessRequired extends ConflictException {
  constructor() {
    super(REVIEW_ACCESS);
  }
}

export type UpdateAppParams = RequestOrigin & {
  performBackup: boolean;
  accessConfirmation?: string;
  /** The update that somebody looked at and agreed to. */
  expected?: { version: number; latestVersion: number };
};

@Injectable()
export class UpdateAppHandler {
  constructor(
    private readonly logger: LoggerService,
    private readonly appRepository: AppsRepository,
    private readonly appEventsQueue: AppEventsQueue,
    private readonly statusManager: StatusManagerService,
    private readonly config: ConfigurationService,
    private readonly marketplaceService: MarketplaceService,
    private readonly jobs: AppJobService,
  ) {}

  async execute(appUrn: AppUrn, params?: UpdateAppParams): Promise<HandlerResult> {
    // Freeze the server policy when the job is admitted. Retries and resumes
    // use the recorded decision, even if Settings changes mid-update.
    const performBackup = params?.performBackup !== false && this.config.get('userSettings')?.backupBeforeAppUpdate !== false;
    const app = await this.appRepository.getAppByUrn(appUrn);

    if (!app) {
      throw new TranslatableError('APP_ERROR_APP_NOT_FOUND', { id: appUrn }, HttpStatus.NOT_FOUND);
    }
    if (app.status !== 'running' && app.status !== 'stopped') throw new ConflictException('Wait for the current app operation to finish.');

    const version = this.config.get('version');

    const update = await this.marketplaceService.getAppUpdateInfo(appUrn);
    const { minTipiVersion, latestVersion } = update;
    const accessConfirmation = params?.accessConfirmation;
    if ('umbrel' in update && update.umbrel) {
      const source = await this.marketplaceService.getSourceDockerComposeYaml(appUrn);
      const review = 'accessReview' in source ? source.accessReview : undefined;
      if (review?.confirmation !== accessConfirmation) throw new AppAccessRequired();
    } else if (accessConfirmation !== undefined) throw new AppAccessRequired();
    const problem = minimumVersionProblem(version, minTipiVersion);
    if (problem === 'unreadable') throw new ConflictException(UNREADABLE_MINIMUM);
    if (minTipiVersion && problem) {
      throw new TranslatableError('APP_UPDATE_ERROR_MIN_TIPI_VERSION', { id: appUrn, minVersion: minTipiVersion });
    }

    if (
      params?.expected &&
      (app.version !== params.expected.version || latestVersion !== params.expected.latestVersion || performBackup !== params.performBackup)
    )
      throw new ConflictException('This is not the update that was looked at any more, so nothing was changed. Look at it again first.');

    const requestId = params?.requestId ?? randomUUID();
    const pairing = params?.pairing ? { pairing: params.pairing } : {};
    const event: JobEvent = {
      command: 'update',
      appUrn,
      requestId,
      form: app.config,
      performBackup,
      jobVersion: 1,
      ...(accessConfirmation && { accessConfirmation }),
      ...pairing,
    };
    await this.jobs.admit(event, app);
    try {
      await this.statusManager.transitionTo(app.id, appUrn, 'updating');
    } catch (error) {
      await this.jobs.abandon(event);
      throw error;
    }
    const reportFailure = (message: string) => {
      this.logger.error(`Failed to update app ${appUrn}: ${message}`);
      this.statusManager.emitEvent({ appUrn, event: 'update_error', error: message });
    };

    const finished = this.appEventsQueue
      .publish(event)
      .then((result) =>
        this.jobs.withCurrent(event, async () => {
          const updateStatus = 'updateStatus' in result ? result.updateStatus : undefined;
          if (result.success) {
            if (updateStatus || ('alreadyCompleted' in result && result.alreadyCompleted))
              this.statusManager.emitEvent({ appUrn, event: 'update_success' });
            else reportFailure('The updated deployment could not be confirmed.');
            return;
          }
          if ('statePreserved' in result && result.statePreserved)
            await this.appRepository.updateAppById(app.id, { status: updateStatus ?? app.status });
          if ('cancelled' in result && result.cancelled) return;
          reportFailure(result.message);
        }),
      )
      .catch(() => reportFailure('The app update outcome could not be confirmed.'));

    return { requestId, finished };
  }
}
