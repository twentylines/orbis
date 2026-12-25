import { isRecord } from '@/common/values';
import { readOptional, readPackageInfo } from './installed-package';
import { readAppMigrationIds, readAppMigrationSources } from './app-migrations';
import fs from 'node:fs';
import path from 'node:path';
import { addPackagedFiles, makeAppDataWritable, prepareAppDataOwners, prepareSharedFolders } from './app-data-permissions';
import { UMBREL_FILES } from '../app-stores/umbrel-catalog';
import { APP_GENERATED_COMPOSE_FILENAME, APP_REL_COMPOSE_FILENAME } from '@/common/constants';
import { extractAppUrn } from '@/common/helpers/app-helpers';
import { ConfigurationService } from '@/core/config/configuration.service';
import { FilesystemService } from '@/core/filesystem/filesystem.service';
import { LoggerService } from '@/core/logger/logger.service';
import { Injectable } from '@nestjs/common';
import { convertLegacyToYaml, dynamicComposeSchemaYaml } from '@runtipi/common/schemas';
import type { AppUrn } from '@runtipi/common/types';
import { type } from 'arktype';

const isUmbrel = (compose: unknown) => isRecord(compose) && Boolean(compose['x-orbis-umbrel']);

@Injectable()
export class AppFilesManager {
  constructor(
    private readonly configuration: ConfigurationService,
    readonly filesystem: FilesystemService,
    readonly logger: LoggerService,
  ) {}

  private getInstalledAppsFolder() {
    const { directories } = this.configuration.getConfig();

    return path.join(directories.dataDir, 'apps');
  }

  public getAppPaths(appUrn: AppUrn) {
    const { directories } = this.configuration.getConfig();

    const { appStoreId, appName } = extractAppUrn(appUrn);

    return {
      appDataDir: path.join(directories.appDataDir, appStoreId, appName),
      appInstalledDir: path.join(this.getInstalledAppsFolder(), appStoreId, appName),
    };
  }

  public async getAppMigrationIds(appUrn: AppUrn, packageDirectory = this.getAppPaths(appUrn).appInstalledDir): Promise<string[]> {
    return [...(await readAppMigrationIds(this.filesystem.getSafeFilePath(packageDirectory)))];
  }

  public getAppMigrations(appUrn: AppUrn, packageDirectory = this.getAppPaths(appUrn).appInstalledDir, selectedIds?: readonly string[]) {
    return readAppMigrationSources(this.filesystem.getSafeFilePath(packageDirectory), selectedIds);
  }

  public async installedAppInfoRevision(appUrn: AppUrn) {
    try {
      const config = path.join(this.getAppPaths(appUrn).appInstalledDir, 'config.json');
      const stat = await fs.promises.lstat(this.filesystem.getSafeFilePath(config), { bigint: true });
      if (stat.isFile()) return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
    } catch {
      // Let the ordinary read handle unavailable files and installation transitions.
    }
  }

  /**
   * Get the app info from the installed apps apps
   * @param id - The app id
   */
  public async getInstalledAppInfo(appUrn: AppUrn, stagedDirectory?: string, { includeDescription = true } = {}) {
    try {
      const directory = stagedDirectory ?? this.getAppPaths(appUrn).appInstalledDir;
      return (await readPackageInfo(this, appUrn, directory, includeDescription)) ?? null;
    } catch {
      return null;
    }
  }

