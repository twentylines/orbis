import { HttpException } from '@nestjs/common';
import { beforeEach, expect, it, vi } from 'vitest';
import { mock } from 'vitest-mock-extended';
import type { ConfigurationService, NetworkSettings } from '@/core/config/configuration.service';
import type { FilesystemService } from '@/core/filesystem/filesystem.service';
import type { LocalTlsService } from '@/core/local-tls/local-tls.service';
import type { LoggerService } from '@/core/logger/logger.service';
import type { AppsRepository } from '../apps/apps.repository';
import type { HostUpdatesService } from '../host-updates/host-updates.service';
import { NetworkSettingsService } from './network-settings.service';

const problem = vi.hoisted(() => vi.fn());
vi.mock('../auth/external-forward-auth', async (load) => ({
  ...(await load<typeof import('../auth/external-forward-auth')>()),
  forwardAuthProblem: problem,
}));

const current: NetworkSettings = {
  port: 80,
  sslPort: 443,
  listenIp: '0.0.0.0',
  internalIp: '192.0.2.9',
  domain: 'example.com',
  localDomain: 'orbis.lan',
  forwardAuthUrl: 'http://runtipi:3000/api/auth/traefik',
  trustedProxyIps: '',
};

function fixture(persistTraefikConfig = false) {
  const config = mock<ConfigurationService>();
  config.networkSettings.mockReturnValue(current);
  config.get.calledWith('directories').mockReturnValue({ appDir: '/app' } as never);
  config.get.calledWith('userSettings').mockReturnValue({ persistTraefikConfig } as never);
  config.get.calledWith('demoMode').mockReturnValue(false as never);
  const host = mock<HostUpdatesService>();
  host.changeNetwork.mockResolvedValue('change-1');
  host.networkStatus.mockResolvedValue({ id: 'change-1', state: 'complete', reason: null });
  const tls = mock<LocalTlsService>();
  tls.ensure.mockResolvedValue(undefined);
  const files = mock<FilesystemService>();
  files.readTextFile.mockResolvedValue('entryPoints:\n  web:\n    address: ":80"\n');
  const apps = mock<AppsRepository>();
  apps.getApps.mockResolvedValue([
    { id: 1, exposedLocal: true, status: 'running' },
    { id: 2, exposedLocal: false, status: 'running' },
    { id: 3, exposedLocal: true, status: 'stopped' },
  ] as never);
  return { config, host, tls, apps, service: new NetworkSettingsService(config, host, tls, files, mock<LoggerService>(), apps) };
}

beforeEach(() => problem.mockReset());

it('saves other settings without touching the network', async () => {
  const { config, host, service } = fixture();
  expect(await service.save({ guestDashboard: true, port: 80 })).toEqual({ networkChange: null });
  expect(config.setUserSettings).toHaveBeenCalledExactlyOnceWith({ guestDashboard: true });
  expect(host.changeNetwork).not.toHaveBeenCalled();
});

it('takes a port over only once Host made it work', async () => {
  const { config, host, service } = fixture();
  let state: 'running' | 'complete' = 'running';
  host.networkStatus.mockImplementation(async (id) => ({ id, state, reason: null }));
  expect(await service.save({ port: 8080 })).toEqual({ networkChange: 'change-1' });
  expect(host.changeNetwork).toHaveBeenCalledExactlyOnceWith({ ...current, port: 8080 }, null);
  expect((await service.status('change-1')).state).toBe('running');
  expect(config.adoptNetworkSettings).not.toHaveBeenCalled();
  state = 'complete';
  expect((await service.status('change-1')).state).toBe('complete');
  expect(config.adoptNetworkSettings).toHaveBeenCalledExactlyOnceWith({ ...current, port: 8080 });
  expect(config.setUserSettings).not.toHaveBeenCalled();
});

it('keeps the old settings when Host went back or refused', async () => {
  const { config, host, service } = fixture();
  host.networkStatus.mockRejectedValueOnce(new Error('the proxy is being replaced'));
  host.networkStatus.mockResolvedValue({ id: 'change-1', state: 'undone', reason: 'Port 8080 is used by caddy.' });
  await service.save({ port: 8080 });
  await new Promise((resolve) => setTimeout(resolve, 1200));
  expect((await service.status('change-1')).reason).toContain('caddy');
  host.changeNetwork.mockRejectedValueOnce(new HttpException('Port 81 is already used by nginx.', 409));
  await expect(service.save({ port: 81, guestDashboard: true })).rejects.toThrow('nginx');
  expect(config.adoptNetworkSettings).not.toHaveBeenCalled();
  expect(config.setUserSettings).not.toHaveBeenCalled();
});

it('makes a certificate for both names before a new local domain counts', async () => {
  const { host, tls, service } = fixture();
  await service.save({ localDomain: 'home.lan' });
  expect(tls.ensure).toHaveBeenCalledExactlyOnceWith('home.lan', 'orbis.lan');
  host.changeNetwork.mockClear();
  tls.ensure.mockRejectedValueOnce(new Error('Invalid local TLS domain'));
  await expect(service.save({ localDomain: 'home' })).rejects.toThrow('certificate for home');
  await expect(service.save({ localDomain: '' })).rejects.toThrow('needs a local domain');
  expect(host.changeNetwork).not.toHaveBeenCalled();
});

it('checks trusted proxies and writes them for the proxy', async () => {
  const { host, service } = fixture();
  await expect(service.save({ trustedProxyIps: '10.0.0.0/8, nas' })).rejects.toThrow('nas is not an IP address');
  await service.save({ trustedProxyIps: ' 10.0.0.0/8,192.0.2.1 ' });
  const [settings, file] = host.changeNetwork.mock.calls[0] ?? [];
  expect(settings?.trustedProxyIps).toBe('10.0.0.0/8, 192.0.2.1');
  expect(file).toContain('- 10.0.0.0/8');
  const own = fixture(true);
  await own.service.save({ trustedProxyIps: '192.0.2.1' });
  expect(own.host.changeNetwork.mock.calls[0]?.[1]).toBeNull();
});

it('asks a sign-in service first whether it decides at all', async () => {
  const { host, service } = fixture();
  problem.mockResolvedValueOnce('This forward auth URL lets everybody in.');
  await expect(service.save({ forwardAuthUrl: 'https://auth.example.com' })).rejects.toThrow('everybody');
  expect(host.changeNetwork).not.toHaveBeenCalled();
  await service.save({ forwardAuthUrl: 'https://auth.example.com/verify' });
  expect(host.changeNetwork).toHaveBeenCalledOnce();
});

it('marks running apps with a local name for a restart after that name changed, and only then', async () => {
  const { apps, host, service } = fixture();
  await service.save({ port: 8080 });
  await service.status('change-1');
  expect(apps.updateAppById).not.toHaveBeenCalled();
  await service.save({ localDomain: 'home.lan' });
  await service.status('change-1');
  expect(apps.updateAppById.mock.calls).toEqual([[1, { pendingRestart: true }]]);
  apps.updateAppById.mockClear();
  host.networkStatus.mockResolvedValue({ id: 'change-1', state: 'undone', reason: 'No.' });
  await service.save({ localDomain: 'other.lan' });
  await new Promise((resolve) => setTimeout(resolve, 700));
  expect(apps.updateAppById).not.toHaveBeenCalled();
});
