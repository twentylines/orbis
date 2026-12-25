import { isRecord } from '@/common/values';
import path from 'node:path';
import { Inject, Injectable } from '@nestjs/common';
import { LocalTlsService } from './core/local-tls/local-tls.service';
import { CacheService, ONE_DAY_IN_SECONDS } from './core/cache/cache.service';
import { ConfigurationService } from './core/config/configuration.service';
import { DatabaseService } from './core/database/database.service';
import { FilesystemService } from './core/filesystem/filesystem.service';
import { LoggerService } from './core/logger/logger.service';
import { AppLifecycleService } from './modules/app-lifecycle/app-lifecycle.service';
import { AppStatusSyncService } from './modules/app-lifecycle/app-status-sync.service';
import { AppStoreService } from './modules/app-stores/app-store.service';
import { createOpenFolder } from './modules/apps/app-data-permissions';
import { MarketplaceService } from './modules/marketplace/marketplace.service';
import { RepoEventsQueue } from './modules/queue/entities/repo-events';
import { SystemEventsQueue } from './modules/queue/entities/system-events';
import { DOCKERODE } from './modules/docker/docker.module';
import Dockerode from 'dockerode';
import { GithubService } from './utils/github/github.service';
import YAML from 'yaml';
import { forgetAppChanges } from './common/app-changes';
import { backupMaintenanceActive } from './common/backup-maintenance';
import { ResetService } from './modules/system-reset/reset.service';

@Injectable()
export class AppService {
  private catalogueRefreshPending = false;
  constructor(
    private readonly cache: CacheService,
    private readonly configuration: ConfigurationService,
    private readonly logger: LoggerService,
    private readonly repoQueue: RepoEventsQueue,
    private readonly systemEventsQueue: SystemEventsQueue,
    private readonly filesystem: FilesystemService,
    private readonly appStoreService: AppStoreService,
    private readonly marketplaceService: MarketplaceService,
    private readonly databaseService: DatabaseService,
    private readonly appLifecycleService: AppLifecycleService,
    private readonly appStatusSyncService: AppStatusSyncService,
    private readonly githubService: GithubService,
    private readonly reset: ResetService,
    private readonly localTls: LocalTlsService,
    @Inject(DOCKERODE) private docker: Dockerode,
  ) {}

  public async bootstrap() {
    await forgetAppChanges().catch((error) => this.logger.error('Markers of earlier app changes could not be removed.', error));
    await this.databaseService.migrate();
    await this.reset.resumePending();
    const waiting = await this.appLifecycleService.resumeUnfinished();
    try {
      await this.docker.pruneNetworks({ filters: { label: ['orbis.managed=true'] } });

      const { version, userSettings, __prod__, architecture } = this.configuration.getConfig();
      this.logger.info('Log level', userSettings.logLevel);
      this.logger.debug('Starting server', { version, architecture, logLevel: userSettings.logLevel });

      await this.logger.flush();

      this.logger.info(`Running version: ${process.env.TIPI_VERSION}`);

      if (this.cache.get('buster') !== version) {
        this.logger.info('Clearing cache...');
        this.cache.clearExceptSessions();
        this.cache.set('buster', version, ONE_DAY_IN_SECONDS * 365);
      }

      await this.appStoreService.migrateLegacyRepo();
      await this.marketplaceService.initialize({ refreshRepositories: false });

      // Every 15 minutes, check for updates to the apps repo
      if (__prod__) {
        this.repoQueue.publishRepeatable({ command: 'update_all' }, '*/15 * * * *');
      }
      this.systemEventsQueue.publishRepeatable({ command: 'sync_app_statuses' }, '*/5 * * * *');

      await this.copyAssets();
      await this.generateTlsCertificates({ localDomain: userSettings.localDomain });

      // Reconcile persisted app states before the dashboard serves its first status list.
      await this.appStatusSyncService.syncAllAppStatuses(waiting);
      this.catalogueRefreshPending = true;
    } catch (e) {
      this.logger.error(e);
    }
  }

  public refreshCatalogueAfterListen(): void {
    void this.appLifecycleService.finishAppsAfterStart();
    if (!this.catalogueRefreshPending) return;
    this.catalogueRefreshPending = false;
    if (backupMaintenanceActive()) return;
    void this.repoQueue.publish({ command: 'update_all' }).then(
      (result) => {
        if (!result.success) this.logger.warn('The app catalogue refresh failed. Using the retained catalogue.');
      },
      () => this.logger.warn('The app catalogue refresh could not start. Using the retained catalogue.'),
    );
  }

