import { expect, it } from 'vitest';
import type { AgentApi } from '../agent-api';
import { serverNetwork } from '../addresses';

const tailscale = async (access: unknown) => {
  const api = {
    call: async () => ({ userSettings: { internalIp: '10.0.0.8', port: 80 }, user: {} }),
    get: async () => {
      if (access instanceof Error) throw access;
      return access;
    },
  } as unknown as AgentApi;
  return (await serverNetwork(api)).tailscale;
};

it.each([
  [
    { state: 'not-installed', dashboard: 'not-configured' },
    { installed: false, connected: false, summary: expect.stringContaining('Not installed') },
  ],
  [
    { state: 'needs-login', dashboard: 'unavailable' },
    { installed: true, connected: false },
  ],
  [
    {
      state: 'connected',
      dashboard: 'ready',
      dashboardUrl: 'https://studio.lab.ts.net/',
      nativeNode: { hostname: 'studio', addresses: ['100.64.0.8'] },
    },
    { installed: true, connected: true, device: 'studio', ips: ['100.64.0.8'], dashboard: 'https://studio.lab.ts.net/' },
  ],
])('says plainly how Tailscale is doing', async (access, expected) => {
  expect(await tailscale(access)).toMatchObject(expected);
});
it('never calls Tailscale missing when its state could not be read', async () => {
  expect(await tailscale({ state: 'unavailable', nativeInstalled: true })).toEqual({ summary: 'Installed, but it does not answer.' });
  for (const access of [{ state: 'unavailable' }, new Error('down')])
    expect(await tailscale(access)).toEqual({ summary: 'Orbis could not read the state of Tailscale.' });
});