  /**
   * Get the docker-compose.json file content from the installed app
   * @param appUrn - The app id
   * @returns The content of docker-compose.yml as a string, or null if not found
   */
  public async getGeneratedDockerComposeYaml(appUrn: AppUrn) {
    const { appInstalledDir } = this.getAppPaths(appUrn);
    const dockerComposePath = path.join(appInstalledDir, APP_GENERATED_COMPOSE_FILENAME);

    try {
      if (await this.filesystem.isFile(dockerComposePath)) {
        const content = await this.filesystem.readTextFile(dockerComposePath);
        return { path: dockerComposePath, content };
      }

      // Check for legacy generated file (docker-compose.yml without x-runtipi)
      const legacyPath = path.join(appInstalledDir, APP_REL_COMPOSE_FILENAME);
      if (await this.filesystem.isFile(legacyPath)) {
        const legacyContent = await this.filesystem.readYamlFile(legacyPath);
        // If it DOES NOT have x-runtipi, it is the old generated file
        if (legacyContent && typeof legacyContent === 'object' && !('x-runtipi' in legacyContent)) {
          const content = await this.filesystem.readTextFile(legacyPath);
          return { path: legacyPath, content };
        }
      }
    } catch (error) {
      this.logger.error(`Error getting ${APP_GENERATED_COMPOSE_FILENAME} for installed app ${appUrn}:`, error);
    }

    return { path: dockerComposePath, content: null };
  }

  /**
   * Get the source docker-compose.yml file content from the installed app
   * @param appUrn - The app id
   * @returns The content as a DynamicComposeSchemaYaml object and path
   */
  public async getSourceDockerComposeYaml(appUrn: AppUrn, stagedDirectory?: string) {
    const appInstalledDir = stagedDirectory ?? this.getAppPaths(appUrn).appInstalledDir;

    // 1. Try new source name: docker-compose.yml
    const appYamlPath = path.join(appInstalledDir, APP_REL_COMPOSE_FILENAME);

    const content = await readOptional(this.filesystem, appYamlPath, () => this.filesystem.readYamlFile(appYamlPath));

    // Check if it has metadata (valid source file)
    if (content && typeof content === 'object' && 'x-runtipi' in content) {
      const compose = dynamicComposeSchemaYaml(content);

      if (compose instanceof type.errors) {
        throw new Error(`Invalid ${APP_REL_COMPOSE_FILENAME} format for app ${appUrn}.`);
      }

      return { path: appYamlPath, content: compose };
    }

    // 2. Fallback to legacy source: docker-compose.json
    const dockerComposeLegacyPath = path.join(appInstalledDir, 'docker-compose.json');

    try {
      if (await this.filesystem.isFile(dockerComposeLegacyPath)) {
        const jsonContent = await this.filesystem.readJsonFile(dockerComposeLegacyPath);

        const compose = dynamicComposeSchemaYaml(convertLegacyToYaml(jsonContent));

        if (compose instanceof type.errors) {
          this.logger.error(compose.summary);
          throw new Error(`Invalid docker-compose.json format for app ${appUrn}.`);
        }

        return { path: dockerComposeLegacyPath, content: compose };
      }
    } catch (error) {
      this.logger.error(`Error getting docker-compose.json for installed app ${appUrn}:`, error);
    }

    return { path: appYamlPath, content: null };
  }

  /**
   * Write the docker-compose.yml file to the installed app folder
   * @param appUrn - The app id
   * @param composeFile - The content of the docker-compose.yml file
   */
  public async writeDockerComposeYml(appUrn: AppUrn, composeFile: string) {
    const { appInstalledDir } = this.getAppPaths(appUrn);
    const dockerComposePath = path.join(appInstalledDir, APP_GENERATED_COMPOSE_FILENAME);

    if (!(await this.filesystem.writeTextFile(dockerComposePath, composeFile))) {
      throw new Error(`Failed to write generated docker compose file for ${appUrn}`);
    }
  }

  public async deleteAppFolder(appUrn: AppUrn) {
    const { appInstalledDir } = this.getAppPaths(appUrn);
    if (!(await this.filesystem.removeDirectory(appInstalledDir))) throw new Error('The installed app files could not be removed.');
  }

  public async deleteAppDataDir(appUrn: AppUrn) {
    const { appDataDir } = this.getAppPaths(appUrn);
    if (!(await this.filesystem.removeDirectory(appDataDir))) throw new Error('The app data could not be removed.');
  }

  public async createAppDataDir(appUrn: AppUrn) {
    const { appDataDir } = this.getAppPaths(appUrn);
    await this.filesystem.createDirectory(appDataDir);
  }

