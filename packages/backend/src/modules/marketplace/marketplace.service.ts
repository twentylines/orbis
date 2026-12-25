import type { SearchAppsDto } from './dto/marketplace.dto';
import type { Architecture } from '@/common/constants';
import { extractAppUrn } from '@/common/helpers/app-helpers';
import { notEmpty, pLimit } from '@/common/helpers/file-helpers';
import { ConfigurationService } from '@/core/config/configuration.service';
import { FilesystemService } from '@/core/filesystem/filesystem.service';
import { LoggerService } from '@/core/logger/logger.service';
import { Injectable, NotFoundException } from '@nestjs/common';
import { createSearchMatcher } from '@runtipi/common/search';
import type { AppUrn } from '@runtipi/common/types';
import { AppStoreFilesManager } from '../app-stores/app-store-files-manager';
import { AppStoreService, RESERVED_APP_STORE_SLUGS } from '../app-stores/app-store.service';

type AppList = Awaited<ReturnType<InstanceType<typeof MarketplaceService>['getAllAppFromStores']>>;

const sortApps = (a: AppList[number], b: AppList[number]) => a.urn.localeCompare(b.urn);
/** An app that cannot run here is only listed when someone looks for it, with the reason in its details. */
const installable = (app: AppList[number]) => app.compatibility?.supported !== false;
const filterApp =
  (architecture: Architecture) =>
  (app: AppList[number]): boolean => {
    if (app.deprecated) {
      return false;
    }

    if (!app.supported_architectures?.length) {
      return true;
    }

    return app.supported_architectures.includes(architecture);
  };

@Injectable()
export class MarketplaceService {
  private stores: Map<string, AppStoreFilesManager> = new Map();
  private catalogue?: {
    apps: AppList;
    stores: Map<string, AppStoreFilesManager>;
    revision: number;
    expiresAt: number;
  };
  private catalogueRefresh?: Promise<void>;
  private initialization = 0;
  private initialized = 0;

  constructor(
    private readonly configuration: ConfigurationService,
    private readonly filesystem: FilesystemService,
    private readonly logger: LoggerService,
    private readonly appStoreService: AppStoreService,
  ) {}

  async initialize({ refreshRepositories = true }: { refreshRepositories?: boolean } = {}) {
    const initialization = ++this.initialization;
    const stores = await this.appStoreService.getAllAppStores();
    const nextStores = new Map<string, AppStoreFilesManager>();

    for (const config of stores) {
      const store = new AppStoreFilesManager(this.configuration, this.filesystem, this.logger, config);
      nextStores.set(config.slug, store);
    }

    // TODO: This is a temporary fix to ensure that internal app stores are always present.
    for (const reservedSlug of RESERVED_APP_STORE_SLUGS) {
      if (!nextStores.has(reservedSlug)) {
        const store = new AppStoreFilesManager(this.configuration, this.filesystem, this.logger, {
          branch: 'main',
          createdAt: Math.floor(Date.now() / 1000),
          enabled: false,
          hash: reservedSlug,
          name: reservedSlug,
          slug: reservedSlug,
          url: 'https://example.com',
          updatedAt: Math.floor(Date.now() / 1000),
        });
        nextStores.set(reservedSlug, store);
      }
    }

    if (refreshRepositories) {
      const result = await this.appStoreService.pullRepositories();
      if (!result.success) this.logger.warn(`Using cached app stores after refresh failed: ${result.message}`);
    }
    if (initialization !== this.initialization) return;
    this.stores = nextStores;
    this.initialized = initialization;

    this.logger.debug('Marketplace service initialized with stores', Array.from(this.stores.keys()).join(', '));
  }

  public getCatalogueRevision() {
    return `${this.initialized}:${this.appStoreService.getCatalogueRevision()}`;
  }

  private getStoreFromUrn(appUrn: AppUrn, stores = this.stores) {
    const { appStoreId } = extractAppUrn(appUrn);

    const store = stores.get(appStoreId);
    if (!store) {
      throw new NotFoundException(`There is no app store named ${appStoreId}.`);
    }

    return { store };
  }

  async getAppInfoFromAppStore(appUrn: AppUrn) {
    const { store } = this.getStoreFromUrn(appUrn);

    return store.getAppInfoFromAppStore(appUrn);
  }

  async getAppInfoFromAppStoreOrInstalled(appUrn: AppUrn) {
    const { store } = this.getStoreFromUrn(appUrn);

    return store.getAppInfoFromAppStoreOrInstalled(appUrn);
  }

  async getAvailableAppUrns(stores = this.stores): Promise<AppUrn[]> {
    const allUrns: AppUrn[] = [];
    for (const store of stores.values()) {
      if (store.storeConfig.enabled) {
        const urns = await store.getAvailableAppUrns();
        allUrns.push(...urns);
      }
    }
    return allUrns.sort((a, b) => a.localeCompare(b));
  }

