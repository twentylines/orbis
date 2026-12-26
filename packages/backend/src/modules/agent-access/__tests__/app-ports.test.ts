import type { AgentApi } from '../agent-api';
import type { AppUrn } from '@runtipi/common/types';
import { expect, it } from 'vitest';
import { installPorts, installedResult } from '../app-ports';

const appUrn = 'adguard:migrated' as AppUrn;
it('names the DNS change before approval and distinguishes the original port from a later change', async () => {
  const portChanges = [{ dns: true as const }, { from: 8104, to: 8105 }];
  const api = {
    post: async () => ({ changes: { port: 8105 }, notices: portChanges }),
    get: async () => ({ info: { name: 'AdGuard Home' }, app: { status: 'running', openPort: true, port: 8199 } }),
    call: async () => ({ userSettings: { internalIp: '192.0.2.4' } }),
  } as unknown as AgentApi;
  const review = await installPorts(api, appUrn, { port: 8104 }, 'AdGuard Home');
  expect(review.settings.port).toBe(8105);
  expect(review.rows[0]?.value).toContain('DNS settings');
  expect(await installedResult(api, { appUrn, portChanges, action: 'install' })).toContain('192.0.2.4 on port 53');
  expect(await installedResult(api, { appUrn, portChanges })).toBe(
    'AdGuard Home is running at http://192.0.2.4:8199/ At installation, AdGuard Home was assigned DNS on this server’s network addresses. At installation, port 8104 was in use, so AdGuard Home was assigned port 8105.',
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

it('binds the one cleanup approval to the stopped containers it actually names', async () => {
  const previous = { names: ['music_store-player-1'], revision: 'a'.repeat(32) };
  const api = { post: async () => ({ notices: [], previous }) } as unknown as AgentApi;
  const review = await installPorts(api, appUrn, {}, 'Music');
  expect(review.previous).toBe(previous.revision);
  expect(review.rows[0]).toEqual({
    label: 'Clean-up',
    value: 'Removes 1 leftover part of an earlier install. Your data stays.',
    names: previous.names,
  });
  previous.names.push('music_store-player-config-1');
  expect((await installPorts(api, appUrn, {}, 'Music')).rows[0]?.value).toContain('Removes 2 leftover parts');
});
