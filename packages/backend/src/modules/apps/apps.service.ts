import { TranslatableError } from '@/common/error/translatable-error';
import { createAppUrn } from '@/common/helpers/app-helpers';
import { pLimit } from '@/common/helpers/file-helpers';
import { ConfigurationService } from '@/core/config/configuration.service';
import { LoggerService } from '@/core/logger/logger.service';
import { Injectable } from '@nestjs/common';
import type { AppUrn } from '@runtipi/common/types';
import { hasInstallRequestHold } from '../app-lifecycle/install-request-receipt';
import { MarketplaceService } from '../marketplace/marketplace.service';
import { AppFilesManager } from './app-files-manager';
import { appSettingsRevision } from './app-settings-binding';
import { AppsRepository } from './apps.repository';

type AppList = Awaited<ReturnType<AppsRepository['getApps']>>;
const summaryMetadataLimit = 256;
const summaryMetadataFreshnessMs = 60_000;
type SummaryMetadata = {
  revision: string;
  expiresAt: number;
  result: ReturnType<AppsService['readAppMetadata']>;
};

@Injectable()
export class AppsService {
  private readonly hydrate = pLimit(10);
  private readonly summaryMetadata = new Map<AppUrn, SummaryMetadata>();

  constructor(
    private readonly appsRepository: AppsRepository,
    private readonly appFilesManager: AppFilesManager,
    private readonly logger: LoggerService,
    private readonly marketplaceService: MarketplaceService,
    private readonly config: ConfigurationService,
  ) {}

  private async readAppMetadata(appUrn: AppUrn, includeDescription: boolean) {
    const info = await this.appFilesManager.getInstalledAppInfo(appUrn, undefined, { includeDescription });
    if (!info) return null;
    const updateInfo = await this.marketplaceService.getAppUpdateInfo(appUrn).catch(() => null);
    return { info, updateInfo };
  }

  private async readSummaryMetadata(appUrn: AppUrn, version: number) {
    const file = await this.appFilesManager.installedAppInfoRevision(appUrn);
    if (!file) return this.readAppMetadata(appUrn, false);
    const revision = `${version}:${this.marketplaceService.getCatalogueRevision()}:${file}`;
    const previous = this.summaryMetadata.get(appUrn);
    if (previous?.revision === revision && previous.expiresAt > Date.now()) return previous.result;

    const entry: SummaryMetadata = { revision, expiresAt: Number.POSITIVE_INFINITY, result: this.readAppMetadata(appUrn, false) };
    this.summaryMetadata.delete(appUrn);
    this.summaryMetadata.set(appUrn, entry);
    if (this.summaryMetadata.size > summaryMetadataLimit) {
      const oldest = this.summaryMetadata.keys().next().value;
      if (oldest) this.summaryMetadata.delete(oldest);
    }

    try {
      const result = await entry.result;
      if (result?.updateInfo?.latestVersion) entry.expiresAt = Date.now() + summaryMetadataFreshnessMs;
      return result;
    } finally {
      if (!Number.isFinite(entry.expiresAt) && this.summaryMetadata.get(appUrn) === entry) this.summaryMetadata.delete(appUrn);
    }
  }

  /** An app whose install never finished cannot be updated, so no update is offered for it. */
  private async offeredUpdate<T extends { latestVersion: number }>(appUrn: AppUrn, version: number, update: T): Promise<T> {
    if (update.latestVersion <= version) return update;
    const unfinished = await hasInstallRequestHold(this.config.get('directories').dataDir, appUrn).catch(() => false);
    return unfinished ? { ...update, latestVersion: version } : update;
  }

  private async populateAppInfo(apps: AppList, includeDescription = true) {
    const populatedApps = await Promise.all(
      apps.map((app) =>
        this.hydrate(async () => {
          const appUrn = createAppUrn(app.appName, app.appStoreSlug);
          const result = includeDescription ? await this.readAppMetadata(appUrn, true) : await this.readSummaryMetadata(appUrn, app.version);
          if (!result) {
            this.logger.debug(`App ${app.id} not found in app files`);
            return null;
          }
          const localSubdomain = app.localSubdomain || appUrn.split(':').join('-');
          const updateInfo = await this.offeredUpdate(appUrn, app.version, result.updateInfo ?? { latestVersion: 0, latestDockerVersion: '0.0.0' });
          return {
            app,
            info: includeDescription ? result.info : structuredClone(result.info),
            metadata: { ...updateInfo, localSubdomain },
          };
        }),
      ),
    );

    return populatedApps.filter((app) => app !== null);
  }

  /**
   * Get the installed apps
   */
  public async getInstalledApps({ includeDescription = true } = {}) {
    return (await this.getInstalledInventory({ includeDescription })).installed;
  }

  public async getInstalledInventory({ includeDescription = true } = {}) {
    const apps = await this.appsRepository.getApps();
    const installed = await this.populateAppInfo(apps, includeDescription);
    return { installed, omitted: apps.length - installed.length };
  }

