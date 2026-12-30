import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EnvUtils } from '@/modules/env/env.utils';
import fs from 'node:fs';
import { ConfigurationService, isValidIpOrCidr, parseTrustedProxyIps } from './configuration.service';

const { errorLog, warnLog, write, overwrite } = vi.hoisted(() => ({ errorLog: vi.fn(), warnLog: vi.fn(), write: vi.fn(), overwrite: vi.fn() }));
vi.mock('@/common/helpers/replace-file', () => ({ replaceFile: write, overwriteFile: overwrite }));
vi.mock('../logger/logger.service', () => ({
  LOG_LEVEL_ENUM: { debug: 'debug', info: 'info', warn: 'warn', error: 'error' },
  LoggerService: class {
    error = errorLog;
    warn = warnLog;
  },
}));

describe('configuration diagnostics', () => {
  beforeEach(() => {
    errorLog.mockClear();
    warnLog.mockClear();
  });
  afterEach(() => vi.unstubAllEnvs());

  it('reports invalid field names without exposing their values in logs or exceptions', () => {
    const input = 'do-not-log';
    vi.stubEnv('POSTGRES_PORT', input);
    let failure: unknown;
    try {
      new ConfigurationService(new EnvUtils());
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toContain('POSTGRES_PORT');
    expect((failure as Error).message).not.toContain(input);
    expect(errorLog).toHaveBeenCalled();
    expect(JSON.stringify(errorLog.mock.calls)).not.toContain(input);
  });
});

it('discards retired reporting settings from saved preferences and older client submissions', async () => {
  const service: ConfigurationService = Object.assign(Object.create(ConfigurationService.prototype), {
    config: { version: 'fixture', demoMode: false, userSettings: { guestDashboard: false } },
  });
  const read = vi.spyOn(fs.promises, 'readFile').mockResolvedValue(JSON.stringify({ allowErrorMonitoring: true, guestDashboard: false }));
  write.mockClear();
  try {
    const legacy = { guestDashboard: true, allowErrorMonitoring: true };
    await service.setUserSettings(legacy);
    expect(JSON.parse(String(write.mock.calls[0]?.[1]))).toEqual({ guestDashboard: true });
    expect(service.get('userSettings')).toEqual({ guestDashboard: true });
  } finally {
    read.mockRestore();
  }
});

it('persists the app backup preference without changing unrelated settings', async () => {
  const service: ConfigurationService = Object.assign(Object.create(ConfigurationService.prototype), {
    config: { userSettings: { guestDashboard: false, backupBeforeAppUpdate: true } },
  });
  const read = vi.spyOn(fs.promises, 'readFile').mockResolvedValue(JSON.stringify({ guestDashboard: false }));
  write.mockClear();
  try {
    await service.setUserSettings({ backupBeforeAppUpdate: false, backupBeforeOrbisUpdate: true });
    expect(JSON.parse(String(write.mock.calls[0]?.[1]))).toEqual({
      guestDashboard: false,
      backupBeforeAppUpdate: false,
      backupBeforeOrbisUpdate: true,
    });
    expect(service.get('userSettings').backupBeforeAppUpdate).toBe(false);
    expect(service.get('userSettings').backupBeforeOrbisUpdate).toBe(true);
  } finally {
    read.mockRestore();
  }
});

describe('the folder of the app data', () => {
  const service = (userSettings: object): ConfigurationService =>
    Object.assign(Object.create(ConfigurationService.prototype), { config: { userSettings } });
  const stored = (settings: object) => vi.spyOn(fs.promises, 'readFile').mockResolvedValue(JSON.stringify(settings));
  beforeEach(() => write.mockClear());
  afterEach(() => vi.restoreAllMocks());

  it('is never changed by saving settings, and nothing else of that request is saved', async () => {
    stored({});
    const config = service({ appDataPath: '/srv/orbis', guestDashboard: false });
    for (const appDataPath of ['/mnt/disk', '/srv/orbis2', '/srv', '', '/'])
      await expect(config.setUserSettings({ appDataPath, guestDashboard: true })).rejects.toMatchObject({
        status: 409,
        response: { message: 'SETTINGS_GENERAL_APP_DATA_PATH_KEPT', intlParams: { path: '/srv/orbis' } },
      });
    expect(write).not.toHaveBeenCalled();
    expect(config.get('userSettings')).toEqual({ appDataPath: '/srv/orbis', guestDashboard: false });
  });

  it('may be sent along unchanged, however it is written', async () => {
    stored({ appDataPath: '/from/an/import' });
    const config = service({ appDataPath: '/srv/orbis', guestDashboard: false });
    for (const appDataPath of ['/srv/orbis', ' /srv/orbis/ ', '/srv/orbis/app-data', '/srv/orbis/app-data/app-data/'])
      await config.setUserSettings({ appDataPath, guestDashboard: true });
    expect(JSON.parse(String(write.mock.lastCall?.[1]))).toEqual({ appDataPath: '/srv/orbis', guestDashboard: true });
    expect(config.get('userSettings')).toEqual({ appDataPath: '/srv/orbis', guestDashboard: true });
  });

  it('is settled for apps that start again, and written down only when all of them were asked', async () => {
    vi.spyOn(fs.promises, 'readFile').mockResolvedValue('TZ=UTC\nRUNTIPI_APP_DATA_PATH=/mnt/disk\n');
    const config = service({ appDataPath: '/mnt/disk' });
    await expect(config.settleAppDataPath('/srv/orbis', () => Promise.reject(new Error('busy')))).rejects.toThrow('busy');
    expect(config.get('userSettings')).toEqual({ appDataPath: '/mnt/disk' });
    expect(overwrite).not.toHaveBeenCalled();
    await config.settleAppDataPath('/srv/orbis', async () => {
      expect(config.get('userSettings')).toEqual({ appDataPath: '/srv/orbis' });
      expect(overwrite).not.toHaveBeenCalled();
    });
    expect(overwrite.mock.calls[0]?.[1]).toBe('TZ=UTC\nRUNTIPI_APP_DATA_PATH=/srv/orbis');
  });
});

it('takes over new network settings at once, and a restored bundle never changes them', async () => {
  const network = {
    port: 8080,
    sslPort: 8443,
    listenIp: '0.0.0.0',
    internalIp: '192.0.2.9',
    domain: 'example.com',
    localDomain: 'home.lan',
    forwardAuthUrl: 'https://auth.example.com/verify',
    trustedProxyIps: '192.0.2.1, 10.0.0.0/8',
  };
  const bundle = {
    ...network,
    advancedSettings: true,
    allowAutoThemes: true,
    appDataPath: '/data',
    appsRepoUrl: 'https://example.com/apps',
    demoMode: false,
    dnsIp: '9.9.9.9',
    eventsTimeout: 5,
    experimental: { insecureCookie: false },
    guestDashboard: false,
    logLevel: 'info',
    maxBackups: 7,
    persistTraefikConfig: false,
    postgresPort: 5432,
    timeZone: 'Etc/GMT',
  };
  const service: ConfigurationService = Object.assign(Object.create(ConfigurationService.prototype), {
    config: { internalIp: '192.0.2.2', traefik: { trustedProxyIps: [] }, userSettings: { guestDashboard: false, port: 80 } },
  });
  const read = vi.spyOn(fs.promises, 'readFile').mockResolvedValue(JSON.stringify({ guestDashboard: false, port: 1 }));
  write.mockClear();
  try {
    await service.adoptNetworkSettings(network);
    expect(JSON.parse(String(write.mock.calls[0]?.[1]))).toEqual({ guestDashboard: false, ...network });
    expect(service.get('traefik').trustedProxyIps).toEqual(['192.0.2.1', '10.0.0.0/8']);
    expect(service.get('internalIp')).toBe('192.0.2.9');
    expect(service.networkSettings()).toEqual(network);

    const other = { ...bundle, port: 1, domain: 'other.example', internalIp: '192.0.2.77', trustedProxyIps: '192.0.2.99' };
    await service.adoptRestoredUserSettingsRuntime(other);
    expect(service.get('userSettings').maxBackups).toBe(7);
    expect(service.networkSettings()).toEqual(network);
  } finally {
    read.mockRestore();
  }
});

describe('isValidIpOrCidr', () => {
  it('accepts valid IPv4 and IPv6 addresses', () => {
    expect(isValidIpOrCidr('192.0.2.10')).toBe(true);
    expect(isValidIpOrCidr('2001:db8::1')).toBe(true);
  });

  it('accepts valid IPv4 and IPv6 CIDR ranges', () => {
    expect(isValidIpOrCidr('192.0.2.0/24')).toBe(true);
    expect(isValidIpOrCidr('2001:db8::/32')).toBe(true);
    expect(isValidIpOrCidr('0.0.0.0/0')).toBe(true);
    expect(isValidIpOrCidr('::/0')).toBe(true);
  });

  it('rejects malformed addresses and invalid CIDR prefixes', () => {
    expect(isValidIpOrCidr('192.0.2.999')).toBe(false);
    expect(isValidIpOrCidr('192.0.2.0/33')).toBe(false);
    expect(isValidIpOrCidr('2001:db8::/129')).toBe(false);
    expect(isValidIpOrCidr('2001:db8::/abc')).toBe(false);
    expect(isValidIpOrCidr('192.0.2.0/24/extra')).toBe(false);
  });
});

describe('parseTrustedProxyIps', () => {
  it('trims tokens and returns only valid IPs and CIDRs', () => {
    const result = parseTrustedProxyIps(' 192.0.2.10 , invalid , 2001:db8::/32, 192.0.2.0/33, , ::1 ');

    expect(result.trustedProxyIps).toEqual(['192.0.2.10', '2001:db8::/32', '::1']);
    expect(result.invalidProxyIps).toEqual(['invalid', '192.0.2.0/33']);
  });
});

it('compares undo values inside the writer after the prior save finishes', async () => {
  const config: ConfigurationService = Object.assign(Object.create(ConfigurationService.prototype), { config: { userSettings: { maxBackups: 2 } } });
  const read = vi.spyOn(fs.promises, 'readFile').mockResolvedValue('{}');
  write.mockClear();
  try {
    const edit = config.setUserSettings({ maxBackups: 4 });
    const undo = config.setUserSettings({ maxBackups: 1, expected: { maxBackups: 2 } });
    await edit;
    await expect(undo).rejects.toThrow(/newer values/);
    expect(config.get('userSettings').maxBackups).toBe(4);
    expect(write).toHaveBeenCalledOnce();
  } finally {
    read.mockRestore();
  }
});
