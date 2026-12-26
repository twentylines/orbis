import fs from 'node:fs';
import { EOL } from 'node:os';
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
import { forgetAppChanges } from './common/app-changes';
import { traefikConfig } from './common/helpers/traefik-config';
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

    await this.prepareTraefikAssets(assetsFolder, dataDir, userSettings.persistTraefikConfig);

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
    for (const folder of [
      ...['torrents', 'usenet', 'downloads'].flatMap((source) => stages.map((stage) => `${source}/${stage}`)),
      ...kinds.map((kind) => `data/${kind}`),
    ])
      await createOpenFolder(media, folder).catch((error) => this.logger.warn(`Could not prepare media/${folder}.`, error));
  }

  private async isReadOnlyDirectory(dirPath: string): Promise<boolean> {
    try {
      await fs.promises.access(this.filesystem.getSafeFilePath(dirPath), fs.constants?.W_OK ?? 2);
      return false;
    } catch (error) {
      return (error as NodeJS.ErrnoException | null)?.code === 'EROFS';
    }
  }

  private async desiredTraefikConfig(src: string): Promise<string | null> {
    const config = await this.filesystem.readTextFile(src);
    if (!config) return null;
    const { trustedProxyIps } = this.configuration.get('traefik');
    return traefikConfig(config, trustedProxyIps);
  }

  private async prepareTraefikAssets(assetsFolder: string, dataDir: string, persistTraefikConfig: boolean) {
    const traefikDir = path.join(dataDir, 'traefik');
    const folders = ['dynamic', 'shared', 'tls'].map((name) => ({ name, full: path.join(traefikDir, name) }));
    const configSrc = path.join(assetsFolder, 'traefik', 'traefik.yml');
    const configDest = path.join(traefikDir, 'traefik.yml');
    const dynamicSrc = path.join(assetsFolder, 'traefik', 'dynamic', 'dynamic.yml');
    const dynamicDest = path.join(traefikDir, 'dynamic', 'dynamic.yml');

    if (await this.isReadOnlyDirectory(traefikDir)) {
      const skipped: string[] = [];
      for (const folder of folders) {
        if (!(await this.filesystem.isDirectory(folder.full))) skipped.push(folder.name);
      }
      if (!persistTraefikConfig) {
        const desiredConfig = await this.desiredTraefikConfig(configSrc);
        if (desiredConfig !== null) {
          const existingConfig = await this.filesystem.readTextFile(configDest);
          if (existingConfig !== `${desiredConfig}${EOL}` && existingConfig !== desiredConfig) skipped.push('traefik.yml');
        }
        const [sourceDynamic, existingDynamic] = await Promise.all([
          this.filesystem.readTextFile(dynamicSrc),
          this.filesystem.readTextFile(dynamicDest),
        ]);
        if (sourceDynamic !== null && existingDynamic !== sourceDynamic) skipped.push('dynamic/dynamic.yml');
      }
      if (skipped.length) {
        this.logger.warn(
          `Traefik directory ${traefikDir} is mounted read-only; skipped updating ${skipped.join(', ')}. Mount /data/traefik read-write to let Orbis manage Traefik files and local TLS certificates.`,
        );
      }
      return;
    }

    this.logger.info('Creating traefik folders');
    for (const folder of folders) {
      await this.filesystem.createDirectory(folder.full);
    }

    if (persistTraefikConfig) {
      this.logger.warn('Skipping the copy of traefik files because persistTraefikConfig is set to true');
    } else {
      this.logger.info('Copying traefik files');
      await this.writeTraefikConfig(configSrc, configDest);
      await this.syncTraefikFile(dynamicSrc, dynamicDest);
    }
  }

  private async writeTraefikConfig(src: string, dest: string) {
    const desired = await this.desiredTraefikConfig(src);
    if (!desired) {
      await this.filesystem.copyFile(src, dest);
      return;
    }

    const existing = await this.filesystem.readTextFile(dest);
    if (existing === `${desired}${EOL}` || existing === desired) return;
    await this.filesystem.writeTextFile(dest, desired, 0o644);
  }

  private async syncTraefikFile(src: string, dest: string) {
    const [source, existing] = await Promise.all([this.filesystem.readTextFile(src), this.filesystem.readTextFile(dest)]);
    if (source !== null && existing === source) return;
    await this.filesystem.copyFile(src, dest);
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
      if ((error as NodeJS.ErrnoException | null)?.code === 'EROFS') {
        this.logger.error(
          `Local TLS storage is read-only; could not create or renew certificates for ${data.localDomain ?? 'the local domain'}. Mount /data/traefik read-write to manage local HTTPS certificates.`,
        );
        return;
      }
      this.logger.error(error);
    }
  };
}
