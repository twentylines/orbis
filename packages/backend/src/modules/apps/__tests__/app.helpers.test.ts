import { createAppUrn } from '@/common/helpers/app-helpers';
import { ConfigurationService } from '@/core/config/configuration.service';
import { FilesystemService } from '@/core/filesystem/filesystem.service';
import { LoggerService } from '@/core/logger/logger.service';
import { StartAppCommand } from '@/modules/app-lifecycle/commands/power-app-commands';
import { DockerService } from '@/modules/docker/docker.service';
import { EnvUtils } from '@/modules/env/env.utils';
import type { ModuleRef } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import type { AppInfo } from '@runtipi/common/schemas';
import type { AppUrn } from '@runtipi/common/types';
import { fromPartial } from '@total-typescript/shoehorn';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mock } from 'vitest-mock-extended';
import { AppFilesManager } from '../app-files-manager';
import { AppHelpers } from '../app.helpers';

describe('AppHelpers', () => {
  let appHelpers: AppHelpers;
  let appFilesManager = mock<AppFilesManager>();
  let config = mock<ConfigurationService>();
  const envUtils = new EnvUtils();
  const testAppUrn: AppUrn = createAppUrn('test-app', 'test-store');
  const testAppEnv = '/app-data/test-store/test-app/app.env';
  const writtenEnv = () => envUtils.envStringToMap(appFilesManager.writeAppEnv.mock.lastCall?.[1] ?? '');

  afterEach(() => vi.restoreAllMocks());

  beforeEach(async () => {
    vi.clearAllMocks();
    const moduleRef = await Test.createTestingModule({
      providers: [AppHelpers, { provide: EnvUtils, useValue: envUtils }],
    })
      .useMocker(mock)
      .compile();

    appHelpers = moduleRef.get(AppHelpers);
    appFilesManager = moduleRef.get(AppFilesManager);
    config = moduleRef.get(ConfigurationService);
  });

  describe('generateEnvFile', () => {
    const mockAppInfo: AppInfo = {
      id: 'test-app',
      urn: testAppUrn,
      name: 'Test App',
      author: 'Test Author',
      port: 8080,
      https: false,
      no_gui: false,
      available: true,
      exposable: true,
      dynamic_config: true,
      source: 'http://example.com',
      version: '1.0.0',
      categories: ['utilities'],
      description: 'Test description',
      short_desc: 'Test short description',
      website: 'http://example.com',
      supported_architectures: [],
      created_at: Date.now(),
      updated_at: Date.now(),
      deprecated: false,
      tipi_version: 1,
      force_expose: false,
      force_pull: false,
      generate_vapid_keys: false,
      form_fields: [],
    };

    beforeEach(() => {
      config.getConfig.mockReturnValue(
        fromPartial({
          internalIp: '127.0.0.1',
          rootFolderHost: '/opt/runtipi',
          userSettings: {
            appDataPath: '/opt/runtipi',
            localDomain: 'local.test',
            timeZone: 'Etc/UTC',
          },
        }),
      );

      appFilesManager.getInstalledAppInfo.mockResolvedValue(mockAppInfo);
      appFilesManager.getAppEnv.mockResolvedValue({ path: testAppEnv, content: '' });
      appFilesManager.writeAppEnv.mockResolvedValue(true);
    });

    it('should throw an error if app is not found', async () => {
      // Arrange
      appFilesManager.getInstalledAppInfo.mockResolvedValue(null);

      // Act & Assert
      await expect(appHelpers.generateEnvFile(testAppUrn, {})).rejects.toThrow(`App ${testAppUrn} not found`);
    });

    it('should set default env variables correctly', async () => {
      // Act
      await appHelpers.generateEnvFile(testAppUrn, {});

      // Assert
      expect(writtenEnv().get('APP_PORT')).toBe('8080');
      expect(writtenEnv().get('APP_ID')).toBe('test-app-test-store');
      expect(writtenEnv().get('ROOT_FOLDER_HOST')).toBe('/opt/runtipi');
      expect(writtenEnv().get('APP_DATA_DIR')).toBe('/opt/runtipi/app-data/test-store/test-app');
    });

    it('keeps public interpolation values and app-owned fields while discarding legacy Core variables', async () => {
      const forbidden = () => {
        throw new Error('Core environment data accessed while generating an app file');
      };
      Object.defineProperties(
        config.getConfig(),
        Object.fromEntries(['envFilePath', 'jwtSecret', 'database', 'queue'].map((key) => [key, { get: forbidden }])),
      );
      const legacyValue = 'synthetic-legacy-core-value';
      appFilesManager.getAppEnv.mockResolvedValue({
        path: testAppEnv,
        content: [
          `JWT_SECRET=${legacyValue}`,
          `POSTGRES_PASSWORD=${legacyValue}`,
          `RABBITMQ_PASSWORD=${legacyValue}`,
          `UNRELATED_SETTING=${legacyValue}`,
          'APP_RANDOM=kept-app-random',
        ].join('\n'),
      });
      appFilesManager.getInstalledAppInfo.mockResolvedValue({
        ...mockAppInfo,
        form_fields: [
          { env_variable: 'POSTGRES_PASSWORD', label: 'App database password', type: 'text', required: true },
          { env_variable: 'APP_RANDOM', label: 'App token', type: 'random', required: false },
        ],
      });

      await appHelpers.generateEnvFile(testAppUrn, { POSTGRES_PASSWORD: 'app-owned-fixture-value', exposedLocal: true });

      const env = writtenEnv();
      expect(env.get('LOCAL_DOMAIN')).toBe('local.test');
      expect(env.get('TZ')).toBe('Etc/UTC');
      expect(env.get('INTERNAL_IP')).toBe('127.0.0.1');
      expect(env.get('APP_LOCAL_DOMAIN')).toBe('test-app-test-store.local.test');
      expect(env.get('POSTGRES_PASSWORD')).toBe('app-owned-fixture-value');
      expect(env.get('APP_RANDOM')).toBe('kept-app-random');
      expect(['JWT_SECRET', 'RABBITMQ_PASSWORD', 'UNRELATED_SETTING'].some((key) => env.has(key))).toBe(false);
      expect([...env.values()].includes(legacyValue)).toBe(false);
      expect(appFilesManager.getUserEnv).not.toHaveBeenCalled();
    });

    it('does not launch an app when writing the isolated environment fails', async () => {
      const filesystem = mock<FilesystemService>();
      const logger = mock<LoggerService>();
      const dockerService = mock<DockerService>();
      config.getConfig.mockReturnValue({
        ...config.getConfig(),
        directories: { appDataDir: '/app-data', appDir: '/app', dataDir: '/data' },
      });
      const files = new AppFilesManager(config, filesystem, logger);
      vi.spyOn(files, 'getInstalledAppInfo').mockResolvedValue(mockAppInfo);
      vi.spyOn(files, 'getAppEnv').mockResolvedValue({ path: testAppEnv, content: 'LEGACY_ENV=synthetic-already-present' });
      filesystem.writePrivateTextFile.mockResolvedValue(false);
      const helpers = new AppHelpers(files, config, envUtils);
      const providers = new Map<unknown, unknown>([
        [AppFilesManager, files],
        [AppHelpers, helpers],
        [DockerService, dockerService],
        [LoggerService, logger],
      ]);
      const moduleRef = mock<ModuleRef>();
      moduleRef.get.mockImplementation((token) => providers.get(token) as never);
      class StartWithPreparedCompose extends StartAppCommand {
        protected override async ensureAppDir() {
          return undefined;
        }
      }

      const start = new StartWithPreparedCompose(moduleRef, fromPartial({}));
      await expect(start.execute(testAppUrn, {})).resolves.toEqual({
        success: false,
        message: `Failed to write app environment for ${testAppUrn}`,
      });
      expect(filesystem.writePrivateTextFile).toHaveBeenCalledOnce();
      expect(filesystem.writePrivateTextFile.mock.lastCall?.[0]).toBe(testAppEnv);
      expect(dockerService.composeApp).not.toHaveBeenCalled();
    });

    it('should handle form port override', async () => {
      // Arrange
      const customPort = 9090;

      // Act
      await appHelpers.generateEnvFile(testAppUrn, { port: customPort });

      // Assert
      expect(writtenEnv().get('APP_PORT')).toBe(String(customPort));
    });

    it('should generate VAPID keys if configured', async () => {
      // Arrange
      const appInfoWithVapid = { ...mockAppInfo, generate_vapid_keys: true };
      appFilesManager.getInstalledAppInfo.mockResolvedValue(appInfoWithVapid);

      const mockVapidKeys = {
        publicKey: 'test-public-key',
        privateKey: 'test-private-key',
      };
      vi.spyOn(envUtils, 'generateVapidKeys').mockReturnValue(mockVapidKeys);

      // Act
      await appHelpers.generateEnvFile(testAppUrn, {});

      // Assert
      expect(writtenEnv().get('VAPID_PUBLIC_KEY')).toBe(mockVapidKeys.publicKey);
      expect(writtenEnv().get('VAPID_PRIVATE_KEY')).toBe(mockVapidKeys.privateKey);
    });

    it('should reuse existing VAPID keys if available', async () => {
      // Arrange
      appFilesManager.getAppEnv.mockResolvedValue({
        path: testAppEnv,
        content: 'VAPID_PUBLIC_KEY=existing-public-key\nVAPID_PRIVATE_KEY=existing-private-key',
      });

      const appInfoWithVapid = { ...mockAppInfo, generate_vapid_keys: true };
      appFilesManager.getInstalledAppInfo.mockResolvedValue(appInfoWithVapid);

      // Act
      await appHelpers.generateEnvFile(testAppUrn, {});

      // Assert
      expect(writtenEnv().get('VAPID_PUBLIC_KEY')).toBe('existing-public-key');
      expect(writtenEnv().get('VAPID_PRIVATE_KEY')).toBe('existing-private-key');
    });

    it('should set correct domain settings when app is exposed', async () => {
      // Arrange
      const domain = 'test.example.com';

      // Act
      await appHelpers.generateEnvFile(testAppUrn, {
        exposed: true,
        domain,
      });

      // Assert
      expect(writtenEnv().get('APP_EXPOSED')).toBe('true');
      expect(writtenEnv().get('APP_DOMAIN')).toBe(domain);
      expect(writtenEnv().get('APP_HOST')).toBe(domain);
      expect(writtenEnv().get('APP_PROTOCOL')).toBe('https');
    });

    it('should set correct domain settings for local exposure', async () => {
      // Act
      await appHelpers.generateEnvFile(testAppUrn, {
        exposedLocal: true,
        openPort: false,
      });

      // Assert
      expect(writtenEnv().get('APP_DOMAIN')).toBe('test-app-test-store.local.test');
      expect(writtenEnv().get('APP_HOST')).toBe('test-app-test-store.local.test');
      expect(writtenEnv().get('APP_PROTOCOL')).toBe('https');
    });

    it('should set correct domain settings for internal access', async () => {
      // Arrange
      const port = 8080;

      // Act
      await appHelpers.generateEnvFile(testAppUrn, { port });

      // Assert
      expect(writtenEnv().get('APP_DOMAIN')).toBe('127.0.0.1:8080');
      expect(writtenEnv().get('APP_HOST')).toBe('127.0.0.1');
      expect(writtenEnv().get('APP_PROTOCOL')).toBe('http');
    });

    it('should throw error for required form fields', async () => {
      // Arrange
      const appInfoWithRequired = {
        ...mockAppInfo,
        form_fields: [
          {
            env_variable: 'REQUIRED_VAR',
            label: 'Required Variable',
            required: true,
            type: 'text' as const,
          },
        ],
      };
      appFilesManager.getInstalledAppInfo.mockResolvedValue(appInfoWithRequired);

      // Act & Assert
      await expect(appHelpers.generateEnvFile(testAppUrn, {})).rejects.toThrow('Variable Required Variable is required');
    });

    it('does not let a submitted value replace an Umbrel seed on install or update', async () => {
      const info: AppInfo = {
        ...mockAppInfo,
        catalog_format: 'umbrel',
        form_fields: [{ env_variable: 'TOKEN', type: 'random', required: false, label: 'Seed' }],
      };
      vi.spyOn(envUtils, 'createRandomString').mockReturnValue('generated');
      const render = async () => envUtils.envStringToMap(await appHelpers.renderAppEnv(testAppUrn, info, { TOKEN: 'guessable' })).get('TOKEN');
      expect(await render()).toBe('generated');
      appFilesManager.getAppEnv.mockResolvedValue({ path: testAppEnv, content: 'TOKEN=original' });
      expect(await render()).toBe('original');
    });

    it('should handle random type form fields', async () => {
      // Arrange
      const appInfoWithRandom = {
        ...mockAppInfo,
        form_fields: [
          {
            env_variable: 'RANDOM_VAR',
            type: 'random' as const,
            min: 16,
            label: 'Random Variable',
            required: false,
            options: undefined,
            tooltip: undefined,
            force_write: undefined,
            value: undefined,
            placeholder: undefined,
            encoding: undefined,
            max: undefined,
          },
        ],
      };
      appFilesManager.getInstalledAppInfo.mockResolvedValue(appInfoWithRandom);

      const randomString = 'random-string';
      const generate = vi.spyOn(envUtils, 'createRandomString').mockReturnValue(randomString);

      // Act
      await appHelpers.generateEnvFile(testAppUrn, {});

      // Assert
      expect(writtenEnv().get('RANDOM_VAR')).toBe(randomString);
      expect(generate).toHaveBeenCalledWith('RANDOM_VAR', 16, undefined);
    });

    it.each([
      ['a supplied value first', 'chosen', 'saved', 'chosen'],
      ['the saved value when none is supplied', '', 'saved', 'saved'],
      ['a new value when the saved one is blank', undefined, ' ', 'generated'],
    ])('uses %s for a random field', async (_name, supplied, saved, expected) => {
      appFilesManager.getInstalledAppInfo.mockResolvedValue({
        ...mockAppInfo,
        form_fields: [{ env_variable: 'TOKEN', label: 'Token', type: 'random', required: false }],
      });
      appFilesManager.getAppEnv.mockResolvedValue({ path: testAppEnv, content: `OTHER=1\r\nTOKEN=${saved}\r\n` });
      vi.spyOn(envUtils, 'createRandomString').mockReturnValue('generated');
      await appHelpers.generateEnvFile(testAppUrn, { TOKEN: supplied });
      expect(writtenEnv().get('TOKEN')).toBe(expected);
    });

    it.each([
      [undefined, '127.0.0.1:8080'],
      [9100, '127.0.0.1:9100'],
    ])('names the address of an app whose chosen port is %s', async (port, address) => {
      appFilesManager.getInstalledAppInfo.mockResolvedValue(mockAppInfo);
      await appHelpers.generateEnvFile(testAppUrn, { port });
      expect(writtenEnv().get('APP_DOMAIN')).toBe(address);
    });

    it('should write the transformed env map to file', async () => {
      // Arrange
      appFilesManager.getInstalledAppInfo.mockResolvedValue({
        ...mockAppInfo,
        form_fields: [{ env_variable: 'TEST_VAR', label: 'Test field', type: 'text', required: false }],
      });

      // Act
      await appHelpers.generateEnvFile(testAppUrn, { TEST_VAR: 'test=value' });

      // Assert
      expect(appFilesManager.writeAppEnv).toHaveBeenCalledOnce();
      expect(writtenEnv().get('TEST_VAR')).toBe('test=value');
    });

    const field = (type: 'text' | 'number' | 'boolean', value: string | number | boolean) => ({
      env_variable: `${type.toUpperCase()}_WITH_DEFAULT`,
      label: `${type} field`,
      type,
      default: value,
      required: false,
    });

    it.each([
      [
        'a missing value',
        [field('text', 'default-text-value'), field('number', 42), field('boolean', true)],
        {},
        { TEXT_WITH_DEFAULT: 'default-text-value', NUMBER_WITH_DEFAULT: '42', BOOLEAN_WITH_DEFAULT: 'true' },
      ],
      ['an empty text', [field('text', 'default-value')], { TEXT_WITH_DEFAULT: '' }, { TEXT_WITH_DEFAULT: 'default-value' }],
    ])('should use the default for %s', async (_name, form_fields, form, expected) => {
      appFilesManager.getInstalledAppInfo.mockResolvedValue({ ...mockAppInfo, form_fields });
      await appHelpers.generateEnvFile(testAppUrn, form);
      expect(Object.fromEntries(writtenEnv())).toMatchObject(expected);
    });

    it.each([
      ['a text', field('text', 'default-value'), 'custom-value'],
      ['zero', field('number', 100), 0],
      ['false', field('boolean', true), false],
    ])('should prefer %s from the form over the default', async (_name, form_field, value) => {
      appFilesManager.getInstalledAppInfo.mockResolvedValue({ ...mockAppInfo, form_fields: [form_field] });
      await appHelpers.generateEnvFile(testAppUrn, { [form_field.env_variable]: value });
      expect(writtenEnv().get(form_field.env_variable)).toBe(String(value));
    });
  });
});
