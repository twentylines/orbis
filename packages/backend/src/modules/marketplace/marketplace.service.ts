import type { SearchAppsDto } from './dto/marketplace.dto';
import type { Architecture } from '@/common/constants';
import { extractAppUrn } from '@/common/helpers/app-helpers';
import { minimumVersionProblem, UNREADABLE_MINIMUM } from '@/common/minimum-version';
import { notEmpty } from '@/common/helpers/file-helpers';
import { ConfigurationService } from '@/core/config/configuration.service';
import { FilesystemService } from '@/core/filesystem/filesystem.service';
import { LoggerService } from '@/core/logger/logger.service';
import { Injectable, NotFoundException } from '@nestjs/common';
import { createSearchMatcher } from '@runtipi/common/search';
import type { AppUrn } from '@runtipi/common/types';
import { appStoreIdentity } from '../app-stores/app-store.repository';
import { AppStoreFilesManager } from '../app-stores/app-store-files-manager';
import { AppStoreService, RESERVED_APP_STORE_SLUGS } from '../app-stores/app-store.service';
import { groupSameApps } from './app-sources';

type AppList = Awaited<ReturnType<InstanceType<typeof MarketplaceService>['getAllAppFromStores']>>;
type AppSource = { app: AppList[number]; storeId: string; store: string; refusal?: string };
type SourceGroups = { groups: AppSource[][]; byUrn: Map<string, AppSource[]>; lookalikes: Set<string> };

const catalogueLifetime = 15 * 60_000;
const sortApps = (a: AppList[number], b: AppList[number]) => a.urn.localeCompare(b.urn);
/** An app that cannot run here is only listed when it is installed or someone looks for it, with the reason in its details. */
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

function searchScore(match: ReturnType<typeof createSearchMatcher>, app: AppList[number]) {
  const dns = ['adguard', 'adguard-home', 'pihole', 'pi-hole'].includes(app.id);
  const terms = dns ? 'adblock dns ad blocker filtering' : '';
  const details = `${terms} ${app.short_desc} ${app.categories.join(' ')} ${app.urn} ${app.description ?? ''}`;
  return Math.max(match(app.name, details), dns && app.id.startsWith('adguard') ? match('AdGuard Home', details) : 0);
}

@Injectable()
export class MarketplaceService {
  private stores: Map<string, AppStoreFilesManager> = new Map();
  private catalogue?: {
    apps: AppList;
    sources: SourceGroups;
    stores: Map<string, AppStoreFilesManager>;
    revision: number;
    expiresAt: number;
  };
  private catalogueRefresh?: Promise<void>;
  private catalogueExpiry?: NodeJS.Timeout;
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
    this.clearCatalogue();
    this.stores = nextStores;
    this.initialized = initialization;

