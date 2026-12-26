import fs from 'node:fs';
import path from 'node:path';
import * as permissions from './modules/apps/app-data-permissions';
import { AppService } from '@/app.service';
import { LocalTlsService } from '@/core/local-tls/local-tls.service';
import { APP_DATA_DIR, APP_DIR, DATA_DIR } from '@/common/constants';
import { ConfigurationService } from '@/core/config/configuration.service';
import { FilesystemService } from '@/core/filesystem/filesystem.service';
import type { FsMock } from '@/tests/__mocks__/fs';
import { GithubService } from '@/utils/github/github.service';
import { Test } from '@nestjs/testing';
import { fromPartial } from '@total-typescript/shoehorn';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mock } from 'vitest-mock-extended';
import { DOCKERODE } from '@/modules/docker/docker.module';
import { AppStatusSyncService } from '@/modules/app-lifecycle/app-status-sync.service';
import { AppLifecycleService } from '@/modules/app-lifecycle/app-lifecycle.service';
import YAML from 'yaml';
import { LoggerService } from '@/core/logger/logger.service';
import { MarketplaceService } from '@/modules/marketplace/marketplace.service';
import { RepoEventsQueue } from '@/modules/queue/entities/repo-events';

const TRAEFIK_CONFIG = `api:
  dashboard: true
  insecure: true

entryPoints:
  web:
    address: ":80"
    forwardedHeaders:
      insecure: true
      trustedIPs:
        - "127.0.0.1/32"
  websecure:
    address: ":443"
    forwardedHeaders:
      trustedIPs:
        - "127.0.0.1/32"
    http:
      tls:
        certResolver: myresolver
`;

