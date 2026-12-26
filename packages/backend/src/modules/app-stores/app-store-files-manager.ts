import { isMissing } from '@/common/read-private-file';
import { appUpdateStorage } from '@/modules/docker/app-image-pins';
import { copyAppPackage } from '@/modules/app-stores/app-package-copy';
import { readAppPackageAsset } from '@/modules/app-stores/app-package-links';
import { readOptional, readPackageInfo } from '@/modules/apps/installed-package';
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { resolveGitHead } from '@/modules/app-stores/native-git';
import { loadUmbrelPackage, materializeUmbrelPackage, umbrelMetadataIdentity } from '@/modules/app-stores/umbrel-package';
import { REVIEW_ACCESS, umbrelAccess, umbrelRefusal, UMBREL_CHANGED } from '@/modules/app-stores/umbrel-catalog';
import { readAppRepository, withAppRepositoryCustody } from '@/modules/app-stores/app-store-lock';
import { APP_REL_COMPOSE_FILENAME } from '@/common/constants';
import { extractAppUrn } from '@/common/helpers/app-helpers';
import { execFileAsync } from '@/common/helpers/exec-helpers';
import type { ConfigurationService } from '@/core/config/configuration.service';
import type { AppStore } from '@/core/database/drizzle/types';
import type { FilesystemService } from '@/core/filesystem/filesystem.service';
import type { LoggerService } from '@/core/logger/logger.service';
import { convertLegacyToYaml } from '@runtipi/common/schemas';
import type { AppUrn } from '@runtipi/common/types';

type UmbrelMetadata = Pick<Awaited<ReturnType<typeof loadUmbrelPackage>>, 'info' | 'compose'>;

type ImageLocation = { directory: string; name: string; maxSize?: number; fromRepo: boolean };
type GalleryImage = { revision: string; remoteUrl: string };

async function directoryRevision(directory: string) {
  try {
    const stat = await fs.promises.lstat(directory, { bigint: true });
    if (stat.isDirectory()) return [stat.dev, stat.ino, stat.mtimeNs, stat.ctimeNs].join(':');
  } catch (error) {
    if (isMissing(error)) return 'absent';
  }
}

async function galleryRevision(installed: string, repository: string) {
  const versions = await Promise.all([repository, path.join(installed, 'metadata'), path.join(repository, 'metadata')].map(directoryRevision));
  if (versions.every(Boolean)) return versions.join('/');
}

const umbrelMetadataLimit = 1024;
const maximumMetadataBytes = 32 * 1024;

export class AppStoreFilesManager {
  private readingHead?: Promise<string | undefined>;
  private readonly umbrelMetadata = new Map<AppUrn, { revision: string; metadata: UmbrelMetadata }>();
  private readonly imageAssetCache = new Map<AppUrn, ImageLocation | GalleryImage>();

  constructor(
    private readonly configuration: ConfigurationService,
    readonly filesystem: FilesystemService,
    readonly logger: LoggerService,
    public readonly storeConfig: AppStore,
  ) {}

  private getInstalledAppsFolder() {
    const { directories } = this.configuration.getConfig();

    return path.join(directories.dataDir, 'apps');
  }

  private getRepoRoot() {
    const { directories } = this.configuration.getConfig();
    return path.join(directories.dataDir, 'repos', this.storeConfig.slug);
  }

  private async getAppRepoDirectory(appUrn: AppUrn) {
    const { appName, appStoreId } = extractAppUrn(appUrn);
    if (this.storeConfig.slug === '_user') {
      if (appStoreId !== '_user') throw new Error('The custom app package namespace changed.');
      const directory = path.join(this.getInstalledAppsFolder(), '_user', appName);
      try {
        await appUpdateStorage.noSymlinkParents(directory);
      } catch (error) {
        if (!isMissing(error)) throw error;
      }
      return directory;
    }
    const native = path.join(this.getAppStoreFolder(), appName);
    if (!this.isOfficialUmbrelStore() && (await this.filesystem.isDirectory(native))) return native;
    return path.join(this.getRepoRoot(), appName);
  }

