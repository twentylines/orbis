import { absent, isMissing } from '@/common/read-private-file';
import { appUpdateStorage } from '@/modules/docker/app-image-pins';
import { copyAppPackage } from '@/modules/app-stores/app-package-copy';
import { readAppPackageAsset } from '@/modules/app-stores/app-package-links';
import { createDataFolder, prepareAppDataOwners } from '@/modules/apps/app-data-permissions';
import { readOptional, readPackageInfo } from '@/modules/apps/installed-package';
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { resolveGitHead } from '@/modules/app-stores/native-git';
import { loadUmbrelPackage, materializeUmbrelPackage, umbrelMetadataIdentity } from '@/modules/app-stores/umbrel-package';
import { umbrelRefusal, UMBREL_FILES } from '@/modules/app-stores/umbrel-catalog';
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

export class AppStoreFilesManager {
  private readonly umbrelMetadata = new Map<AppUrn, { revision: string; metadata: UmbrelMetadata }>();
  private readonly imageAssetCache = new Map<AppUrn, { directory: string; name: string; maxSize?: number; fromRepo: boolean }>();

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
    if (await this.filesystem.isDirectory(native)) return native;
    return path.join(this.getRepoRoot(), appName);
  }

  private isOfficialUmbrelStore() {
    return /^https:\/\/github\.com\/getumbrel\/umbrel-apps(?:\.git)?(?:\/tree\/[^?#]+)?\/?$/.test(this.storeConfig.url ?? '');
  }

  private async isUmbrelPackage(directory: string) {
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

  private async prepareUmbrelFolders(appUrn: AppUrn, app: Awaited<ReturnType<typeof loadUmbrelPackage>>) {
    const { appDataDir } = this.getAppPaths(appUrn);
    // A first install seeds the data itself. A later version can bring new files and folders.
    if (await this.filesystem.isDirectory(path.join(appDataDir, 'data'))) {
      for (const name of app.files) {
        const destination = path.join(appDataDir, UMBREL_FILES, name);
        if (await fs.promises.lstat(destination).catch(absent)) continue;
        await createDataFolder(appDataDir, path.dirname(`${UMBREL_FILES}/${name}`));
        await fs.promises.writeFile(destination, app.assets.get(`${UMBREL_FILES}/${name}`) ?? '', { flag: 'wx' });
        await fs.promises.chmod(destination, 0o777);
      }
      await prepareAppDataOwners(appDataDir, app.compose?.services ?? {}).catch((error: Error) =>
        this.logger.warn(`The data folders of ${appUrn} could not be prepared: ${error.message}`),
      );
    }
    const { directories } = this.configuration.getConfig();
    for (const folder of app.sharedFolders) {
      const shared = path.join(directories.dataDir, 'media', folder);
      try {
        await fs.promises.mkdir(shared, { recursive: true });
        const children = (await fs.promises.readdir(shared, { withFileTypes: true })).filter((entry) => entry.isDirectory());
        for (const directory of [shared, ...children.map(({ name }) => path.join(shared, name))]) {
          // Most apps run without root rights. Folders that belong to someone else keep the rights their owner chose.
          const stat = await fs.promises.lstat(directory);
          if (stat.isDirectory() && stat.uid === process.getuid?.() && !(stat.mode & 0o002)) await fs.promises.chmod(directory, 0o777);
        }
      } catch (error) {
        this.logger.warn(
          `The shared folder ${folder} could not be prepared for ${appUrn}: ${error instanceof Error ? error.message : 'unknown error'}`,
        );
      }
    }
  }

  private async umbrelRepositoryIdentity(repository: string, directory: string) {
    if (!path.resolve(directory).startsWith(repository + path.sep)) return;
    const head = await resolveGitHead(repository);
    if (!head) return;
    const source = await umbrelMetadataIdentity(directory);
    if (source) return `${head}:${source}`;
  }

  private getUmbrelMetadata(appUrn: AppUrn, directory: string) {
    const repository = path.resolve(this.getRepoRoot());
    return readAppRepository(repository, async () => {
      const { previous, official } = await this.umbrelTranslationInputs(appUrn);
      const identity = await this.umbrelRepositoryIdentity(repository, directory);
      const revision = JSON.stringify([identity, previous?.catalog_revision, previous?.tipi_version, official]);
      const cached = this.umbrelMetadata.get(appUrn);
      if (identity && cached?.revision === revision) return structuredClone(cached.metadata);

      const { info, compose } = await loadUmbrelPackage(directory, appUrn, previous, official, { retainAssets: false });
      const metadata = { info, compose };
      this.umbrelMetadata.delete(appUrn);
      if (identity && info.available && identity === (await this.umbrelRepositoryIdentity(repository, directory))) {
        this.umbrelMetadata.set(appUrn, { revision, metadata: structuredClone(metadata) });
        if (this.umbrelMetadata.size > 256) {
          const oldest = this.umbrelMetadata.keys().next().value;
          if (oldest) this.umbrelMetadata.delete(oldest);
        }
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
      const { info } = await this.getUmbrelMetadata(appUrn, appDirectory);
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

  public async getSourceDockerComposeYaml(appUrn: AppUrn) {
    const appRepoDir = await this.getAppRepoDirectory(appUrn);
    if (await this.isUmbrelPackage(appRepoDir)) {
      const app = await this.getUmbrelMetadata(appUrn, appRepoDir);
      if (!app.compose) throw new Error(umbrelRefusal(app.info));
      return { path: path.join(appRepoDir, APP_REL_COMPOSE_FILENAME), content: app.compose };
    }

    const appYamlPath = path.join(appRepoDir, APP_REL_COMPOSE_FILENAME);

    const content = await readOptional(this.filesystem, appYamlPath, () => this.filesystem.readYamlFile(appYamlPath));
    if (content && typeof content === 'object' && 'x-runtipi' in content) return { path: appYamlPath, content };

    // Without a JSON definition a compose file that lacks its metadata is still converted, as Runtipi does.
    const legacyPath = path.join(appRepoDir, 'docker-compose.json');
    const legacy = (await this.filesystem.isFile(legacyPath)) ? await this.filesystem.readJsonFile(legacyPath) : content;
    return { path: legacyPath, content: convertLegacyToYaml(legacy) };
  }

  public async copyAppFromRepoToInstalled(appUrn: AppUrn) {
    return withAppRepositoryCustody(path.resolve(this.getRepoRoot()), async () => {
      const { appDataDir, appInstalledDir } = this.getAppPaths(appUrn);
      const appRepoDir = await this.getAppRepoDirectory(appUrn);
      if (!(await this.filesystem.isDirectory(appRepoDir))) {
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
        if (await this.isUmbrelPackage(appRepoDir)) {
          const app = await this.readUmbrelPackage(appUrn, appRepoDir);
          await materializeUmbrelPackage(staging, app);
          await this.prepareUmbrelFolders(appUrn, app);
        } else {
          await copyAppPackage(this.filesystem.getSafeFilePath(appRepoDir), this.filesystem.getSafeFilePath(staging));
        }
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

  public async stageAppUpdate(appUrn: AppUrn, destination: string) {
    return withAppRepositoryCustody(path.resolve(this.getRepoRoot()), async () => {
      const appRepoDir = await this.getAppRepoDirectory(appUrn);
      if (await this.isUmbrelPackage(appRepoDir)) {
        const app = await this.readUmbrelPackage(appUrn, appRepoDir);
        await materializeUmbrelPackage(destination, app);
        await this.prepareUmbrelFolders(appUrn, app);
        return;
      }
      if (!(await this.filesystem.isDirectory(appRepoDir))) throw new Error('The target app package is unavailable.');
      await copyAppPackage(this.filesystem.getSafeFilePath(appRepoDir), this.filesystem.getSafeFilePath(destination));
    });
  }

  public async getAppUpdateInfo(appUrn: AppUrn) {
    const config = await this.getAppInfoFromAppStore(appUrn, { includeDescription: false });
    const paths = { ...this.getAppPaths(appUrn), appRepoDir: await this.getAppRepoDirectory(appUrn) };

    if (config && config.compatibility?.supported !== false) {
      return {
        ...paths,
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
    const appsRepoFolder = (await this.filesystem.isDirectory(nativeFolder)) ? nativeFolder : this.getRepoRoot();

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

    return validApps.filter((app): app is string => app !== null).map((app) => `${app}:${this.storeConfig.slug}` as AppUrn);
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

  private rememberImageAsset(appUrn: AppUrn, entry: { directory: string; name: string; maxSize?: number; fromRepo: boolean }) {
    if (this.imageAssetCache.size >= 1024) this.imageAssetCache.delete(this.imageAssetCache.keys().next().value as AppUrn);
    this.imageAssetCache.set(appUrn, entry);
  }

  private async readImageAsset({ directory, name, maxSize }: { directory: string; name: string; maxSize?: number }) {
    const present = await fs.promises.lstat(path.join(directory, name)).then(
      (info) => info.isFile() || info.isSymbolicLink(),
      () => false,
    );
    const asset = present ? await readAppPackageAsset(directory, name, maxSize).catch(() => undefined) : undefined;
    return asset && { image: asset.bytes, etag: asset.etag, contentType: asset.contentType, remoteUrl: undefined };
  }

  public async getAppImage(appUrn: AppUrn) {
    const { appInstalledDir } = this.getAppPaths(appUrn);
    const cached = this.imageAssetCache.get(appUrn);
    if (cached) {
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
    const { appDir } = this.configuration.get('directories');
    const candidates = [
      ...['metadata/logo.jpg', 'metadata/icon.png', 'metadata/icon.jpg', 'metadata/icon.svg'].flatMap((name) => [
        { directory: appInstalledDir, name },
        { directory: appRepoDir, name },
      ]),
      ...['icon.png', 'icon.jpg', 'icon.svg'].map((name) => ({ directory: appRepoDir, name, maxSize: 1024 * 1024 })),
    ];
    for (const candidate of candidates) {
      const image = await this.readImageAsset(candidate);
      if (!image) continue;
      this.rememberImageAsset(appUrn, { ...candidate, fromRepo: candidate.directory === appRepoDir });
      return image;
    }
    if (this.isOfficialUmbrelStore() && (await this.filesystem.isFile(path.join(appRepoDir, 'umbrel-app.yml')))) {
      const { appName } = extractAppUrn(appUrn);
      return {
        image: null,
        etag: undefined,
        contentType: 'image/svg+xml',
        remoteUrl: `https://raw.githubusercontent.com/getumbrel/umbrel-apps-gallery/master/${appName}/icon.svg`,
      };
    }
    const fallback = path.join(appDir, 'assets', 'default-app-logo.jpg');
    return {
      image: await this.filesystem.readBinaryFile(fallback),
      etag: await this.filesystem.getFileEtag(fallback),
      contentType: 'image/jpeg',
      remoteUrl: undefined,
    };
  }

  public async getConfigJson(appUrn: AppUrn) {
    const appRepoDir = await this.getAppRepoDirectory(appUrn);
    if (await this.isUmbrelPackage(appRepoDir)) {
      return { path: path.join(appRepoDir, 'umbrel-app.yml'), content: (await this.getUmbrelMetadata(appUrn, appRepoDir)).info };
    }

    const configPath = path.join(appRepoDir, 'config.json');

    return { path: configPath, content: await readOptional(this.filesystem, configPath, () => this.filesystem.readJsonFile(configPath)) };
  }
}
