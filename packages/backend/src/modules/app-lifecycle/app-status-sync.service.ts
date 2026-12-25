import { LoggerService } from '@/core/logger/logger.service';
import { SSEService } from '@/core/sse/sse.service';
import type { AsyncMutex } from '@/utils/mutex/async-mutex';
import { APP_ASYNC_MUTEX } from '@/utils/mutex/mutex.module';
import { Inject, Injectable } from '@nestjs/common';
import type { AppUrn } from '@runtipi/common/types';
import type Dockerode from 'dockerode';
import { DOCKERODE } from '../docker/docker.module';
import { awaitedHelpers, hasFinished } from '../docker/finished-containers';
import { AppsRepository, newInstallation } from '../apps/apps.repository';
import type { AppStatus } from '@/core/database/drizzle/types';
import { SystemEventsQueue } from '../queue/entities/system-events';
import { ConfigurationService } from '@/core/config/configuration.service';
import { AppJobService } from './services/app-job.service';
import { appsAreMoved } from '@/common/app-changes';
import { readInstallHold } from './install-request-receipt';

const TRANSITIONAL_STATES: AppStatus[] = [
  'installing',
  'uninstalling',
  'stopping',
  'starting',
  'updating',
  'resetting',
  'restarting',
  'backing_up',
  'restoring',
];

@Injectable()
export class AppStatusSyncService {
  constructor(
    private readonly logger: LoggerService,
    private readonly appRepository: AppsRepository,
    private readonly sseService: SSEService,
    private readonly systemEventsQueue: SystemEventsQueue,
    private readonly configuration: ConfigurationService,
    @Inject(DOCKERODE) private readonly docker: Dockerode,
    @Inject(APP_ASYNC_MUTEX) private readonly mutex: AsyncMutex,
    private readonly jobs: AppJobService,
  ) {
    if (this.configuration.get('userSettings').eventsTimeout > 5) {
      this.logger.warn(
        `You have set a high events timeout of ${this.configuration.get('userSettings').eventsTimeout} minutes. Consider lowering if app status syncs are not occurring as expected.`,
      );
    }

    this.systemEventsQueue.onEvent(async (data, reply) => {
      if (data.command === 'sync_app_statuses') {
        const result = await this.syncAllAppStatuses();
        await reply(result);
      }
    });
  }

  /** Its worker has not begun, however long the queue is. */
  private async isInstallQueued(appUrn: AppUrn) {
    const hold = await readInstallHold(this.configuration.get('directories').dataDir, appUrn).catch(() => null);
    return hold?.phase === 'pending';
  }

  /** Whether everything of an app that does not run any more is a helper that did its work. */
  private async onlyHelpersEnded(ended: string[], containers: Dockerode.ContainerInfo[]) {
    const awaited = awaitedHelpers(containers.map(({ Labels }) => Labels));
    if (!awaited.size) return false;
    const inspected = await Promise.all(ended.map((id) => this.docker.getContainer(id).inspect())).catch(() => undefined);
    return inspected?.every((container) => hasFinished(container, awaited)) ?? false;
  }

