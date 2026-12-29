import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fromAny } from '@total-typescript/shoehorn';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { CacheService } from '@/core/cache/cache.service';
import type { ConfigurationService } from '@/core/config/configuration.service';
import { readBrowserSession } from '../browser-session';
import { SessionManager } from '../session.manager';
import { SignedInDevicesController } from '../signed-in-devices.controller';
import { SignedInDevicesService } from '../signed-in-devices.service';

const origin = 'https://orbis.test';
const day = 24 * 60 * 60 * 1000;
let folder: string;
let kept: Map<string, { value: string; until: number }>;
let cache: CacheService;
let sessions: SessionManager;
let devices: SignedInDevicesService;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  folder = await fs.mkdtemp(path.join(os.tmpdir(), 'orbis-devices-'));
  kept = new Map();
  cache = fromAny<CacheService, unknown>({
    set: (key: string, value: string, seconds: number) => void kept.set(key, { value, until: Date.now() + seconds * 1000 }),
    get: (key: string) => ((kept.get(key)?.until ?? 0) > Date.now() ? kept.get(key)?.value : undefined),
    del: (key: string) => void kept.delete(key),
    getByPrefix: async (prefix: string) => [...kept].filter(([key]) => key.startsWith(prefix)).map(([key, { value: val }]) => ({ key, val })),
  });
  sessions = new SessionManager(cache);
  devices = new SignedInDevicesService(sessions, fromAny<ConfigurationService, unknown>({ get: () => ({ dataDir: folder }) }));
});
afterEach(async () => {
  vi.useRealTimers();
  await fs.rm(folder, { recursive: true, force: true });
});

async function signIn(userId: number, agent = 'Browser', address = '192.168.1.5') {
  const id = await sessions.createSession(userId);
  return { id, authorization: sessions.bindBrowserSession(id, origin, { agent, address }, await devices.daysFor(id)) };
}

it('lists the devices of one account, this one first, without their session ids', async () => {
  const laptop = await signIn(1, 'Laptop');
  vi.advanceTimersByTime(1000);
  const phone = await signIn(1, 'Phone', '10.0.0.2');
  await signIn(2, 'Somebody else');
  vi.advanceTimersByTime(1000);
  readBrowserSession(cache, phone.authorization, origin);
  const { days, devices: list } = await devices.read(1, laptop.id);
  expect(days).toBe(1);
  expect(list.map(({ agent, here, address }) => [agent, here, address])).toEqual([
    ['Laptop', true, '192.168.1.5'],
    ['Phone', false, '10.0.0.2'],
  ]);
  expect(list[1]?.usedAt).toBe(Date.now());
  expect(JSON.stringify(list)).not.toContain(phone.id);
});

it('signs out one device or all others, and never another account', async () => {
  const here = await signIn(1);
  const [second, third] = [await signIn(1), await signIn(1)];
  const other = await signIn(2);
  const id = (await devices.read(1, second.id)).devices[0]?.id as string;
  await devices.signOut(1, here.id, id);
  expect(readBrowserSession(cache, second.authorization, origin)).toBeUndefined();
  await expect(devices.signOut(1, here.id, id)).rejects.toThrow('already signed out');
  const foreign = (await devices.read(2, other.id)).devices[0]?.id as string;
  await expect(devices.signOut(1, here.id, foreign)).rejects.toThrow('already signed out');
  await devices.signOut(1, here.id);
  expect(readBrowserSession(cache, third.authorization, origin)).toBeUndefined();
  expect(readBrowserSession(cache, here.authorization, origin)?.userId).toBe(1);
  expect(readBrowserSession(cache, other.authorization, origin)?.userId).toBe(2);
});

it('stays signed in for as long as somebody chose, from the next sign-in', async () => {
  const before = await signIn(1);
  await devices.choose(1, { days: 30 });
  const after = await signIn(1);
  vi.advanceTimersByTime(2 * day);
  expect(readBrowserSession(cache, before.authorization, origin)).toBeUndefined();
  expect((await devices.read(1, after.id)).devices).toHaveLength(1);
  vi.advanceTimersByTime(27 * day);
  expect(readBrowserSession(cache, after.authorization, origin)?.userId).toBe(1);
  vi.advanceTimersByTime(day);
  expect(readBrowserSession(cache, after.authorization, origin)).toBeUndefined();
  await expect(devices.choose(1, { days: 365 })).rejects.toThrow('Choose one day');
  await fs.writeFile(path.join(folder, 'state', 'account-sign-in', '1.json'), '{"days":9000}');
  expect((await devices.read(1, after.id)).days).toBe(1);
});

it('is only for a person who is signed in here', () => {
  const controller = new SignedInDevicesController(devices);
  const request = { authMethod: 'session', dashboardSessionId: 'one', user: { id: 1 } };
  for (const wrong of [
    { ...request, agent: {} },
    { ...request, authMethod: 'cli' },
    { ...request, dashboardSessionId: undefined },
  ])
    expect(() => controller.read(fromAny(wrong))).toThrow('Sign in');
});
