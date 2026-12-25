import { randomUUID } from 'node:crypto';
import { TranslatableError } from '@/common/error/translatable-error';
import type { App, AppStatus } from '@/core/database/drizzle/types';
import { HttpStatus, Injectable } from '@nestjs/common';
import type { AppUrn } from '@runtipi/common/types';
import { AppsRepository } from '../../apps/apps.repository';
import { AppEventsQueue, type AppEvent } from '../../queue/entities/app-events';
import { StatusManagerService } from '../services/status-manager.service';

/** `finished` settles once the outcome of the request is recorded, or nobody can tell it any more. */
export type HandlerResult = { requestId: string; finished: Promise<unknown> };

/** Where a request comes from. One of this server has no pairing. */
export type RequestOrigin = { requestId?: string; pairing?: string };

type StateChange = RequestOrigin & {
  command: 'start' | 'stop' | 'restart' | 'uninstall' | 'reset' | 'restore';
  during: AppStatus;
  success?: AppStatus;
  /** Without one the app keeps the status it had. */
  failure?: AppStatus;
  payload?: (app: App) => Partial<AppEvent> | { filename: string };
};

@Injectable()
export class AppStateHandler {
  constructor(
    private readonly appRepository: AppsRepository,
    private readonly appEventsQueue: AppEventsQueue,
    private readonly statusManager: StatusManagerService,
  ) {}

  start(appUrn: AppUrn, { skipPull, ...origin }: RequestOrigin & { skipPull?: boolean } = {}) {
    return this.change(appUrn, {
      command: 'start',
      during: 'starting',
      success: 'running',
      failure: 'stopped',
      ...origin,
      payload: (app) => ({ form: { ...app.config, skipPull } }),
    });
  }

  stop(appUrn: AppUrn, origin?: RequestOrigin) {
    return this.change(appUrn, { command: 'stop', during: 'stopping', success: 'stopped', failure: 'running', ...origin });
  }

  restart(appUrn: AppUrn, skipPull?: boolean, origin?: RequestOrigin) {
    return this.change(appUrn, {
      command: 'restart',
      during: 'restarting',
      success: 'running',
      failure: 'stopped',
      ...origin,
      payload: (app) => ({ form: { ...app.config, skipPull } }),
    });
  }

  uninstall(appUrn: AppUrn, removeBackups: boolean, origin?: RequestOrigin) {
    return this.change(appUrn, {
      command: 'uninstall',
      during: 'uninstalling',
      failure: 'stopped',
      ...origin,
      payload: (app) => ({ appId: app.id, removeBackups }),
    });
  }

  reset(appUrn: AppUrn) {
    return this.change(appUrn, { command: 'reset', during: 'resetting', payload: ({ status }) => ({ wasRunning: status === 'running' }) });
  }

  async restore(appUrn: AppUrn, filename: string) {
    if (!filename) throw new TranslatableError('SYSTEM_ERROR_INVALID_BODY', undefined, HttpStatus.BAD_REQUEST);
    return this.change(appUrn, {
      command: 'restore',
      during: 'restoring',
      payload: ({ status }) => ({ filename, wasRunning: status === 'running' }),
    });
  }

  /** For an operation whose caller may not wait any more. */
  async show(appUrn: AppUrn, status: AppStatus) {
    const app = await this.appRepository.getAppByUrn(appUrn);
    if (app && app.status !== status) await this.statusManager.transitionTo(app.id, appUrn, status);
  }

  private async change(appUrn: AppUrn, { command, during, success, failure, payload, pairing, requestId = randomUUID() }: StateChange) {
    const app = await this.appRepository.getAppByUrn(appUrn);
    if (!app) throw new TranslatableError('APP_ERROR_APP_NOT_FOUND', { id: appUrn }, HttpStatus.NOT_FOUND);
    await this.statusManager.transitionTo(app.id, appUrn, during);

    const finished = this.appEventsQueue
      .publish({ command, appUrn, requestId, form: app.config, ...(pairing ? { pairing } : {}), ...payload?.(app) })
      .then(async (result) => {
        const { message } = result;
        // Its worker can still be busy with this, or already recorded the outcome.
        if ('operationBlocked' in result && result.operationBlocked)
          this.statusManager.emitEvent({ appUrn, event: `${command}_error`, error: message });
        else if ('settled' in result && result.settled) return;
        else if (!result.success)
          await this.statusManager.emitError({
            appId: app.id,
            appUrn,
            event: `${command}_error`,
            status: ('statePreserved' in result && result.statePreserved) || !failure ? app.status : failure,
            error: message ?? 'Unknown error',
          });
        else if (success)
          await this.statusManager.emitSuccess({
            appId: app.id,
            appUrn,
            event: `${command}_success`,
            status: success,
            ...(success === 'running' ? { clearPendingRestart: true } : {}),
          });
        else this.statusManager.emitEvent({ appUrn, event: `${command}_success` });
      });
    return { requestId, finished };
  }
}
