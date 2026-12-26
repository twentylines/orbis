import { abandonFailedInstall, releaseNeverStartedInstall, reconcileFreshInstall, undoFailedInstall } from './commands/resume-fresh-install';
import { Inject, Injectable } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import type Dockerode from 'dockerode';
import { DockerService } from '../docker/docker.service';
import { DOCKERODE } from '../docker/docker.module';
import type { AppUrn } from '@runtipi/common/types';
import type { AppEventFormInput, appEventSchema } from '../queue/entities/app-events';
import { BackupAppCommand } from './commands/backup-app-command';
import { GenerateAppEnvCommand } from './commands/generate-env-command';
import { InstallAppCommand } from './commands/install-app-command';
import type { ReplaceDelivery } from './commands/replace-app-data';
import { ResetAppCommand } from './commands/reset-app-command';
import { RestartAppCommand } from './commands/power-app-commands';
import { RestoreAppCommand } from './commands/restore-app-command';
import { StartAppCommand } from './commands/power-app-commands';
import { StopAppCommand } from './commands/power-app-commands';
import { UninstallAppCommand } from './commands/uninstall-app-command';
import { UpdateAppCommand } from './commands/update-app-command';
import { AppsRepository } from '../apps/apps.repository';
import { TasksService } from '../tasks/tasks.service';
import { ConfigurationService } from '@/core/config/configuration.service';
import { hasInstallRequestHold, readInstallHold, type InstallRequestOwnership } from './install-request-receipt';
import { reconcileAppUpdateCommit, resumeAppUpdate } from './commands/resume-app-update';
import type { AppJobContext } from './services/app-job.service';
import type { AppJobRecord } from './services/app-job.store';
import { CutOffOperation } from './commands/settle-app-update';
import { stopAppContainers } from '../docker/app-containers';

@Injectable()
export class AppLifecycleCommandFactory {
  constructor(
    private readonly moduleRef: ModuleRef,
    @Inject(DOCKERODE) private readonly docker: Dockerode,
  ) {}

  takeFailureLog(appUrn: typeof appEventSchema.infer.appUrn) {
    return this.moduleRef.get(DockerService, { strict: false }).takeFailureLog(appUrn);
  }

  discardResetAppUpdate(appUrn: typeof appEventSchema.infer.appUrn) {
    return this.moduleRef.get(DockerService, { strict: false }).discardResetAppUpdate(appUrn);
  }

  createCommand(eventData: typeof appEventSchema.infer, ownership?: InstallRequestOwnership, job?: AppJobContext, delivery?: ReplaceDelivery) {
    const command = this.createUncheckedCommand(eventData, ownership, delivery);
    if (job) command.setJobContext(job);
    command.setProgressReporter(async (phase, percent) => {
      try {
        const tasks = this.moduleRef.get(TasksService, { strict: false });
        if (percent === undefined) await tasks.progress(eventData, phase);
        else tasks.downloaded(eventData.requestId, percent);
      } catch {
        // A reporting failure cannot change the outcome of lifecycle work.
      }
    });
    return {
      execute: async (appUrn: typeof eventData.appUrn, form: typeof eventData.form) => {
        const service = this.moduleRef.get(DockerService, { strict: false });
        service.takeFailureLog(appUrn);
        if (eventData.command === 'uninstall' && eventData.appUrn === appUrn) {
          const { dataDir } = this.moduleRef.get(ConfigurationService, { strict: false }).get('directories');
          const unfinished = await hasInstallRequestHold(dataDir, appUrn).catch(() => true);
          const app = unfinished ? await this.moduleRef.get(AppsRepository, { strict: false }).getAppByUrn(appUrn) : undefined;
          if (command instanceof UninstallAppCommand && unfinished) {
            // The row of a custom app can be much older than its install.
            const hold = await readInstallHold(dataDir, appUrn).catch(() => null);
            command.unfinishedSince = hold?.since ?? app?.createdAt ?? Number.POSITIVE_INFINITY;
          }
          let unreadable = false;
          const guard = await (async () => service.readAppImageUpdateGuard(appUrn))().catch(() => {
            unreadable = true;
            return null;
          });
          if (guard?.version === 2 && unfinished) {
            const install = [this.moduleRef, this.docker, appUrn, guard.requestId, guard.id] as const;
            const released =
              guard.phase === 'activation-attempted' &&
              (await releaseNeverStartedInstall(...install).then(
                () => true,
                () => false,
              ));
            if (!released) {
              await abandonFailedInstall(...install).catch((error) => {
                // The uninstall below removes the same things, also when an earlier attempt already removed some of them.
                if (app?.status !== 'uninstalling') throw error;
              });
            }
          }
          if (guard || unreadable) await service.discardFailedAppUpdate(appUrn);
        }
        if (eventData.command === 'stop') return this.stop(command, appUrn, form);
        // A backup takes the place of whatever an update left halfway.
        if (eventData.command !== 'restore') await service.requireAppImagePinUpdate(appUrn);
        return command.execute(appUrn, form);
      },
    };
  }