  private isOfficialUmbrelStore() {
    return /^https:\/\/github\.com\/getumbrel\/umbrel-apps(?:\.git)?(?:\/tree\/[^?#]+)?\/?$/.test(this.storeConfig.url ?? '');
  }

  private async isUmbrelPackage(directory: string) {
    if (path.dirname(directory) === this.getRepoRoot()) return true;
    return (
      !(await this.filesystem.isFile(path.join(directory, 'config.json'))) && (await this.filesystem.isFile(path.join(directory, 'umbrel-app.yml')))
    );
  }

  private async umbrelTranslationInputs(appUrn: AppUrn) {
    const { appInstalledDir } = this.getAppPaths(appUrn);
    const previousPath = path.join(appInstalledDir, 'config.json');
    const previous = (await this.filesystem.isFile(previousPath))
      ? await this.filesystem.readJsonFile<{ catalog_revision?: string; tipi_version?: number }>(previousPath)
      : null;
    return { previous: previous ?? undefined, official: this.isOfficialUmbrelStore() };
  }

  private async readUmbrelPackage(appUrn: AppUrn, directory: string) {
    const { previous, official } = await this.umbrelTranslationInputs(appUrn);
    return loadUmbrelPackage(directory, appUrn, previous, official);
  }

  private sharedHead(repository: string) {
    this.readingHead ??= resolveGitHead(repository).finally(() => {
      this.readingHead = undefined;
    });
    return this.readingHead;
  }

  private async umbrelRepositoryIdentity(repository: string, directory: string, recheck = false) {
    if (!path.resolve(directory).startsWith(repository + path.sep)) return;
    const head = await (recheck ? resolveGitHead(repository) : this.sharedHead(repository));
    if (!head) return;
    const source = await umbrelMetadataIdentity(directory);
    if (source) return `${head}:${source}`;
  }

  private getUmbrelMetadata(appUrn: AppUrn, directory: string, infoOnly = false) {
    const repository = path.resolve(this.getRepoRoot());
    return readAppRepository(repository, async () => {
      const { previous, official } = await this.umbrelTranslationInputs(appUrn);
      const identity = await this.umbrelRepositoryIdentity(repository, directory);
      const revision = JSON.stringify([identity, previous?.catalog_revision, previous?.tipi_version, official]);
      const cached = this.umbrelMetadata.get(appUrn);
      if (identity && cached?.revision === revision)
        return infoOnly ? { info: structuredClone(cached.metadata.info), compose: null } : structuredClone(cached.metadata);

      const { info, compose } = await loadUmbrelPackage(directory, appUrn, previous, official, { retainAssets: false });
      const metadata = { info, compose };
      this.umbrelMetadata.delete(appUrn);
      // Evicting on every miss would discard the entire cache during a larger ordered scan.
      if (
        identity &&
        info.available &&
        Buffer.byteLength(JSON.stringify(metadata)) <= maximumMetadataBytes &&
        identity === (await this.umbrelRepositoryIdentity(repository, directory, true)) &&
        this.umbrelMetadata.size < umbrelMetadataLimit
      ) {
        this.umbrelMetadata.set(appUrn, { revision, metadata: structuredClone(metadata) });
      }
      return metadata;
    });
  }

  private getAppStoreFolder() {
    const { directories } = this.configuration.getConfig();
    return path.join(directories.dataDir, 'repos', this.storeConfig.slug, 'apps');
  }

  public getAppPaths(appUrn: AppUrn) {
    const { appStoreId, appName } = extractAppUrn(appUrn);

    const { directories } = this.configuration.getConfig();

    return {
      appDataDir: path.join(directories.appDataDir, appStoreId, appName),
      appRepoDir: path.join(this.getAppStoreFolder(), appName),
      appInstalledDir: path.join(this.getInstalledAppsFolder(), appStoreId, appName),
    };
  }

  private async getAppInfoFromDirectory(appUrn: AppUrn, appDirectory: string, includeDescription = true) {
    if (await this.isUmbrelPackage(appDirectory)) {
      const { info } = await this.getUmbrelMetadata(appUrn, appDirectory, true);
      return includeDescription ? info : { ...info, description: '' };
    }
    const info = await readPackageInfo(this, appUrn, appDirectory, includeDescription);
    return info?.available === false ? null : info;
  }

  public async getAppInfoFromAppStore(appUrn: AppUrn, { includeDescription = true } = {}) {
    try {
      const appRepoDir = await this.getAppRepoDirectory(appUrn);

      return await this.getAppInfoFromDirectory(appUrn, appRepoDir, includeDescription);
    } catch (error) {
      this.logger.error(`Error getting app info from app store for ${appUrn}:`, error);
    }
  }

  public async getAppInfoFromAppStoreOrInstalled(appUrn: AppUrn) {
    const appInfo = await this.getAppInfoFromAppStore(appUrn);
    if (appInfo) {
      return appInfo;
    }

    const { appInstalledDir } = this.getAppPaths(appUrn);

    return await this.getAppInfoFromDirectory(appUrn, appInstalledDir);
  }

  private async accessReview(appUrn: AppUrn, { info, compose }: UmbrelMetadata) {
    const access = umbrelAccess(compose);
    if (!access.size) return;
    const installed = this.getAppPaths(appUrn).appInstalledDir;
    const previous = await readPackageInfo(this, appUrn, installed, false);
    if (previous?.catalog_format !== 'umbrel') return;
    const current = umbrelAccess(await this.filesystem.readYamlFile(path.join(installed, APP_REL_COMPOSE_FILENAME)));
    const added = [...access.keys()].filter((item) => !current.has(item) && !current.has(item.replace(/\(read only\)$/, '(read and write)'))).sort();
    if (!added.length) return;
    const items = added.map((item) => (access.get(item) ?? item).replaceAll('**', '').replaceAll('`', ''));
    const decision = [appUrn, previous.catalog_revision, info.catalog_revision, info.tipi_version, info.version, added];
    const confirmation = crypto.createHash('sha256').update(JSON.stringify(decision)).digest('hex');
    return { version: info.version, items, confirmation };
  }

  public async getSourceDockerComposeYaml(appUrn: AppUrn) {
    const appRepoDir = await this.getAppRepoDirectory(appUrn);
    if (await this.isUmbrelPackage(appRepoDir)) {
      const app = await this.getUmbrelMetadata(appUrn, appRepoDir);
      if (!app.compose) throw new Error(umbrelRefusal(app.info));
      const accessReview = await this.accessReview(appUrn, app);
      return { path: path.join(appRepoDir, APP_REL_COMPOSE_FILENAME), content: app.compose, accessReview };
    }

    const appYamlPath = path.join(appRepoDir, APP_REL_COMPOSE_FILENAME);

    const content = await readOptional(this.filesystem, appYamlPath, () => this.filesystem.readYamlFile(appYamlPath));
    if (content && typeof content === 'object' && 'x-runtipi' in content) return { path: appYamlPath, content };

    // Without a JSON definition a compose file that lacks its metadata is still converted, as Runtipi does.
    const legacyPath = path.join(appRepoDir, 'docker-compose.json');
    const legacy = (await this.filesystem.isFile(legacyPath)) ? await this.filesystem.readJsonFile(legacyPath) : content;
    return { path: legacyPath, content: convertLegacyToYaml(legacy) };
  }

  private async capturePackage(appUrn: AppUrn, source: string, target: string, revision?: unknown, accessConfirmation?: string) {
    const installed = this.getAppPaths(appUrn).appInstalledDir;
    if (await this.isUmbrelPackage(source)) {
      const app = await this.readUmbrelPackage(appUrn, source);
      if (revision !== undefined && revision !== app.info.catalog_revision) throw new Error(UMBREL_CHANGED);
      const review = await this.accessReview(appUrn, app);
      if (review?.confirmation !== accessConfirmation) throw new Error(REVIEW_ACCESS);
      await materializeUmbrelPackage(target, app);
      return;
    }
    if (accessConfirmation !== undefined) throw new Error(REVIEW_ACCESS);
    if (revision !== undefined) throw new Error(UMBREL_CHANGED);
    if (source !== installed && (await readPackageInfo(this, appUrn, installed, false))?.catalog_format === 'umbrel')
      throw new Error('This store replaced an Umbrel app with a different package format. The installed app was kept.');
    await copyAppPackage(this.filesystem.getSafeFilePath(source), this.filesystem.getSafeFilePath(target));
  }

  public async copyAppFromRepoToInstalled(appUrn: AppUrn, revision?: unknown) {
    return withAppRepositoryCustody(path.resolve(this.getRepoRoot()), async () => {
      const { appDataDir, appInstalledDir } = this.getAppPaths(appUrn);
      const appRepoDir = await this.getAppRepoDirectory(appUrn);
      if (!(await this.filesystem.isDirectory(appRepoDir))) {
        if (revision !== undefined) throw new Error(UMBREL_CHANGED);
        if (await this.filesystem.isDirectory(appInstalledDir)) return;
        throw new Error('The app package is not available in its catalogue.');
      }
      // Custom definitions already live in this directory; never replace it with itself.
      if (appRepoDir === appInstalledDir) return;
      if (!(await this.filesystem.createDirectory(path.dirname(appInstalledDir))))
        throw new Error('The installed app directory could not be created.');
      const staging = `${appInstalledDir}.package-stage-${crypto.randomUUID()}`;
      const backup = `${appInstalledDir}.package-backup-${crypto.randomUUID()}`;
      let backedUp = false;
      try {
        await this.capturePackage(appUrn, appRepoDir, staging, revision);
        if (!(await this.filesystem.createDirectory(appDataDir))) throw new Error('The app data directory could not be created.');
        if (await this.filesystem.pathExists(appInstalledDir)) {
          await fs.promises.rename(appInstalledDir, backup);
          backedUp = true;
        }
        try {
          await fs.promises.rename(staging, appInstalledDir);
        } catch (error) {
          if (backedUp) {
            await fs.promises.rename(backup, appInstalledDir);
            backedUp = false;
          }
          throw error;
        }
        if (backedUp) {
          await fs.promises.rm(backup, { recursive: true });
          backedUp = false;
        }
      } finally {
        await fs.promises.rm(staging, { recursive: true, force: true });
      }
    });
  }

  public async stageAppUpdate(appUrn: AppUrn, destination: string, revision?: unknown, accessConfirmation?: string) {
    return withAppRepositoryCustody(path.resolve(this.getRepoRoot()), async () => {
      const appRepoDir = await this.getAppRepoDirectory(appUrn);
      if (!(await this.filesystem.isDirectory(appRepoDir))) throw new Error('The target app package is unavailable.');
      await this.capturePackage(appUrn, appRepoDir, destination, revision, accessConfirmation);
    });
  }

  public async getAppUpdateInfo(appUrn: AppUrn) {
    const config = await this.getAppInfoFromAppStore(appUrn, { includeDescription: false });
    const paths = { ...this.getAppPaths(appUrn), appRepoDir: await this.getAppRepoDirectory(appUrn) };

    if (config && config.compatibility?.supported !== false) {
      return {
        ...paths,
        ...(config.catalog_format === 'umbrel' && { umbrel: true }),
        latestVersion: config.tipi_version,
        minTipiVersion: config.min_tipi_version ?? null,
        latestDockerVersion: config.version,
      };
    }

    return {
      latestVersion: 0,
      latestDockerVersion: '0.0.0',
      minTipiVersion: null,
      ...paths,
    };
  }

  public async getAvailableAppUrns() {
    const nativeFolder = this.getAppStoreFolder();
    const appsRepoFolder = !this.isOfficialUmbrelStore() && (await this.filesystem.isDirectory(nativeFolder)) ? nativeFolder : this.getRepoRoot();

    if (!(await this.filesystem.isDirectory(appsRepoFolder))) {
      this.logger.error(`Apps repo ${this.storeConfig.slug} not found. Make sure your repo is configured correctly.`);
      return [];
    }

    const appsDir = await this.filesystem.listFiles(appsRepoFolder);
    const skippedDirs = ['__tests__'];

    const validApps = await Promise.all(
      appsDir
        .filter((app) => !skippedDirs.includes(app))
        .map(async (app) => {
          const appPath = path.join(appsRepoFolder, app);
          const isDir = await this.filesystem.isDirectory(appPath);
          if (!isDir) return null;
          if (appsRepoFolder !== nativeFolder && !/^[a-z0-9]+(?:[-_][a-z0-9]+)*$/.test(app)) return null;
          if (appsRepoFolder !== nativeFolder && !(await this.filesystem.isFile(path.join(appPath, 'umbrel-app.yml')))) return null;
          return app;
        }),
    );

    const urns = validApps.filter((app): app is string => app !== null).map((app) => `${app}:${this.storeConfig.slug}` as AppUrn);
    if (this.umbrelMetadata.size) {
      const present = new Set(urns);
      for (const urn of this.umbrelMetadata.keys()) if (!present.has(urn)) this.umbrelMetadata.delete(urn);
    }
    return urns;
  }

  private renderTemplate(template: string, envMap: Map<string, string>) {
    let renderedTemplate = template;

    envMap.forEach((value, key) => {
      const safeKey = key.replace(/[-/\\^$*+?.()|[\]{}]/g, '\\$&');
      renderedTemplate = renderedTemplate.replace(new RegExp(`{{${safeKey}}}`, 'g'), value);
    });

    return renderedTemplate;
  }

  public async copyDataDir(appUrn: AppUrn, envMap: Map<string, string>) {
    const { appInstalledDir, appDataDir } = this.getAppPaths(appUrn);

    if (!(await this.filesystem.isDirectory(path.join(appInstalledDir, 'data')))) {
      return;
    }

    if (await this.filesystem.pathExists(path.join(appDataDir, 'data'))) {
      return;
    }

    const copy = async (relative: string): Promise<void> => {
      const source = path.join(appInstalledDir, 'data', relative);
      const target = path.join(appDataDir, 'data', relative);
      if (await this.filesystem.isDirectory(source)) {
        await this.filesystem.createDirectory(target);
        const names = await this.filesystem.listFiles(source);
        await Promise.all(names.map((name) => copy(path.join(relative, name))));
      } else if (await this.filesystem.isFile(source)) {
        if (!relative.endsWith('.template')) {
          await this.filesystem.copyFile(source, target);
          return;
        }
        const template = await this.filesystem.readTextFile(source);
        if (template)
          await this.filesystem.writeTextFile(
            path.join(appDataDir, 'data', relative.replace('.template', '')),
            this.renderTemplate(template, envMap),
          );
      }
    };
    await copy('');

    if (await this.filesystem.isDirectory(path.join(appDataDir, 'data'))) {
      await execFileAsync('find', [`${appDataDir}/data`, '-name', '.gitkeep', '-delete']).catch(() => {
        this.logger.error(`Error removing .gitkeep files from ${appDataDir}/data`);
      });
    }
  }

  private rememberImageAsset(appUrn: AppUrn, entry: ImageLocation | GalleryImage) {
    if (this.imageAssetCache.size >= 1024) this.imageAssetCache.delete(this.imageAssetCache.keys().next().value as AppUrn);
    this.imageAssetCache.set(appUrn, entry);
  }

  private async readImageAsset({ directory, name, maxSize }: { directory: string; name: string; maxSize?: number }) {
    const present = await fs.promises.lstat(path.join(directory, name)).catch((error) => (isMissing(error) ? undefined : null));
    if (!present) return present;
    if (!present.isFile() && !present.isSymbolicLink()) return null;
    const asset = await readAppPackageAsset(directory, name, maxSize).catch(() => null);
    return asset && { image: asset.bytes, etag: asset.etag, contentType: asset.contentType, remoteUrl: undefined };
  }

  public async getAppImage(appUrn: AppUrn, catalogueRevision = 0) {
    const { appInstalledDir } = this.getAppPaths(appUrn);
    const cached = this.imageAssetCache.get(appUrn);
    if (cached && !('remoteUrl' in cached)) {
      const installedMetadataExists = cached.fromRepo
        ? await fs.promises.lstat(path.join(appInstalledDir, 'metadata')).then(
            () => true,
            () => false,
          )
        : false;
      if (!installedMetadataExists) {
        const image = await this.readImageAsset(cached);
        if (image) return image;
      }
      this.imageAssetCache.delete(appUrn);
    }

    const appRepoDir = await this.getAppRepoDirectory(appUrn);
    const official = this.isOfficialUmbrelStore();
    const directories = official ? await galleryRevision(appInstalledDir, appRepoDir) : undefined;
    const revision = directories && `${catalogueRevision}:${directories}`;
    if (cached && 'remoteUrl' in cached && cached.revision === revision && (await this.filesystem.isFile(path.join(appRepoDir, 'umbrel-app.yml'))))
      return { image: null, etag: undefined, contentType: 'image/svg+xml', remoteUrl: cached.remoteUrl };

    const { appDir } = this.configuration.get('directories');
    const candidates = [
      ...['metadata/logo.jpg', 'metadata/icon.png', 'metadata/icon.jpg', 'metadata/icon.svg'].flatMap((name) => [
        { directory: appInstalledDir, name },
        { directory: appRepoDir, name },
      ]),
      ...['icon.png', 'icon.jpg', 'icon.svg'].map((name) => ({ directory: appRepoDir, name, maxSize: 1024 * 1024 })),
    ];
    let absent = true;
    for (const candidate of candidates) {
      const image = await this.readImageAsset(candidate);
      if (image === null) absent = false;
      if (!image) continue;
      this.rememberImageAsset(appUrn, { ...candidate, fromRepo: candidate.directory === appRepoDir });
      return image;
    }
    if (official && (await this.filesystem.isFile(path.join(appRepoDir, 'umbrel-app.yml')))) {
      const { appName } = extractAppUrn(appUrn);
      const remoteUrl = `https://raw.githubusercontent.com/getumbrel/umbrel-apps-gallery/master/${appName}/icon.svg`;
      if (absent && revision) this.rememberImageAsset(appUrn, { revision, remoteUrl });
      return { image: null, etag: undefined, contentType: 'image/svg+xml', remoteUrl };
    }
    const fallback = this.filesystem.getSafeFilePath(path.join(appDir, 'assets', 'default-app-logo.jpg'));
    const logo = await readAppPackageAsset(path.dirname(fallback), path.basename(fallback)).catch(() => undefined);
    return {
      image: logo?.bytes ?? null,
      etag: await this.filesystem.getFileEtag(fallback),
      contentType: 'image/jpeg',
      remoteUrl: undefined,
    };
  }

  public async getConfigJson(appUrn: AppUrn) {
    const appRepoDir = await this.getAppRepoDirectory(appUrn);
    if (await this.isUmbrelPackage(appRepoDir)) {
      return { path: path.join(appRepoDir, 'umbrel-app.yml'), content: (await this.getUmbrelMetadata(appUrn, appRepoDir, true)).info };
    }

    const configPath = path.join(appRepoDir, 'config.json');

    return { path: configPath, content: await readOptional(this.filesystem, configPath, () => this.filesystem.readJsonFile(configPath)) };
  }
}
