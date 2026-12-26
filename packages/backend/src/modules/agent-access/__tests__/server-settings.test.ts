import { fromPartial } from '@total-typescript/shoehorn';
import { expect, it, vi } from 'vitest';
import { agentTools } from '../agent-tools';
import { checkInput } from '../agent-input';
import { planOf } from '../agent-effects';
import { saveSettings, serverFields } from '../server-settings';
import type { AgentApi } from '../agent-api';

it('lists proxy fields and enforces the network and general field constraints before review', async () => {
  expect(serverFields).toMatchObject({
    port: { type: 'integer', minimum: 1, maximum: 65535 },
    persistTraefikConfig: { type: 'boolean' },
    maxBackups: { maximum: 100 },
    forwardAuthUrl: { type: 'string' },
  });
  const tool = agentTools.set_server_settings;
  const api = fromPartial<AgentApi>({ call: async () => ({ userSettings: { port: 80, sslPort: 443 } }) });
  for (const input of [
    { port: 443 },
    { port: 0 },
    { maxBackups: 101 },
    { localDomain: 'not a name' },
    { trustedProxyIps: 'other' },
    { timeZone: 'Mars/Moon' },
    { internalIp: 'house' },
    { forwardAuthUrl: 'http://user:hunter2@home.test' },
    { logLevel: 'oops' },
  ]) {
    await expect((async () => planOf('set_server_settings', checkInput(input, tool?.input ?? {}), api))()).rejects.toThrow();
  }
});
it('distinguishes a pending network change from a no-op, mismatch or verified change', async () => {
  const settings = { port: 80, sslPort: 443, guestDashboard: false };
  const patch = vi.fn(async () => ({ networkChange: null as string | null }));
  const api = fromPartial<AgentApi>({ call: async () => ({ userSettings: { ...settings } }), get: async () => ({ state: 'running' }), patch });
  expect(await saveSettings({ port: 80 }, api)).toMatchObject({ changed: false });
  expect(patch).not.toHaveBeenCalled();
  expect(await saveSettings({ guestDashboard: true }, api)).toMatchObject({ verified: false });
  patch.mockImplementationOnce(async () => {
    settings.guestDashboard = true;
    return { networkChange: null };
  });
  expect(await saveSettings({ guestDashboard: true }, api)).toMatchObject({ verified: true, undo: { arguments: { guestDashboard: false } } });
  patch.mockImplementationOnce(async () => {
    settings.guestDashboard = false;
    return { networkChange: 'pending' };
  });
  api.get = vi.fn().mockResolvedValueOnce({ state: 'running' }).mockResolvedValue({ state: 'undone' });
  expect(await saveSettings({ port: 8080, guestDashboard: false }, api)).toMatchObject({
    verified: false,
    pending: false,
    network: { verified: false, current: { port: 80 } },
    general: { verified: true, current: { guestDashboard: false } },
  });
});

it('undoes only network fields that still have the verified values', async () => {
  const current = { port: 80, sslPort: 443 };
  const patch = vi.fn(async (_route: string, _params: unknown, body: unknown) => {
    const { expected, ...changes } = body as Record<string, unknown>;
    if (expected) expect(current).toMatchObject(expected);
    Object.assign(current, changes);
    return { networkChange: 'change' };
  });
  const api = fromPartial<AgentApi>({ call: async () => ({ userSettings: { ...current } }), get: async () => ({ state: 'complete' }), patch });
  const saved = JSON.parse(JSON.stringify(await saveSettings({ port: 8080, sslPort: 8443 }, api))) as {
    undo: { arguments: Record<string, unknown> };
  };
  current.port = 9000;
  const input = checkInput(saved.undo.arguments, agentTools.set_server_settings?.input ?? {});
  expect((await planOf('set_server_settings', input, api)).effects).toHaveLength(1);
  expect(await saveSettings(input, api)).toMatchObject({ verified: true, skipped: ['port'] });
  expect(patch).toHaveBeenLastCalledWith('/user-settings', {}, { sslPort: 443, expected: { sslPort: 8443 } });
  expect(current).toEqual({ port: 9000, sslPort: 443 });
  await expect(planOf('set_server_settings', input, api)).rejects.toThrow('kept their newer values');
  await expect(saveSettings(input, api)).rejects.toThrow('kept their newer values');
  expect(patch).toHaveBeenCalledTimes(2);
});