    this.logger.debug('Marketplace service initialized with stores', Array.from(this.stores.keys()).join(', '));
  }

  public getCatalogueRevision() {
    return `${this.initialized}:${this.appStoreService.getCatalogueRevision()}`;
  }

  private clearCatalogue() {
    clearTimeout(this.catalogueExpiry);
    this.catalogueExpiry = undefined;
    this.catalogue = undefined;
  }

  onModuleDestroy() {
    this.clearCatalogue();
  }

  private getStoreFromUrn(appUrn: AppUrn, stores = this.stores) {
    const { appStoreId } = extractAppUrn(appUrn);

    const store = stores.get(appStoreId);
    if (!store) {
      throw new NotFoundException(`There is no app store named ${appStoreId}.`);
    }

    return { store };
  }

  /** Which repository a store stands for, to tell when another one took its place under the same short id. */
  async getStoreIdentity(appUrn: AppUrn) {
    const store = await this.appStoreService.getAppStore(extractAppUrn(appUrn).appStoreId);
    return store && appStoreIdentity(store);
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

    const pending = appUrns.entries();
    const apps = new Array<Awaited<ReturnType<AppStoreFilesManager['getAppInfoFromAppStore']>>>(appUrns.length);
    await Promise.all(
      Array.from({ length: Math.min(10, appUrns.length) }, async () => {
        for (const [index, appUrn] of pending) {
          const { store } = this.getStoreFromUrn(appUrn, stores);
          apps[index] = await store.getAppInfoFromAppStore(appUrn, { includeDescription: false });
        }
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
      const scanned = await this.getAllAppFromStores(stores);
      const apps = this.filterApps(scanned);
      if (stores === this.stores && revision === this.appStoreService.getCatalogueRevision()) {
        this.clearCatalogue();
        this.catalogue = { apps, sources: this.groupSources(scanned), stores, revision, expiresAt: Date.now() + catalogueLifetime };
        this.catalogueExpiry = setTimeout(() => this.clearCatalogue(), catalogueLifetime);
        this.catalogueExpiry.unref();
      }
    } catch (error) {
      if (stores === this.stores && revision === this.appStoreService.getCatalogueRevision()) throw error;
    }
  }

  private refusal(app: AppList[number]) {
    const { architecture, version } = this.configuration.getConfig();
    if (app.compatibility?.supported === false) {
      const [first = 'Not supported on Orbis yet.', ...others] = app.compatibility.reasons ?? [];
      return others.length ? `${first} And ${others.length} more ${others.length === 1 ? 'reason' : 'reasons'}.` : first;
    }
    if (app.deprecated) return 'This store no longer offers the app.';
    if (app.supported_architectures?.length && !app.supported_architectures.includes(architecture)) {
      return `Does not run on this server’s processor (${architecture}).`;
    }
    const minimum = minimumVersionProblem(version, app.min_tipi_version);
    if (minimum) return minimum === 'newer' ? 'Needs a newer version of Orbis.' : UNREADABLE_MINIMUM;
    return app.available === false ? 'Not available for installation.' : undefined;
  }

  /** Two stores may carry the same name, or none. */
  private storeLabels() {
    const names = [...this.stores].map(([slug, { storeConfig }]) => [slug, storeConfig.name?.trim() || slug] as const);
    const shared = (name: string) => names.filter(([, other]) => other.toLowerCase() === name.toLowerCase()).length > 1;
    return new Map(names.map(([slug, name]) => [slug, shared(name) ? `${name} (${slug})` : name]));
  }

  /** The first source of every group is the one to show, unless another one is installed. */
  private groupSources(apps: AppList): SourceGroups {
    const order = [...this.stores.keys()];
    const labels = this.storeLabels();
    const { groups, lookalikes } = groupSameApps([...apps].sort(sortApps));
    const sources = groups.map((group) =>
      group
        .map<AppSource>((app) => {
          const { appStoreId: storeId } = extractAppUrn(app.urn);
          return { app, storeId, store: labels.get(storeId) ?? storeId, refusal: this.refusal(app) };
        })
        .sort(
          (a, b) =>
            Number(Boolean(a.refusal)) - Number(Boolean(b.refusal)) ||
            Number(a.app.catalog_format === 'umbrel') - Number(b.app.catalog_format === 'umbrel') ||
            order.indexOf(a.storeId) - order.indexOf(b.storeId) ||
            sortApps(a.app, b.app),
        ),
    );
    return { groups: sources, byUrn: new Map(sources.flatMap((group) => group.map(({ app }) => [app.urn, group] as const))), lookalikes };
  }

  private async getSources() {
    const apps = await this.getAvailableApps();
    return { apps, ...(this.catalogue?.apps === apps ? this.catalogue.sources : this.groupSources(apps)) };
  }

  /** Every store that offers the same app. Sources that cannot be installed on this server come last, with the reason. */
  public async getAppSources(appUrn: AppUrn) {
    const { byUrn } = await this.getSources();
    const installed = new Set(await this.appStoreService.getInstalledAppUrns());
    return (byUrn.get(appUrn) ?? []).map(({ app, store, refusal }) => ({
      urn: app.urn,
      store,
      version: app.version,
      installed: installed.has(app.urn),
      ...(refusal !== undefined && { refusal }),
    }));
  }

  /**
   * Search for apps in the catalog. An app that several stores offer is one result, unless one store is looked at alone.
   * @param params - The search parameters
   * @returns The search results
   */
  public async searchApps(params: { search?: string | null; category?: string | null; pageSize?: number; cursor?: string | null; storeId?: string }) {
    const { search, category, pageSize, cursor, storeId } = params;

    const { apps, groups, lookalikes } = await this.getSources();
    const listed = new Set<string>(apps.map(({ urn }) => urn));
    const installed = new Set(await this.appStoreService.getInstalledAppUrns());

    const match = search?.trim() ? createSearchMatcher(search) : undefined;
    const offered = (source: AppSource) => listed.has(source.app.urn) && (!storeId || source.storeId === storeId);
    const results = [];
    for (const sources of groups) {
      const first = sources.find(offered);
      if (!first) continue;
      const shown = (!storeId && sources.find(({ app }) => installed.has(app.urn))) || first;
      const runs = installable(shown.app) || installed.has(shown.app.urn);
      if (!match && !runs) continue;
      if (category && !sources.some((source) => (source === shown || offered(source)) && source.app.categories.some((name) => name === category)))
        continue;

      let score = 0;
      if (match) {
        for (const source of sources) {
          if (source === shown || offered(source)) score = Math.max(score, searchScore(match, source.app));
        }
        if (!score) continue;
      }
      // The place in the list follows the group, so that an installation does not move the app.
      results.push({ shown, runs, place: first.app, score, sources });
    }
    results.sort((a, b) => Number(b.runs) - Number(a.runs) || b.score - a.score || sortApps(a.place, b.place));

    const found = cursor ? results.findIndex(({ sources }) => sources.some(({ app }) => app.urn === cursor)) : 0;
    const start = found < 0 ? results.length : found;
    const end = start + (pageSize ?? 24);
    const data = results.slice(start, end).map<SearchAppsDto['data'][number]>(({ shown: { app, store, refusal }, sources }) => ({
      id: app.id,
      urn: app.urn,
      name: app.name,
      short_desc: app.short_desc,
      categories: app.categories,
      deprecated: app.deprecated,
      created_at: app.created_at,
      supported_architectures: app.supported_architectures,
      available: app.available && (refusal === undefined || installed.has(app.urn)),
      ...(app.catalog_format !== undefined && { catalog_format: app.catalog_format }),
      ...(app.compatibility !== undefined && { compatibility: app.compatibility }),
      ...(installed.has(app.urn) && { installed: true }),
      ...(sources.length > 1 && {
        sources: sources.map((source) => ({
          urn: source.app.urn,
          store: source.store,
          ...(installed.has(source.app.urn) && { installed: true }),
          ...(source.refusal !== undefined && { refusal: source.refusal }),
        })),
      }),
      ...(!storeId && lookalikes.has(app.urn) && { store }),
    }));

    return {
      data,
      total: results.length,
      nextCursor: results[end]?.shown.app.urn ?? null,
    };
  }

  /**
   * Get the image of an app
   * @param appUrn - The ID of the app
   * @returns The image of the app
   */
  public async getAppImage(appUrn: AppUrn) {
    const { store } = this.getStoreFromUrn(appUrn);
    return store.getAppImage(appUrn, this.appStoreService.getCatalogueRevision());
  }

  public async getAppUpdateInfo(appUrn: AppUrn) {
    const { store } = this.getStoreFromUrn(appUrn);
    return store.getAppUpdateInfo(appUrn);
  }

  public async copyAppFromRepoToInstalled(appUrn: AppUrn, revision?: unknown) {
    const { store } = this.getStoreFromUrn(appUrn);
    return store.copyAppFromRepoToInstalled(appUrn, revision);
  }

  public async stageAppUpdate(appUrn: AppUrn, destination: string, revision?: unknown, accessConfirmation?: string) {
    const { store } = this.getStoreFromUrn(appUrn);
    return store.stageAppUpdate(appUrn, destination, revision, accessConfirmation);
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
