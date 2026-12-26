import { randomUUID } from 'node:crypto';
import { LoggerService } from '@/core/logger/logger.service';
import { AppsRepository } from '@/modules/apps/apps.repository';
import type { AppEvent, AppEventFormInput } from '@/modules/queue/entities/app-events';
import type { QueueDelivery } from '@/modules/queue/pg-queue';
import { TasksService } from '@/modules/tasks/tasks.service';
import { failureReason } from '@/modules/tasks/task-failure';
import { DockerService } from '@/modules/docker/docker.service';
import type { ModuleRef } from '@nestjs/core';
import type { AppUrn } from '@runtipi/common/types';
import type Dockerode from 'dockerode';
import { StatusManagerService } from '../services/status-manager.service';
import { AppLifecycleCommand } from './command';
import { StartAppCommand } from './power-app-commands';

export type ReplaceDelivery = Partial<Pick<QueueDelivery, 'checkpoint' | 'saveCheckpoint'>> & {
  /** An earlier attempt had begun. */
  resumed?: boolean;
  /** Something else has worked on the app since then, so it is no longer ours to change. */
  superseded?: boolean;
  /** The files had already been replaced when that attempt was interrupted. */
  replaced?: boolean;
};
/** `unusable` keeps the app stopped, because its data is incomplete. */
export type ReplaceOutcome = { success: boolean; message: string; unusable?: boolean };

/** The app is stopped while its data is replaced. The worker itself brings it back, as nobody else may be left to do so. */
export abstract class ReplaceAppDataCommand extends AppLifecycleCommand {
  constructor(
    moduleRef: ModuleRef,
    docker: Dockerode,
    protected readonly event: Extract<AppEvent, { wasRunning?: boolean }>,
    protected readonly delivery: ReplaceDelivery = {},
  ) {
    super(moduleRef, docker);
  }

  protected abstract replace(appUrn: AppUrn, form: AppEventFormInput): Promise<ReplaceOutcome>;
  protected abstract resume(appUrn: AppUrn, form: AppEventFormInput): Promise<ReplaceOutcome>;

  protected containers(appUrn: AppUrn) {
    return this.docker.listContainers({ all: true, filters: { label: [`com.docker.compose.project=${appUrn.replace(':', '_')}`] } });
  }

  public async execute(appUrn: AppUrn, form: AppEventFormInput) {
    const outcome = this.delivery.resumed ? await this.resume(appUrn, form) : await this.replace(appUrn, form);
    if (!this.delivery.superseded) await this.bringBack(appUrn, outcome);
    return { success: outcome.success, message: outcome.message, settled: true };
  }

  private async bringBack(appUrn: AppUrn, { success, message, unusable }: ReplaceOutcome) {
    const { command, wasRunning } = this.event;
    const statuses = this.moduleRef.get(StatusManagerService, { strict: false });
    const app = await this.moduleRef.get(AppsRepository, { strict: false }).getAppByUrn(appUrn);
    if (!app) return;
    const tasks = this.moduleRef.get(TasksService, { strict: false });
    const task = { requestId: randomUUID(), appUrn, command: 'start' as const };
    const start = wasRunning && !unusable ? new StartAppCommand(this.moduleRef, this.docker, task.requestId) : undefined;
    const started = await start?.execute(appUrn, app.config);
    const running = started?.success || (started && (await this.containers(appUrn)).some(({ State }) => State === 'running'));
    const now = { appId: app.id, appUrn, status: running ? ('running' as const) : ('stopped' as const) };
    // What happened to the data stays true if this cannot be saved. The regular check of the apps corrects their status.
    const report = (saving: Promise<void>) =>
      saving.catch((error) => this.moduleRef.get(LoggerService, { strict: false }).warn(`The status of ${appUrn} could not be saved.`, error));
    if (success)
      await report(statuses.emitSuccess({ ...now, event: `${command}_success` as 'restore_success', clearPendingRestart: started?.success }));
    else
      await report(
        statuses.emitError({
          ...now,
          event: `${command}_error` as 'restore_error',
          error: failureReason(message, app.config ?? {}) ?? 'The data of the app could not be replaced.',
        }),
      );
    if (!started) return;
    const error = failureReason(started.message, app.config ?? {}) ?? 'The app could not be started.';
    if (!started.success) await report(statuses.emitError({ ...now, event: 'start_error', error }));
    // An entry from before the start would look like later work of somebody else to a retry after a crash.
    await tasks.start(task);
    if (start?.changes?.length) await tasks.portChanges(task, start.changes);
    if (started.success) return tasks.finish(task, true);
    const log = this.moduleRef.get(DockerService, { strict: false }).takeFailureLog(appUrn);
    await tasks.finish(task, false, { error, log });
  }
}
