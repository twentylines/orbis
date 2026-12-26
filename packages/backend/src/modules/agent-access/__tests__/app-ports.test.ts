import type { AgentApi } from '../agent-api';
import type { AppUrn } from '@runtipi/common/types';
import { expect, it } from 'vitest';
import { installPorts, installedResult } from '../app-ports';

const appUrn = 'adguard:migrated' as AppUrn;
it('names the DNS change before approval and returns the saved address with the actual port afterwards', async () => {
  const portChanges = [{ dns: true as const }, { from: 8104, to: 8105 }];
  const api = {
    post: async () => ({ changes: { port: 8105 }, notices: portChanges }),
    get: async () => ({ info: { name: 'AdGuard Home' }, app: { status: 'running', openPort: true, port: 8105 } }),
    call: async () => ({ userSettings: { internalIp: '192.0.2.4' } }),
  } as unknown as AgentApi;
  const review = await installPorts(api, appUrn, { port: 8104 }, 'AdGuard Home');
  expect(review.settings.port).toBe(8105);
  expect(review.rows[0]?.value).toContain('DNS settings');
  expect(await installedResult(api, { appUrn, portChanges })).toBe(
    'AdGuard Home is running at http://192.0.2.4:8105/ AdGuard Home answers DNS requests on this server’s network addresses. The server’s own DNS settings are unchanged. Port 8104 was in use, so AdGuard Home uses 8105.',
  );
});
it('refuses a fixed port conflict before an approval card', async () => {
  const api = { post: async () => ({ error: 'Port 53 is used by dnsmasq.' }) } as unknown as AgentApi;
  await expect(installPorts(api, appUrn, {}, 'AdGuard Home')).rejects.toThrow('Port 53 is used by dnsmasq.');
});

it('uses only active addresses for installation results, including private routes', async () => {
  const api = {
    get: async (route: string) =>
      route === '/system/platform-access/apps'
        ? { apps: { [appUrn]: { state: 'ready', url: 'https://lab.ts.net:10245/' } } }
        : { app: { status: 'running', openPort: true, port: 8200, pendingRestart: true }, info: { name: 'AdGuard Home', urn: appUrn }, metadata: {} },
    call: async () => ({ userSettings: { internalIp: '192.0.2.4' } }),
  } as unknown as AgentApi;
  expect(await installedResult(api, { appUrn })).toBe('AdGuard Home is running at https://lab.ts.net:10245/');
});