describe('AppService', () => {
  let appService: AppService;
  let configurationService = mock<ConfigurationService>();
  let githubService = mock<GithubService>();
  let appStatusSyncService = mock<AppStatusSyncService>();
  let appLifecycleService = mock<AppLifecycleService>();
  let pruneNetworks = vi.fn();
  let loggerService = mock<LoggerService>();
  let marketplace = mock<MarketplaceService>();
  let repoQueue = mock<RepoEventsQueue>();

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  beforeEach(async () => {
    pruneNetworks = vi.fn();
    loggerService = mock<LoggerService>();
    const docker = { pruneNetworks };
    const moduleRef = await Test.createTestingModule({
      providers: [
        AppService,
        FilesystemService,
        { provide: LoggerService, useValue: loggerService },
        {
          provide: DOCKERODE,
          useFactory: () => docker,
          inject: [],
        },
      ],
    })
      .useMocker(() => mock())
      .compile();

    appService = moduleRef.get(AppService);
    configurationService = moduleRef.get(ConfigurationService);
    githubService = moduleRef.get(GithubService);
    appStatusSyncService = moduleRef.get(AppStatusSyncService);
    appStatusSyncService.syncAllAppStatuses.mockResolvedValue({ success: true, message: 'Synced', syncedCount: 0, skippedCount: 0, totalApps: 0 });
    appLifecycleService = moduleRef.get(AppLifecycleService);
    loggerService = moduleRef.get(LoggerService);
    marketplace = moduleRef.get(MarketplaceService);
    marketplace.initialize.mockResolvedValue(undefined);
    repoQueue = moduleRef.get(RepoEventsQueue);
  });

  it('delegates TLS renewal without deleting the installed certificate folder', async () => {
    const tls = mock<LocalTlsService>();
    Reflect.set(appService, 'localTls', tls);
    const remove = vi.spyOn(FilesystemService.prototype, 'removeFile');
    await appService.generateTlsCertificates({ localDomain: 'orbis.lan' });
    expect(tls.ensure).toHaveBeenCalledExactlyOnceWith('orbis.lan');
    expect(remove).not.toHaveBeenCalled();
    const failure = new Error('TLS renewal needs review');
    tls.ensure.mockRejectedValueOnce(failure);
    await expect(appService.generateTlsCertificates({ localDomain: 'orbis.lan' })).resolves.toBeUndefined();
    expect(loggerService.error).toHaveBeenCalledWith(failure);
    const erofs = Object.assign(new Error('EROFS: read-only file system'), { code: 'EROFS' });
    tls.ensure.mockRejectedValueOnce(erofs);
    await expect(appService.generateTlsCertificates({ localDomain: 'orbis.lan' })).resolves.toBeUndefined();
    expect(loggerService.error).toHaveBeenCalledWith(expect.stringContaining('Local TLS storage is read-only'));
    expect(remove).not.toHaveBeenCalled();
    remove.mockRestore();
  });

  it('keeps account secrets and private configuration out of startup diagnostics', async () => {
    const privateValue = 'do-not-log';
    configurationService.getConfig.mockReturnValue(
      fromPartial({
        version: '4.10.1',
        architecture: 'arm64',
        userSettings: { logLevel: 'debug', localDomain: 'local.test' },
        database: { password: privateValue },
        jwtSecret: privateValue,
        rootFolderHost: privateValue,
        __prod__: false,
      }),
    );
    vi.spyOn(appService, 'copyAssets').mockResolvedValue();
    vi.spyOn(appService, 'generateTlsCertificates').mockResolvedValue();
    await appService.bootstrap();
    expect(loggerService.debug).toHaveBeenCalled();
    expect(JSON.stringify(loggerService.debug.mock.calls)).not.toContain(privateValue);
  });

  it('reconciles persisted application states before serving the dashboard', async () => {
    configurationService.getConfig.mockReturnValue(
      fromPartial({ version: '4.10.1', userSettings: { logLevel: 'info', localDomain: 'local.test' }, __prod__: false }),
    );
    vi.spyOn(appService, 'copyAssets').mockResolvedValue();
    vi.spyOn(appService, 'generateTlsCertificates').mockResolvedValue();

    await appService.bootstrap();

    expect(appStatusSyncService.syncAllAppStatuses).toHaveBeenCalledOnce();
    expect(pruneNetworks).toHaveBeenCalledOnce();
    expect(pruneNetworks).toHaveBeenCalledWith({ filters: { label: ['orbis.managed=true'] } });
    expect(appLifecycleService.resumeUnfinished).toHaveBeenCalledBefore(appStatusSyncService.syncAllAppStatuses);
  });

  it('prepares retained stores before app reconciliation and defers slow repository work until after listening', async () => {
    configurationService.getConfig.mockReturnValue(
      fromPartial({ version: '4.10.1', userSettings: { logLevel: 'info', localDomain: 'local.test' }, __prod__: false }),
    );
    vi.spyOn(appService, 'copyAssets').mockResolvedValue();
    vi.spyOn(appService, 'generateTlsCertificates').mockResolvedValue();
    const refresh = Promise.withResolvers<{ success: boolean; message: string }>();
    repoQueue.publish.mockReturnValue(refresh.promise);

    await appService.bootstrap();
    expect(marketplace.initialize).toHaveBeenCalledExactlyOnceWith({ refreshRepositories: false });
    expect(marketplace.initialize).toHaveBeenCalledBefore(appStatusSyncService.syncAllAppStatuses);
    expect(repoQueue.publish).not.toHaveBeenCalled();

    appService.refreshCatalogueAfterListen();
    appService.refreshCatalogueAfterListen();
    expect(repoQueue.publish).toHaveBeenCalledExactlyOnceWith({ command: 'update_all' });
    refresh.resolve({ success: false, message: 'Unavailable' });
    await refresh.promise;
    expect(loggerService.warn).toHaveBeenCalledWith('The app catalogue refresh failed. Using the retained catalogue.');
  });

  it('keeps repository work held when status reconciliation or restore admission fails', async () => {
    configurationService.getConfig.mockReturnValue(fromPartial({ version: '4.10.1', userSettings: {}, __prod__: false }));
    vi.spyOn(appService, 'copyAssets').mockResolvedValue();
    vi.spyOn(appService, 'generateTlsCertificates').mockResolvedValue();
    appStatusSyncService.syncAllAppStatuses.mockRejectedValueOnce(new Error('Could not reconcile app status'));

    await appService.bootstrap();
    appService.refreshCatalogueAfterListen();
    expect(repoQueue.publish).not.toHaveBeenCalled();

    appLifecycleService.resumeUnfinished.mockRejectedValueOnce(new Error('Restore recovery requires available storage'));
    await expect(appService.bootstrap()).rejects.toThrow('Restore recovery requires available storage');
    appService.refreshCatalogueAfterListen();
    expect(repoQueue.publish).not.toHaveBeenCalled();
  });

  it('returns installed and cached release information synchronously', () => {
    const version = '4.12.0';
    const news = { current: version, latest: version, body: '', releases: [], status: 'unavailable' as const, checkedAt: null };
    configurationService.getConfig.mockReturnValueOnce(fromPartial({ version }));
    githubService.getCachedReleaseNews.mockReturnValueOnce(news);

    expect(appService.getVersion()).toEqual(news);
    expect(githubService.getCachedReleaseNews).toHaveBeenCalledWith(version);
    expect(githubService.refreshReleaseNews).not.toHaveBeenCalled();
  });

  describe('copyAssets', () => {
    it('never retries a rejected media path with an unchecked directory creation', async () => {
      configurationService.getConfig.mockReturnValueOnce(
        fromPartial({ directories: { appDir: APP_DIR, dataDir: DATA_DIR, appDataDir: APP_DATA_DIR }, userSettings: { persistTraefikConfig: true } }),
      );
      vi.spyOn(permissions, 'createOpenFolder').mockRejectedValue(new Error('Linked folder'));
      await appService.copyAssets();
      expect(fs.existsSync(path.join(DATA_DIR, 'media/downloads/watch'))).toBe(false);
      expect(loggerService.warn).toHaveBeenCalledWith('Could not prepare media/downloads/watch.', expect.any(Error));
    });

    it('should create base folder structure', async () => {
      vi.spyOn(permissions, 'createOpenFolder').mockImplementation(async (root, relative) => {
        await fs.promises.mkdir(path.join(root, relative), { recursive: true });
      });
      // arrange
      const appDir = APP_DIR;
      const dataDir = DATA_DIR;
      const appDataDir = APP_DATA_DIR;
      const directories = { appDir, dataDir, appDataDir };
      configurationService.getConfig.mockReturnValueOnce(fromPartial({ directories, userSettings: { persistTraefikConfig: false } }));

      // act
      await appService.copyAssets();

      // assert
      expect((fs as unknown as FsMock).tree()).toMatchSnapshot();
    });

    it('should use only configured trusted proxy IPs in traefik config', async () => {
      const appDir = APP_DIR;
      const dataDir = DATA_DIR;
      const appDataDir = APP_DATA_DIR;
      const directories = { appDir, dataDir, appDataDir };
      const fsMock = fs as unknown as FsMock;
      fsMock.__applyMockFiles({
        [path.join(APP_DIR, 'assets', 'traefik', 'traefik.yml')]: TRAEFIK_CONFIG,
        [path.join(APP_DIR, 'assets', 'traefik', 'dynamic', 'dynamic.yml')]: '',
      });
      configurationService.getConfig.mockReturnValueOnce(fromPartial({ directories, userSettings: { persistTraefikConfig: false } }));
      configurationService.get.calledWith('traefik').mockReturnValueOnce({
        trustedProxyIps: ['203.0.113.10/32', '2001:db8::/32', '203.0.113.10/32'],
      });

      await appService.copyAssets();

      const destination = path.join(DATA_DIR, 'traefik', 'traefik.yml');
      const output = await fs.promises.readFile(destination, 'utf8');
      expect((await fs.promises.stat(destination)).mode & 0o022).toBe(0);
      const parsed = YAML.parse(output);
      expect(parsed.entryPoints.web.forwardedHeaders.insecure).toBe(true);
      expect(parsed.entryPoints.web.forwardedHeaders.trustedIPs).toEqual(['203.0.113.10/32', '2001:db8::/32']);
      expect(parsed.entryPoints.websecure.forwardedHeaders.trustedIPs).toEqual(['203.0.113.10/32', '2001:db8::/32']);
    });

    it('should remove default trusted proxy IPs from traefik config when none are configured', async () => {
      const appDir = APP_DIR;
      const dataDir = DATA_DIR;
      const appDataDir = APP_DATA_DIR;
      const directories = { appDir, dataDir, appDataDir };
      const fsMock = fs as unknown as FsMock;
      fsMock.__applyMockFiles({
        [path.join(APP_DIR, 'assets', 'traefik', 'traefik.yml')]: TRAEFIK_CONFIG,
        [path.join(APP_DIR, 'assets', 'traefik', 'dynamic', 'dynamic.yml')]: '',
      });
      configurationService.getConfig.mockReturnValueOnce(fromPartial({ directories, userSettings: { persistTraefikConfig: false } }));
      configurationService.get.calledWith('traefik').mockReturnValueOnce({
        trustedProxyIps: [],
      });

      await appService.copyAssets();

      const output = await fs.promises.readFile(path.join(DATA_DIR, 'traefik', 'traefik.yml'), 'utf8');
      const parsed = YAML.parse(output);
      expect(parsed.entryPoints.web.forwardedHeaders.insecure).toBe(true);
      expect(parsed.entryPoints.web.forwardedHeaders.trustedIPs).toBeUndefined();
      expect(parsed.entryPoints.websecure.forwardedHeaders).toBeUndefined();
    });

    it('logs a single clear warning without stack traces when /data/traefik is read-only', async () => {
      const directories = { appDir: APP_DIR, dataDir: DATA_DIR, appDataDir: APP_DATA_DIR };
      const fsMock = fs as unknown as FsMock;
      fsMock.__applyMockFiles({
        [path.join(APP_DIR, 'assets', 'traefik', 'traefik.yml')]: TRAEFIK_CONFIG,
        [path.join(APP_DIR, 'assets', 'traefik', 'dynamic', 'dynamic.yml')]: 'tls: {}\n',
        [path.join(DATA_DIR, 'traefik', 'traefik.yml')]: 'old: true\n',
        [path.join(DATA_DIR, 'traefik', 'dynamic', 'dynamic.yml')]: 'tls: {}\n',
        [path.join(DATA_DIR, 'traefik', 'tls', 'ca.pem')]: 'cert',
      });
      configurationService.getConfig.mockReturnValueOnce(fromPartial({ directories, userSettings: { persistTraefikConfig: false } }));
      configurationService.get.calledWith('traefik').mockReturnValueOnce({ trustedProxyIps: [] });
      const erofs = Object.assign(new Error('EROFS: read-only file system'), { code: 'EROFS' });
      vi.spyOn(fs.promises, 'mkdir').mockRejectedValueOnce(erofs);
      const write = vi.spyOn(fs.promises, 'writeFile');
      const copy = vi.spyOn(fs.promises, 'copyFile');

      await appService.copyAssets();

      expect(write).not.toHaveBeenCalled();
      expect(copy).not.toHaveBeenCalled();
      expect(loggerService.error).not.toHaveBeenCalled();
      expect(loggerService.warn).toHaveBeenCalledWith(expect.stringContaining('mounted read-only'));
      expect(fs.existsSync(path.join(DATA_DIR, 'apps'))).toBe(true);
    });

    it('respects persistent settings and backs up changed files before replacing them', async () => {
      const directories = { appDir: APP_DIR, dataDir: DATA_DIR, appDataDir: APP_DATA_DIR };
      const dir = path.join(DATA_DIR, 'traefik');
      const original = 'entryPoints: { web: { forwardedHeaders: { trustedIPs: [192.0.2.4] } } }\n';
      (fs as unknown as FsMock).__applyMockFiles({
        [path.join(APP_DIR, 'assets/traefik/traefik.yml')]: TRAEFIK_CONFIG,
        [path.join(APP_DIR, 'assets/traefik/dynamic/dynamic.yml')]: 'tls: {}\n',
        [path.join(dir, 'traefik.yml')]: original,
        [path.join(dir, 'dynamic/dynamic.yml')]: 'old',
      });
      configurationService.getConfig.mockReturnValueOnce(fromPartial({ directories, userSettings: { persistTraefikConfig: true } }));
      configurationService.getConfig.mockReturnValue(fromPartial({ directories, userSettings: { persistTraefikConfig: false } }));
      configurationService.get.calledWith('traefik').mockReturnValue({ trustedProxyIps: [] });
      await appService.copyAssets();
      expect(await fs.promises.readFile(path.join(dir, 'traefik.yml'), 'utf8')).toBe(original);
      expect(await fs.promises.readFile(path.join(dir, 'dynamic/dynamic.yml'), 'utf8')).toBe('old');
      await appService.copyAssets();
      const backup = (await fs.promises.readdir(dir)).find((name) => name.endsWith('.bak'));
      expect(await fs.promises.readFile(path.join(dir, String(backup)), 'utf8')).toBe(original);
      const config = YAML.parse(await fs.promises.readFile(path.join(dir, 'traefik.yml'), 'utf8'));
      expect(config.entryPoints.web.forwardedHeaders.trustedIPs).toEqual(['192.0.2.4']);
      expect(config.entryPoints.websecure.forwardedHeaders).toBeUndefined();
      expect(await fs.promises.readFile(path.join(dir, 'dynamic/dynamic.yml'), 'utf8')).toBe('tls: {}\n');
    });

    it('skips rewriting traefik config files when their contents already match', async () => {
      const directories = { appDir: APP_DIR, dataDir: DATA_DIR, appDataDir: APP_DATA_DIR };
      const fsMock = fs as unknown as FsMock;
      fsMock.__applyMockFiles({
        [path.join(APP_DIR, 'assets', 'traefik', 'traefik.yml')]: TRAEFIK_CONFIG,
        [path.join(APP_DIR, 'assets', 'traefik', 'dynamic', 'dynamic.yml')]: 'tls: {}\n',
      });
      configurationService.getConfig.mockReturnValue(fromPartial({ directories, userSettings: { persistTraefikConfig: false } }));
      configurationService.get.calledWith('traefik').mockReturnValue({ trustedProxyIps: [] });

      await appService.copyAssets();
      const write = vi.spyOn(fs.promises, 'writeFile');
      const copy = vi.spyOn(fs.promises, 'copyFile');

      await appService.copyAssets();

      expect(write).not.toHaveBeenCalled();
      expect(copy).not.toHaveBeenCalled();
    });
  });
});
