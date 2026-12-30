import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fromAny } from '@total-typescript/shoehorn';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { TranslatableError } from '@/common/error/translatable-error';
import type { CacheService } from '@/core/cache/cache.service';
import type { ConfigurationService } from '@/core/config/configuration.service';
import { readBrowserSession } from '../browser-session';
import { SessionManager } from '../session.manager';
import { LockdownController, SignedInDevicesController } from '../signed-in-devices.controller';
import { SignedInDevicesService } from '../signed-in-devices.service';
import type { SignInGuard } from '../sign-in-guard';
import { keptCache, newGuard } from './kept-cache';

const origin = 'https://orbis.test';
const day = 24 * 60 * 60 * 1000;
let folder: string;
let cache: CacheService;
let sessions: SessionManager;
let devices: SignedInDevicesService;
let guard: SignInGuard;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  folder = await fs.mkdtemp(path.join(os.tmpdir(), 'orbis-devices-'));
  ({ cache } = keptCache());
  sessions = new SessionManager(cache);
  guard = newGuard(cache, undefined, folder);
  devices = new SignedInDevicesService(sessions, fromAny<ConfigurationService, unknown>({ get: () => ({ dataDir: folder }) }), guard);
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
  const controller = new SignedInDevicesController(devices, guard);
  const request = { authMethod: 'session', dashboardSessionId: 'one', user: { id: 1 } };
  for (const wrong of [
    { ...request, agent: {} },
    { ...request, authMethod: 'cli' },
    { ...request, dashboardSessionId: undefined },
  ])
    expect(() => controller.read(fromAny(wrong))).toThrow('Sign in');
});

it('shows whoever runs the server which devices are locked, and only they can unlock one', async () => {
  const visitor = { address: '203.0.113.9', agent: 'Stranger' };
  const wrong = () => Promise.reject(new TranslatableError('AUTH_ERROR_INVALID_CREDENTIALS', {}, 400));
  while (!(await guard.locked()).length) {
    await guard.watch(visitor, 1, wrong).catch(() => undefined);
    vi.advanceTimersByTime(30 * 60 * 1000);
  }
  const here = await signIn(1);
  const controller = new SignedInDevicesController(devices, guard);
  const request = (operator: boolean) => fromAny<never, unknown>({ authMethod: 'session', dashboardSessionId: here.id, user: { id: 1, operator } });
  const [locked] = (await controller.read(request(true))).locked;
  expect(locked).toMatchObject({ agent: 'Stranger', address: '203.0.113.9' });
  expect((await controller.read(request(false))).locked).toEqual([]);
  await expect(controller.unlock(request(false), locked?.id as string)).rejects.toThrow('Forbidden');
  expect((await controller.unlock(request(true), locked?.id as string)).locked).toEqual([]);
});

it('begins a lockdown at the chosen number of locked devices, and only an operator ends it', async () => {
  const wrong = () => Promise.reject(new TranslatableError('AUTH_ERROR_INVALID_CREDENTIALS', {}, 400));
  const lockOut = async (address: string) => {
    const before = (await guard.locked()).length;
    while ((await guard.locked()).length === before) {
      await guard.watch({ address, agent: 'Stranger' }, 1, wrong).catch(() => undefined);
      vi.advanceTimersByTime(30 * 60 * 1000);
    }
  };
  const lockdown = new LockdownController(guard);
  const as = (operator: boolean) => fromAny<never, unknown>({ user: { id: 1, operator } });
  expect(await lockdown.read(as(true))).toEqual({ enabled: false, devices: 3, keepSignedIn: true, since: null });
  await lockOut('203.0.113.1');
  await lockdown.choose(as(true), { enabled: true, devices: 2, keepSignedIn: true });
  await expect(lockdown.choose(as(true), { enabled: true, devices: 0, keepSignedIn: true })).rejects.toThrow('Choose 1 to 20');
  await expect(lockdown.choose(as(false), { enabled: false, devices: 2, keepSignedIn: true })).rejects.toThrow('Forbidden');
  const here = await signIn(1);
  const known = { address: '192.168.1.5', cookie: guard.remember({}, 1) };

  await lockOut('203.0.113.2');
  expect(await guard.lockOf(known)).toEqual({ lock: null });
  await lockOut('203.0.113.3');
  expect(await guard.lockOf(known)).toEqual({ lock: 'lockdown', keepSignedIn: true });
  await expect(guard.watch(known, 1, async () => 'in')).rejects.toMatchObject({ status: 423, message: 'AUTH_ERROR_LOCKDOWN' });
  await expect(guard.admit(known)).rejects.toMatchObject({ message: 'AUTH_ERROR_LOCKDOWN' });
  expect(sessions.isSessionForUser(here.id, 1)).toBe(true);
  expect(() => lockdown.end(as(false))).toThrow('Forbidden');
  expect((await lockdown.end(as(true))).since).toBeNull();
  await expect(guard.watch(known, 1, async () => 'in')).resolves.toBe('in');

  await lockdown.choose(as(true), { enabled: true, devices: 1, keepSignedIn: false });
  const other = await signIn(2);
  await lockOut('203.0.113.4');
  expect([sessions.isSessionForUser(here.id, 1), sessions.isSessionForUser(other.id, 2)]).toEqual([false, false]);
  const cli = (device?: string) => new SignedInDevicesController(devices, guard).unlockHere(fromAny({ authMethod: 'cli' }), device);
  expect(await cli('203.0.113.4')).toMatchObject({ unlocked: [{ address: '203.0.113.4' }], lockdown: 'on' });
  expect(await cli()).toMatchObject({ lockdown: 'ended' });
  expect(await guard.locked()).toEqual([]);
  await expect(guard.watch(known, 1, async () => 'in')).resolves.toBe('in');
  await expect(new SignedInDevicesController(devices, guard).unlockHere(as(true))).rejects.toThrow('Forbidden');
});