  public getVersion() {
    return this.githubService.getCachedReleaseNews(this.configuration.getConfig().version);
  }

  public refreshReleaseNews() {
    return this.githubService.refreshReleaseNews();
  }

  public async copyAssets() {
    const { directories, userSettings } = this.configuration.getConfig();
    const { appDir, dataDir, appDataDir } = directories;

    const assetsFolder = path.join(appDir, 'assets');

    this.logger.info('Creating traefik folders');

    await this.filesystem.createDirectories([
      path.join(dataDir, 'traefik', 'dynamic'),
      path.join(dataDir, 'traefik', 'shared'),
      path.join(dataDir, 'traefik', 'tls'),
    ]);

    if (userSettings.persistTraefikConfig) {
      this.logger.warn('Skipping the copy of traefik files because persistTraefikConfig is set to true');
    } else {
      this.logger.info('Copying traefik files');
      await this.writeTraefikConfig(path.join(assetsFolder, 'traefik', 'traefik.yml'), path.join(dataDir, 'traefik', 'traefik.yml'));
      await this.filesystem.copyFile(
        path.join(assetsFolder, 'traefik', 'dynamic', 'dynamic.yml'),
        path.join(dataDir, 'traefik', 'dynamic', 'dynamic.yml'),
      );
    }

    // Create base folders
    this.logger.info('Creating base folders');
    await this.filesystem.createDirectories([
      path.join(dataDir, 'apps'),
      path.join(dataDir, 'state'),
      path.join(dataDir, 'repos'),
      path.join(dataDir, 'backups'),
      path.join(appDataDir),
    ]);

    // Create media folders
    this.logger.info('Creating media folders');
    const media = path.join(dataDir, 'media');
    const stages = ['watch', 'complete', 'incomplete'];
    const kinds = ['books', 'comics', 'movies', 'music', 'tv', 'podcasts', 'images', 'roms'];
    await this.filesystem.createDirectory(media);
    // A folder that somebody replaced with a link still gets what is missing in it, with the usual rights.
    for (const folder of [
      ...['torrents', 'usenet', 'downloads'].flatMap((source) => stages.map((stage) => `${source}/${stage}`)),
      ...kinds.map((kind) => `data/${kind}`),
    ])
      await createOpenFolder(media, folder).catch(() => this.filesystem.createDirectory(path.join(media, folder)));
  }

  private async writeTraefikConfig(src: string, dest: string) {
    const config = await this.filesystem.readTextFile(src);
    if (!config) {
      await this.filesystem.copyFile(src, dest);
      return;
    }

    const parsed = YAML.parse(config) as {
      entryPoints?: Record<string, { forwardedHeaders?: unknown }>;
    };
    const { trustedProxyIps } = this.configuration.get('traefik');

    for (const entrypoint of ['web', 'websecure']) {
      parsed.entryPoints ??= {};
      parsed.entryPoints[entrypoint] ??= {};
      const entryPoint = parsed.entryPoints[entrypoint];

      const currentForwardedHeaders = entryPoint.forwardedHeaders;
      if (!trustedProxyIps.length) {
        if (isRecord(currentForwardedHeaders)) {
          delete (currentForwardedHeaders as { trustedIPs?: string[] }).trustedIPs;
          if (Object.keys(currentForwardedHeaders).length === 0) {
            delete entryPoint.forwardedHeaders;
          }
        }
        continue;
      }

      if (!isRecord(currentForwardedHeaders)) {
        entryPoint.forwardedHeaders = {};
      }

      const forwardedHeaders = entryPoint.forwardedHeaders as { trustedIPs?: string[] } & Record<string, unknown>;
      forwardedHeaders.trustedIPs = [...new Set(trustedProxyIps)];
    }

    await this.filesystem.writeTextFile(dest, YAML.stringify(parsed), 0o644);
  }

  /**
   * Given a domain, generates the TLS certificates for it to be used with Traefik
   *
   * @param {string} data.domain The domain to generate the certificates for
   */
  public generateTlsCertificates = async (data: { localDomain?: string }) => {
    try {
      await this.localTls.ensure(data.localDomain);
    } catch (error) {
      this.logger.error(error);
    }
  };
}
