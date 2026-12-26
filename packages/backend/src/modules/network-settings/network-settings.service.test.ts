import { UserSettingsBody } from '@/app.dto';
import { fromPartial } from '@total-typescript/shoehorn';
import { saveSettings } from '../agent-access/server-settings';
import type { AgentApi } from '../agent-access/agent-api';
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
  host.networkSettings.mockResolvedValue(current);
  host.changeNetwork.mockResolvedValue({ id: 'change-1', tailnetAddress: null });
  host.networkStatus.mockResolvedValue({ id: 'change-1', state: 'complete', reason: null, tailnetAddress: null });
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
  expect(await service.save({ guestDashboard: true, port: 80 })).toEqual({ networkChange: null, tailnetAddress: null });
  expect(config.setUserSettings).toHaveBeenCalledExactlyOnceWith({ guestDashboard: true });
  expect(host.changeNetwork).not.toHaveBeenCalled();
});

it('takes a port over only once Host made it work', async () => {
  const { config, host, service } = fixture();
  let state: 'running' | 'complete' = 'running';
  host.networkStatus.mockImplementation(async (id) => ({ id, state, reason: null, tailnetAddress: null }));
  expect(await service.save({ port: 8080 })).toEqual({ networkChange: 'change-1', tailnetAddress: null });
  expect(host.changeNetwork).toHaveBeenCalledExactlyOnceWith({ before: current, changes: { port: 8080 }, proxyFile: null });
  expect((await service.status('change-1')).state).toBe('running');
  expect(config.adoptNetworkSettings).not.toHaveBeenCalled();
  state = 'complete';
  expect((await service.status('change-1')).state).toBe('complete');
  expect(config.adoptNetworkSettings).toHaveBeenCalledExactlyOnceWith({ port: 8080 });
  expect(config.setUserSettings).not.toHaveBeenCalled();
});

it('keeps the old settings when Host went back or refused', async () => {
  const { config, host, service } = fixture();
  host.networkStatus.mockRejectedValueOnce(new Error('the proxy is being replaced'));
  host.networkStatus.mockResolvedValue({ id: 'change-1', state: 'undone', reason: 'Port 8080 is used by caddy.', tailnetAddress: null });
  await service.save({ port: 8080 });
  await new Promise((resolve) => setTimeout(resolve, 1200));
  expect((await service.status('change-1')).reason).toContain('caddy');
  host.changeNetwork.mockRejectedValueOnce(new HttpException('Port 81 is already used by nginx.', 409));
  await expect(service.save({ port: 81, guestDashboard: true })).rejects.toThrow('nginx');
  expect(config.adoptNetworkSettings).not.toHaveBeenCalled();
  expect(config.setUserSettings).not.toHaveBeenCalled();
});

it('works on one change at a time, from the first look until it is over', async () => {
  const { config, host, service } = fixture();
  const checked = Promise.withResolvers<undefined>();
  problem.mockReturnValueOnce(checked.promise);
  const slow = service.save({ forwardAuthUrl: 'https://auth.example.com/verify' });
  await expect(service.save({ trustedProxyIps: '', port: 81 })).rejects.toThrow('still working on another network setting');
  let state: 'running' | 'complete' = 'running';
  host.networkStatus.mockImplementation(async (id) => ({ id, state, reason: null, tailnetAddress: null }));
  checked.resolve(undefined);
  await slow;
  await expect(service.save({ port: 81 })).rejects.toThrow('still working');
  expect(host.changeNetwork).toHaveBeenCalledOnce();
  state = 'complete';
  await service.status('change-1');
  expect(config.adoptNetworkSettings.mock.calls).toEqual([[{ forwardAuthUrl: 'https://auth.example.com/verify' }]]);
  expect((await service.save({ port: 81 })).networkChange).toBe('change-1');
});

it('sends only what was changed, on top of what the server really has', async () => {
  const { config, host, service } = fixture();
  const real = { ...current, trustedProxyIps: '192.0.2.1', port: 8081 };
  host.networkSettings.mockResolvedValue(real);
  await service.save({ domain: 'orbis.family.net' });
  expect(host.changeNetwork).toHaveBeenCalledExactlyOnceWith({ before: real, changes: { domain: 'orbis.family.net' }, proxyFile: null });
  await service.status('change-1');
  host.changeNetwork.mockClear();
  expect(await service.save({ port: 8081 })).toEqual({ networkChange: null, tailnetAddress: null });
  expect(host.changeNetwork).not.toHaveBeenCalled();
  expect(config.adoptNetworkSettings).toHaveBeenLastCalledWith({ port: 8081 });
});

it('makes a certificate for both names before a new local domain counts', async () => {
  const { host, tls, service } = fixture();
  await service.save({ localDomain: 'home.lan' });
  expect(tls.ensure).toHaveBeenCalledExactlyOnceWith('home.lan', 'orbis.lan');
  await service.status('change-1');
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
  const order = host.changeNetwork.mock.calls[0]?.[0];
  expect(order?.changes).toEqual({ trustedProxyIps: '10.0.0.0/8, 192.0.2.1' });
  expect(order?.proxyFile).toContain('- 10.0.0.0/8');
  const own = fixture(true);
  await own.service.save({ trustedProxyIps: '192.0.2.1' });
  expect(own.host.changeNetwork.mock.calls[0]?.[0].proxyFile).toBeNull();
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
  host.networkStatus.mockResolvedValue({ id: 'change-1', state: 'undone', reason: 'No.', tailnetAddress: null });
  await service.save({ localDomain: 'other.lan' });
  await new Promise((resolve) => setTimeout(resolve, 700));
  expect(apps.updateAppById).not.toHaveBeenCalled();
});

it('preserves a port edited after the undo read and before the writer receives it', async () => {
  const { service, config, host } = fixture();
  const newer = { ...current, port: 9000 };
  const api = fromPartial<AgentApi>({
    call: async () => ({ userSettings: { ...current } }),
    patch: async (_route: string, _params: unknown, body: unknown) => {
      config.networkSettings.mockReturnValue(newer);
      host.networkSettings.mockResolvedValue(newer);
      return service.save(UserSettingsBody.schema.assert(body));
    },
    get: async () => ({ state: 'complete' }),
  });
  await expect(saveSettings({ port: 8081, expected: { port: current.port } }, api)).rejects.toThrow(/newer values/);
  expect(host.changeNetwork).not.toHaveBeenCalled();
});

it('checks the Host copy before starting a network undo', async () => {
  const { service, host } = fixture();
  host.networkSettings.mockResolvedValue({ ...current, port: 9000 });
  await expect(service.save({ port: 8081, expected: { port: current.port } })).rejects.toThrow('newer values');
  expect(host.changeNetwork).not.toHaveBeenCalled();
});