  /**
   * Get all available apps from the catalog
   * @returns All available apps
   */
  private async getAllAppFromStores(stores: Map<string, AppStoreFilesManager>) {
    const appUrns = await this.getAvailableAppUrns(stores);

    const limit = pLimit(10);
    const apps = await Promise.all(
      appUrns.map(async (appUrn) => {
        return limit(() => {
          const { store } = this.getStoreFromUrn(appUrn, stores);
          return store.getAppInfoFromAppStore(appUrn, { includeDescription: false });
        });
      }),
    );

    return apps.filter(notEmpty);
  }

  /**
   * Filter the apps based on the architecture
   * @param apps - The apps to filter
   * @returns The filtered apps
   */
  private filterApps(apps: AppList): AppList {
    const { architecture } = this.configuration.getConfig();
    return apps.sort(sortApps).filter(filterApp(architecture));
  }

  /**
   * Get all available apps from all stores
   * @returns All available apps
   */
  public async getAvailableApps(): Promise<AppList> {
    for (;;) {
      const stores = this.stores;
      const revision = this.appStoreService.getCatalogueRevision();
      if (this.catalogue?.stores === stores && this.catalogue.revision === revision && this.catalogue.expiresAt > Date.now()) {
        return this.catalogue.apps;
      }
      // Readers from an obsolete revision wait for that scan to finish before sharing its replacement.
      this.catalogueRefresh ??= this.refreshCatalogue(stores, revision).finally(() => {
        this.catalogueRefresh = undefined;
      });
      await this.catalogueRefresh;
    }
  }

  private async refreshCatalogue(stores: Map<string, AppStoreFilesManager>, revision: number) {
    try {
      const apps = this.filterApps(await this.getAllAppFromStores(stores));
      if (stores === this.stores && revision === this.appStoreService.getCatalogueRevision()) {
        this.catalogue = { apps, stores, revision, expiresAt: Date.now() + 15 * 60 * 1000 };
      }
    } catch (error) {
      if (stores === this.stores && revision === this.appStoreService.getCatalogueRevision()) throw error;
    }
  }

  /**
   * Search for apps in the catalog
   * @param params - The search parameters
   * @returns The search results
   */
  public async searchApps(params: { search?: string | null; category?: string | null; pageSize?: number; cursor?: string | null; storeId?: string }) {
    const { search, category, pageSize, cursor, storeId } = params;

    let filteredApps = await this.getAvailableApps();

    if (storeId) {
      filteredApps = filteredApps.filter((app) => {
        const { appStoreId } = extractAppUrn(app.urn);
        return appStoreId === storeId;
      });
    }

    if (category) {
      filteredApps = filteredApps.filter((app) => app.categories.some((c) => c === category));
    }

    if (search?.trim()) {
      const match = createSearchMatcher(search);
      filteredApps = filteredApps
        .map((app) => ({ app, score: match(app.name, `${app.short_desc} ${app.categories.join(' ')} ${app.urn}`) }))
        .filter(({ score }) => score > 0)
        .sort((a, b) => Number(installable(b.app)) - Number(installable(a.app)) || b.score - a.score || sortApps(a.app, b.app))
        .map(({ app }) => app);
    } else filteredApps = filteredApps.filter(installable);

    const start = cursor ? filteredApps.findIndex((app) => app.urn === cursor) : 0;
    const end = start + (pageSize ?? 24);
    const data = filteredApps
      .slice(start, end)
      .map<SearchAppsDto['data'][number]>(
        ({ id, urn, name, short_desc, categories, deprecated, created_at, supported_architectures, available, catalog_format, compatibility }) => ({
          id,
          urn,
          name,
          short_desc,
          categories,
          deprecated,
          created_at,
          supported_architectures,
          available,
          ...(catalog_format !== undefined && { catalog_format }),
          ...(compatibility !== undefined && { compatibility }),
        }),
      );

    return {
      data,
      total: filteredApps.length,
      nextCursor: filteredApps[end]?.urn ?? null,
    };
  }

  /**
   * Get the image of an app
   * @param appUrn - The ID of the app
   * @returns The image of the app
   */
  public async getAppImage(appUrn: AppUrn) {
    const { store } = this.getStoreFromUrn(appUrn);
    return store.getAppImage(appUrn);
  }

  public async getAppUpdateInfo(appUrn: AppUrn) {
    const { store } = this.getStoreFromUrn(appUrn);
    return store.getAppUpdateInfo(appUrn);
  }

  public async copyAppFromRepoToInstalled(appUrn: AppUrn) {
    const { store } = this.getStoreFromUrn(appUrn);
    return store.copyAppFromRepoToInstalled(appUrn);
  }

  public async stageAppUpdate(appUrn: AppUrn, destination: string) {
    const { store } = this.getStoreFromUrn(appUrn);
    return store.stageAppUpdate(appUrn, destination);
  }

  public async copyDataDir(appUrn: AppUrn, envMap: Map<string, string>) {
    const { store } = this.getStoreFromUrn(appUrn);
    return store.copyDataDir(appUrn, envMap);
  }

  public async getSourceDockerComposeYaml(appUrn: AppUrn) {
    const { store } = this.getStoreFromUrn(appUrn);
    return store.getSourceDockerComposeYaml(appUrn);
  }

  public async getConfigJson(appUrn: AppUrn) {
    const { store } = this.getStoreFromUrn(appUrn);
    return store.getConfigJson(appUrn);
  }
}