  /** `waiting` names the apps that a command waits for, when Orbis just started. No other app is in the middle of anything then. */
  async syncAllAppStatuses(waiting?: ReadonlySet<AppUrn>) {
    try {
      this.logger.debug('Starting app status sync');

      const apps = await this.appRepository.getApps();
      if (await appsAreMoved())
        return { success: true, message: 'The app data is being moved', syncedCount: 0, skippedCount: apps.length, totalApps: apps.length };
      const containers = await this.docker.listContainers({
        all: true,
        filters: { label: ['runtipi.managed=true'] },
      });

      const dockerStatusMap = new Map<string, { running: number; total: number; ended: string[] }>();

      for (const container of containers) {
        const appUrn = container.Labels?.['runtipi.appurn'];
        if (!appUrn) continue;

        if (!dockerStatusMap.has(appUrn)) {
          dockerStatusMap.set(appUrn, { running: 0, total: 0, ended: [] });
        }

        const status = dockerStatusMap.get(appUrn);
        if (status) {
          status.total++;
          if (container.State === 'running') status.running++;
          else if (container.State === 'exited') status.ended.push(container.Id);
        }
      }

      let syncedCount = 0;
      let skippedCount = 0;

      for (const app of apps) {
        const appUrn: AppUrn = `${app.appName}:${app.appStoreSlug}` as AppUrn;
        if (this.mutex.resourceLocks.has(appUrn)) {
          skippedCount++;
          continue;
        }

        // The boot snapshot is already authoritative for a no-op. Only a
        // proposed change needs the durable job and row checks under lock.
        const dockerStatus = dockerStatusMap.get(appUrn);
        const runs =
          dockerStatus &&
          (dockerStatus.running === dockerStatus.total ||
            (dockerStatus.running > 0 &&
              dockerStatus.running + dockerStatus.ended.length === dockerStatus.total &&
              (await this.onlyHelpersEnded(dockerStatus.ended, containers))));
        const newStatus: AppStatus = runs ? 'running' : 'stopped';
        // A custom app that is not installed has no containers.
        if (app.status === newStatus || (app.status === 'missing' && !dockerStatus)) continue;

        const release = await this.mutex.acquire(appUrn);
        try {
          // An operation that ended halfway keeps its app from being used, but a status that never settles would hide Uninstall as well.
          if (await this.jobs.hasUnsettledJob(appUrn, !waiting?.has(appUrn))) {
            skippedCount++;
            continue;
          }
          const current = await this.appRepository.getAppByUrn(appUrn);
          if (
            !current ||
            current.id !== app.id ||
            current.createdAt !== app.createdAt ||
            current.version !== app.version ||
            current.status !== app.status ||
            current.updatedAt !== app.updatedAt
          ) {
            skippedCount++;
            continue;
          }

          const isTransitional = TRANSITIONAL_STATES.includes(app.status);
          if (isTransitional) {
            const timeSinceUpdate = Math.floor(Date.now() / 1000) - app.updatedAt;

            const queued = app.status === 'installing' && (await this.isInstallQueued(appUrn));
            if (queued || ((!waiting || waiting.has(appUrn)) && timeSinceUpdate < this.configuration.get('userSettings').eventsTimeout * 60)) {
              this.logger.debug(`Skipping ${appUrn} - in recent transitional state '${app.status}'`);
              skippedCount++;
              continue;
            }
            if (!waiting)
              this.logger.warn(`App ${appUrn} stuck in '${app.status}' for ${Math.round(timeSinceUpdate / 60)} minutes, forcing status sync`);
          }

          if (dockerStatus && dockerStatus.running > 0 && newStatus === 'stopped') {
            this.logger.warn(`App ${appUrn} has mixed container states: ${dockerStatus.running}/${dockerStatus.total} running`);
          }
          if (app.status === 'installing') {
            if (!(await this.appRepository.finishInstallReservation(app, newStatus))) {
              skippedCount++;
              continue;
            }
          } else {
            await this.appRepository.updateAppById(app.id, {
              status: newStatus,
              ...(app.status === 'missing' ? { createdAt: newInstallation(app) } : {}),
            });
          }
          this.sseService.emit('app', { event: 'status_change', appUrn, appStatus: newStatus });
          this.logger.info(`Synced ${appUrn}: '${app.status}' -> '${newStatus}'`);
          syncedCount++;
        } finally {
          release();
        }
      }

      this.logger.debug(`App status sync completed: ${syncedCount} synced, ${skippedCount} skipped`);

      return {
        success: true,
        message: `Synced ${syncedCount} apps`,
        syncedCount,
        skippedCount,
        totalApps: apps.length,
      };
    } catch (error) {
      this.logger.error('Error during app status sync:', error);

      return {
        success: false,
        message: `Error during sync: ${String(error)}`,
        syncedCount: 0,
        skippedCount: 0,
        totalApps: 0,
      };
    }
  }
}