  public async getGuestDashboardApps() {
    if (!this.config.get('userSettings').guestDashboard) {
      return [];
    }

    this.logger.debug('Getting guest dashboard apps');
    const apps = await this.appsRepository.getGuestDashboardApps();
    this.logger.debug(`Got ${apps.length} guest dashboard apps`);

    return this.populateAppInfo(apps);
  }

  /** Runtime custody depends on the installed row, including while its metadata is moving. No catalogue fallback. */
  public getInstalledApp(appUrn: AppUrn) {
    return this.appsRepository.getAppByUrn(appUrn);
  }

  public async getApp(appUrn: AppUrn) {
    const app = await this.appsRepository.getAppByUrn(appUrn);
    // Read before the package, so that a store replaced in between is noticed when the installation is asked for.
    const repository = app ? undefined : await this.marketplaceService.getStoreIdentity(appUrn);
    const updateInfo = await this.marketplaceService.getAppUpdateInfo(appUrn).catch((_) => {
      return { latestVersion: 0, latestDockerVersion: '0.0.0' };
    });

    let info = await this.appFilesManager.getInstalledAppInfo(appUrn);

    const userCompose = await this.appFilesManager.getUserComposeFile(appUrn);
    const userEnv = await this.appFilesManager.getUserEnv(appUrn);
    const hasCustomConfig = Boolean(userCompose.content) || Boolean(userEnv.content);

    if (!info) {
      info = (await this.marketplaceService.getAppInfoFromAppStore(appUrn)) ?? null;
    }

    if (!info) {
      throw new TranslatableError('APP_ERROR_APP_NOT_FOUND', {}, 404);
    }

    const localSubdomain = app?.localSubdomain || appUrn.split(':').join('-');

    const metadata = {
      hasCustomConfig,
      localSubdomain,
      ...(app ? await this.offeredUpdate(appUrn, app.version, updateInfo) : updateInfo),
      ...(repository && { repository }),
    };

    return { app: app ? { ...app, settingsRevision: appSettingsRevision(app) } : null, info, metadata };
  }

  public async getRandomPort(tries = 3): Promise<number> {
    if (tries <= 0) {
      throw new Error('Failed to get random port after 3 tries');
    }

    const port = Math.floor(Math.random() * (65535 - 1025 + 1)) + 1025;
    const apps = await this.appsRepository.getAppsByPort(port);

    if (apps.length === 0) {
      return port;
    }

    return this.getRandomPort(tries - 1);
  }

  public async getAppComposeDiff(appUrn: AppUrn) {
    const app = await this.appsRepository.getAppByUrn(appUrn);
    if (!app) {
      throw new TranslatableError('APP_ERROR_APP_NOT_FOUND', {}, 404);
    }

    const [currentCompose, storeCompose] = await Promise.all([
      this.appFilesManager.getSourceDockerComposeYaml(appUrn),
      this.marketplaceService.getSourceDockerComposeYaml(appUrn),
    ]);

    return {
      ...('accessReview' in storeCompose && storeCompose.accessReview && { accessReview: storeCompose.accessReview }),
      current: currentCompose.content ? JSON.stringify(currentCompose.content, null, 2) : null,
      new: storeCompose.content ? JSON.stringify(storeCompose.content, null, 2) : null,
    };
  }

  public async getAppConfigDiff(appUrn: AppUrn) {
    const app = await this.appsRepository.getAppByUrn(appUrn);
    if (!app) {
      throw new TranslatableError('APP_ERROR_APP_NOT_FOUND', {}, 404);
    }

    const [currentConfig, storeConfig] = await Promise.all([
      this.appFilesManager.getConfigJson(appUrn),
      this.marketplaceService.getConfigJson(appUrn),
    ]);

    return {
      current: currentConfig.content ? JSON.stringify(currentConfig.content, null, 2) : null,
      new: storeConfig.content ? JSON.stringify(storeConfig.content, null, 2) : null,
    };
  }

  public async ignoreAppVersion(appUrn: AppUrn) {
    const app = await this.appsRepository.getAppByUrn(appUrn);

    if (!app) {
      throw new TranslatableError('APP_ERROR_APP_NOT_FOUND', {}, 404);
    }

    const { latestVersion } = await this.marketplaceService.getAppUpdateInfo(appUrn);

    await this.appsRepository.updateAppById(app.id, { ignoredVersion: latestVersion });

    this.logger.info(`Ignored version ${latestVersion} for app ${appUrn}`);
  }

  public async unignoreAppVersion(appUrn: AppUrn) {
    const app = await this.appsRepository.getAppByUrn(appUrn);

    if (!app) {
      throw new TranslatableError('APP_ERROR_APP_NOT_FOUND', {}, 404);
    }

    await this.appsRepository.updateAppById(app.id, { ignoredVersion: null });

    this.logger.info(`Unignored version for app ${appUrn}`);
  }
}