  /** Stopping works even when the files of the app cannot be used. */
  private async stop(command: ReturnType<AppLifecycleCommandFactory['createUncheckedCommand']>, appUrn: AppUrn, form: AppEventFormInput) {
    const service = this.moduleRef.get(DockerService, { strict: false });
    const stopped = await service.requireAppImagePinUpdate(appUrn).then(
      () => command.execute(appUrn, form),
      (error) => ({ success: false, message: String(error) }),
    );
    if (stopped.success) return stopped;
    return stopAppContainers(this.docker, appUrn).then(
      async () => {
        await this.cutOff(appUrn, null).rememberStopped();
        return { success: true, message: `App ${appUrn} stopped successfully` };
      },
      () => stopped,
    );
  }

  cutOff(appUrn: AppUrn, began: AppJobRecord | null) {
    return new CutOffOperation(this.moduleRef, this.docker, appUrn, began);
  }

  reconcileInstall(eventData: Pick<typeof appEventSchema.infer, 'appUrn' | 'requestId' | 'form'>, verifyOnly = false) {
    return reconcileFreshInstall({ moduleRef: this.moduleRef, docker: this.docker, ...eventData, verifyOnly });
  }

  undoInstall({ appUrn, requestId }: Pick<typeof appEventSchema.infer, 'appUrn' | 'requestId'>) {
    return undoFailedInstall(this.moduleRef, this.docker, appUrn, requestId);
  }

  reconcileUpdate(eventData: Extract<typeof appEventSchema.infer, { command: 'update' }>) {
    return reconcileAppUpdateCommit({ moduleRef: this.moduleRef, appUrn: eventData.appUrn, requestId: eventData.requestId, form: eventData.form });
  }

  resumeUpdate(eventData: Extract<typeof appEventSchema.infer, { command: 'update' }>) {
    return resumeAppUpdate({
      moduleRef: this.moduleRef,
      docker: this.docker,
      appUrn: eventData.appUrn,
      requestId: eventData.requestId,
      form: eventData.form,
      performBackup: eventData.performBackup,
      report: async (phase) => {
        try {
          await this.moduleRef.get(TasksService, { strict: false }).progress(eventData, phase);
        } catch {
          /* Reporting has no activation authority. */
        }
      },
    });
  }

  private createUncheckedCommand(eventData: typeof appEventSchema.infer, ownership?: InstallRequestOwnership, delivery?: ReplaceDelivery) {
    const command = eventData.command;

    switch (command) {
      case 'install':
        return new InstallAppCommand(this.moduleRef, this.docker, eventData.requestId, ownership, eventData.previous);
      case 'start':
        return new StartAppCommand(this.moduleRef, this.docker, eventData.requestId);
      case 'stop':
        return new StopAppCommand(this.moduleRef, this.docker);
      case 'restart':
        return new RestartAppCommand(this.moduleRef, this.docker, eventData.requestId);
      case 'uninstall':
        return new UninstallAppCommand(this.moduleRef, this.docker, eventData.removeBackups ?? false);
      case 'reset':
        return new ResetAppCommand(this.moduleRef, this.docker, eventData, delivery);
      case 'backup':
        return new BackupAppCommand(this.moduleRef, this.docker);
      case 'restore':
        return new RestoreAppCommand(this.moduleRef, this.docker, eventData, delivery);
      case 'generate_env':
        return new GenerateAppEnvCommand(this.moduleRef, this.docker, eventData.settingsBinding);
      case 'update':
        return new UpdateAppCommand(this.moduleRef, this.docker, eventData.performBackup, eventData.requestId, eventData.accessConfirmation);
      default:
        throw new Error(`Unknown command: ${command}`);
    }
  }
}
