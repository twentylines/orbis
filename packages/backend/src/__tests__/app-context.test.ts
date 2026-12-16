import type { ConfigurationService } from '@/core/config/configuration.service';
import type { Request } from 'express';
import { expect, it } from 'vitest';
import { mock } from 'vitest-mock-extended';
import { AppController } from '../app.controller';
import type { AppService } from '../app.service';
import type { AppsService } from '../modules/apps/apps.service';
import type { MarketplaceService } from '../modules/marketplace/marketplace.service';
import type { UserRepository } from '../modules/user/user.repository';

const version = { current: '4.12.0', latest: '4.12.0', body: '', releases: [], status: 'unavailable' as const, checkedAt: null };
const settings = {
  advancedSettings: false,
  backupBeforeAppUpdate: true,
  allowAutoThemes: false,
  appDataPath: '/fixture',
  appsRepoUrl: 'https://example.com/catalogue',
  demoMode: false,
  dnsIp: '192.0.2.1',
  domain: 'example.com',
  eventsTimeout: 5,
  forwardAuthUrl: 'https://example.com/auth',
  guestDashboard: false,
  internalIp: '192.0.2.2',
  listenIp: '192.0.2.2',
  localDomain: 'orbis.local',
  logLevel: 'info' as const,
  maxBackups: 0,
  persistTraefikConfig: false,
  port: 80,
  postgresPort: 5432,
  sslPort: 443,
  themeBase: 'dark',
  themeColor: 'blue',
  timeZone: 'UTC',
  experimental: { insecureCookie: false },
};
const operator = { id: 1, username: 'fixture', hasSeenWelcome: true, locale: 'en', operator: true, totpEnabled: false };
const app = {
  urn: 'demo:fixture' as const,
  id: 'demo',
  name: 'Fixture App',
  short_desc: 'App catalogue description',
  categories: [],
  deprecated: false,
  available: true,
  created_at: 0,
  supported_architectures: [],
};

function fixture() {
  const appService = mock<AppService>();
  const userRepository = mock<UserRepository>();
  const configuration = mock<ConfigurationService>();
  const appsService = mock<AppsService>();
  const marketplace = mock<MarketplaceService>();
  appService.getVersion.mockReturnValue(version);
  userRepository.getFirstOperator.mockResolvedValue(operator as never);
  configuration.getConfig.mockReturnValue({ userSettings: settings } as ReturnType<ConfigurationService['getConfig']>);
  configuration.get.mockReturnValue(settings);
  const controller = new AppController(appService, userRepository, configuration, appsService, marketplace);
  return { controller, appService, appsService, marketplace };
}

it('reads local sign-in and desktop context without catalogue, installed hydration or GitHub calls', async () => {
  const { controller, appService, appsService, marketplace } = fixture();
  const anonymous = { headers: {} } as Request;
  const signedIn = { headers: { 'x-orbis-context': 'desktop' }, user: operator } as unknown as Request;
  expect(await controller.userContext(anonymous)).toMatchObject({ isLoggedIn: false, isConfigured: true, version });
  expect(await controller.appContext(signedIn)).toMatchObject({ user: operator, version, apps: [], updatesAvailable: 0 });
  expect(appService.refreshReleaseNews).not.toHaveBeenCalled();
  expect(appsService.getInstalledApps).not.toHaveBeenCalled();
  expect(marketplace.getAvailableApps).not.toHaveBeenCalled();
});

it('serves the legacy app catalogue and counts while optional release news is still pending', async () => {
  const { controller, appService, appsService, marketplace } = fixture();
  const pending = Promise.withResolvers<void>();
  appService.refreshReleaseNews.mockReturnValue(pending.promise);
  appsService.getInstalledApps.mockResolvedValue([{ app: { version: 1, status: 'running' }, metadata: { latestVersion: 2 } }] as never);
  marketplace.getAvailableApps.mockResolvedValue([app] as never);
  try {
    expect(await controller.appContext({ headers: {}, user: operator } as unknown as Request)).toMatchObject({
      user: operator,
      version,
      apps: [app],
      updatesAvailable: 1,
    });
    expect(appService.refreshReleaseNews).toHaveBeenCalledOnce();
  } finally {
    pending.resolve();
  }
});

it('keeps release discovery separate and returns its refresh status', async () => {
  const { controller, appService } = fixture();
  const pending = Promise.withResolvers<void>();
  appService.refreshReleaseNews.mockReturnValue(pending.promise);
  const request = controller.runtipiReleaseNews();
  expect(appService.getVersion).not.toHaveBeenCalled();
  const news = { ...version, status: 'stale' as const, checkedAt: '2026-12-01T00:00:00Z' };
  appService.getVersion.mockReturnValue(news);
  pending.resolve();
  expect(await request).toEqual(news);
});