  /**
   * Set the permissions for the app data directory
   * @param appUrn - The app id
   */
  public async setAppDataDirPermissions(appUrn: AppUrn) {
    const { appDataDir } = this.getAppPaths(appUrn);
    await makeAppDataWritable(this.filesystem.getSafeFilePath(appDataDir));
    await this.prepareAppData(appUrn);
  }

  /** Umbrel apps: adds the files and folders that this version of an app needs and does not have yet. Returns how to take them back. */
  public async prepareAppData(appUrn: AppUrn, directory = this.getAppPaths(appUrn).appInstalledDir) {
    const root = this.filesystem.getSafeFilePath(this.getAppPaths(appUrn).appDataDir);
    const added: (() => Promise<unknown>)[] = [];
    const undo = async () => {
      for (const step of added.reverse()) await step().catch((error) => this.logger.warn(`An added file of ${appUrn} could not be removed.`, error));
    };
    const { content } = await this.getSourceDockerComposeYaml(appUrn, directory);
    if (!isUmbrel(content)) return undo;
    await this.prepareSharedFolders(appUrn, directory);
    try {
      await addPackagedFiles(this.filesystem.getSafeFilePath(directory), root, UMBREL_FILES, added);
      await prepareAppDataOwners(root, content, this.unprepared(appUrn), added);
    } catch (error) {
      await undo();
      throw error;
    }
    return undo;
  }

  public async prepareSharedFolders(appUrn: AppUrn, directory: string) {
    const { content } = await this.getSourceDockerComposeYaml(appUrn, directory);
    if (!isUmbrel(content)) return;
    await prepareSharedFolders(path.join(this.configuration.getConfig().directories.dataDir, 'media'), content, this.unprepared(appUrn));
  }

  private unprepared(appUrn: AppUrn) {
    return (error: Error) => this.logger.warn(`A folder of ${appUrn} could not be prepared: ${error.message}`);
  }

  public async getAppEnv(appUrn: AppUrn) {
    const { appDataDir } = this.getAppPaths(appUrn);

    const envPath = path.join(appDataDir, 'app.env');

    if (!(await this.filesystem.isFile(envPath))) return { path: envPath, content: '' };
    const content = await this.filesystem.readTextFile(envPath);
    if (content === null) throw new Error(`Failed to read app environment for ${appUrn}`);
    return { path: envPath, content };
  }

  public async writeAppEnv(appUrn: AppUrn, env: string) {
    const { appDataDir } = this.getAppPaths(appUrn);

    const envPath = path.join(appDataDir, 'app.env');

    return this.filesystem.writePrivateTextFile(envPath, env);
  }

  private async getUserConfig(appUrn: AppUrn, name: string) {
    const { directories } = this.configuration.getConfig();
    const { appStoreId, appName } = extractAppUrn(appUrn);
    const file = path.join(directories.dataDir, 'user-config', appStoreId, appName, name);
    return { path: file, content: await readOptional(this.filesystem, file, () => this.filesystem.readTextFile(file)) };
  }

  /**
   * Get the user env file content
   * @param appUrn - The app id
   */
  public getUserEnv(appUrn: AppUrn) {
    return this.getUserConfig(appUrn, 'app.env');
  }

  /**
   * Get the user compose file content
   * @param appUrn - The app id
   */
  public getUserComposeFile(appUrn: AppUrn) {
    return this.getUserConfig(appUrn, 'docker-compose.yml');
  }

  /**
   * Get the config.json file content from the installed app
   * @param appUrn - The app id
   * @returns The content of config.json as a string, or null if not found
   */
  public async getConfigJson(appUrn: AppUrn) {
    const { appInstalledDir } = this.getAppPaths(appUrn);
    const configPath = path.join(appInstalledDir, 'config.json');

    return { path: configPath, content: await readOptional(this.filesystem, configPath, () => this.filesystem.readJsonFile(configPath)) };
  }
}
