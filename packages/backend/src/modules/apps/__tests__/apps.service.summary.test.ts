import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createAppUrn } from '@/common/helpers/app-helpers';
import type { ConfigurationService } from '@/core/config/configuration.service';
import type { LoggerService } from '@/core/logger/logger.service';
import type { MarketplaceService } from '@/modules/marketplace/marketplace.service';
import { fromPartial } from '@total-typescript/shoehorn';
import { afterEach, expect, it, vi } from 'vitest';
import { mock } from 'vitest-mock-extended';
import type { AppFilesManager } from '../app-files-manager';
import type { AppsRepository } from '../apps.repository';
import { installRequestDirectory } from '../../app-lifecycle/install-request-receipt';
import { AppsService } from '../apps.service';

afterEach(() => vi.restoreAllMocks());

function setup(count = 1) {
  const repository = mock<AppsRepository>();
  const files = mock<AppFilesManager>();
  const market = mock<MarketplaceService>();
  const config = mock<ConfigurationService>();
  const apps = Array.from({ length: count }, (_, index) =>
    fromPartial<Awaited<ReturnType<AppsRepository['getApps']>>[number]>({
      id: index + 1,
      appName: `app-${index}`,
      appStoreSlug: 'store',
      status: 'running',
      version: 1,
    }),
  );
  const info = {
    latestVersion: 2,
    latestDockerVersion: '2.0.0',
    minTipiVersion: null,
    appDataDir: '/fixture/data',
    appInstalledDir: '/fixture/installed',
    appRepoDir: '/fixture/repo',
  };
  repository.getApps.mockImplementation(async () => apps.map((app) => ({ ...app })));
  repository.getGuestDashboardApps.mockResolvedValue(apps);
  files.installedAppInfoRevision.mockResolvedValue('first-config');
  files.getInstalledAppInfo.mockImplementation(async (urn, _, options) =>
    fromPartial({ urn, description: options?.includeDescription === false ? '' : 'Full description', categories: ['utilities'] }),
  );
  market.getCatalogueRevision.mockReturnValue('catalogue:1');
  market.getAppUpdateInfo.mockResolvedValue(info);
  config.get.mockReturnValue(fromPartial({ guestDashboard: true }));
  return { service: new AppsService(repository, files, mock<LoggerService>(), market, config), files, market, repository, apps, info, config };
}

it('shares hydration across concurrent dashboard readers while reading current app status for every request', async () => {
  const { service, files, market, repository, apps } = setup(12);
  let active = 0;
  let peak = 0;
  const original = files.getInstalledAppInfo.getMockImplementation();
  if (!original) throw new Error('Missing app metadata fixture');
  files.getInstalledAppInfo.mockImplementation(async (...args) => {
    peak = Math.max(peak, ++active);
    await new Promise((resolve) => setTimeout(resolve, 2));
    try {
      return await original(...args);
    } finally {
      active--;
    }
  });
  const compact = { includeDescription: false };
  const concurrent = await Promise.all(Array.from({ length: 8 }, () => service.getInstalledApps(compact)));
  expect(concurrent.every((result) => result.length === 12 && result.every(({ info }) => info.description === ''))).toBe(true);
  expect(repository.getApps).toHaveBeenCalledTimes(8);
  expect(files.getInstalledAppInfo).toHaveBeenCalledTimes(12);
  expect(market.getAppUpdateInfo).toHaveBeenCalledTimes(12);
  expect(peak).toBeLessThanOrEqual(10);
  const first = concurrent[0]?.[0];
  const app = apps[0];
  if (!first || !app) throw new Error('Installed app missing from fixture');
  first.info.description = 'edited';
  app.status = 'stopped';
  const next = (await service.getInstalledApps(compact))[0];
  expect(next?.info.description).toBe('');
  expect(next?.app.status).toBe('stopped');
  expect(files.getInstalledAppInfo).toHaveBeenCalledTimes(12);
  expect(market.getAppUpdateInfo).toHaveBeenCalledTimes(12);
});

it('refreshes summaries after catalogue, app version and installed file changes or expiry', async () => {
  const { service, files, market, apps, info } = setup();
  const compact = { includeDescription: false };
  const clock = vi.spyOn(Date, 'now').mockReturnValue(10_000);
  expect((await service.getInstalledApps(compact))[0]?.metadata.latestVersion).toBe(2);
  const app = apps[0];
  if (!app) throw new Error('Installed app missing from fixture');
  market.getCatalogueRevision.mockReturnValue('catalogue:2');
  market.getAppUpdateInfo.mockResolvedValue({ ...info, latestVersion: 3 });
  expect((await service.getInstalledApps(compact))[0]?.metadata.latestVersion).toBe(3);
  app.version = 3;
  await service.getInstalledApps(compact);
  files.installedAppInfoRevision.mockResolvedValue('second-config');
  await service.getInstalledApps(compact);
  expect(files.getInstalledAppInfo).toHaveBeenCalledTimes(4);
  for (const poll of [25_000, 40_000, 55_000, 69_999]) {
    clock.mockReturnValue(poll);
    await service.getInstalledApps(compact);
  }
  expect(files.getInstalledAppInfo).toHaveBeenCalledTimes(4);
  clock.mockReturnValue(70_000);
  await service.getInstalledApps(compact);
  expect(files.getInstalledAppInfo).toHaveBeenCalledTimes(5);
});

it('does not cache a failed update lookup or mix compact data with detailed or guest responses', async () => {
  const { service, files, market } = setup();
  market.getAppUpdateInfo.mockRejectedValueOnce(new Error('Catalogue temporarily unavailable'));
  expect((await service.getInstalledApps({ includeDescription: false }))[0]?.metadata.latestVersion).toBe(0);
  expect((await service.getInstalledApps({ includeDescription: false }))[0]?.metadata.latestVersion).toBe(2);
  expect((await service.getInstalledApps())[0]?.info.description).toBe('Full description');
  expect((await service.getGuestDashboardApps())[0]?.info.description).toBe('Full description');
  expect(files.getInstalledAppInfo).toHaveBeenCalledTimes(4);
});

it('counts installed apps whose files are temporarily unavailable', async () => {
  const { service, files } = setup(2);
  files.getInstalledAppInfo.mockResolvedValueOnce(null);
  const list = await service.getInstalledInventory({ includeDescription: false });
  expect(list.installed).toHaveLength(1);
  expect(list.omitted).toBe(1);
});

it('offers no update for an app whose install never finished', async () => {
  const { service, files, repository, apps, config } = setup(2);
  const urn = createAppUrn('app-0', 'store');
  files.getUserComposeFile.mockResolvedValue({ path: '', content: null });
  files.getUserEnv.mockResolvedValue({ path: '', content: null });
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'orbis-unfinished-'));
  try {
    config.get.mockReturnValue(fromPartial({ dataDir }));
    const held = installRequestDirectory(dataDir, urn);
    await fs.mkdir(path.join(held, 'spent-abc123'), { recursive: true, mode: 0o700 });
    const offered = async () => (await service.getInstalledApps({ includeDescription: false })).map(({ metadata }) => metadata.latestVersion);
    expect(await offered()).toEqual([1, 2]);
    repository.getAppByUrn.mockResolvedValue(apps[0]);
    expect((await service.getApp(urn)).metadata.latestVersion).toBe(1);
    await fs.rm(held, { recursive: true });
    expect(await offered()).toEqual([2, 2]);
  } finally {
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});
