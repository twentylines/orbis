import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { TranslatableError } from '@/common/error/translatable-error';
import { networkOf, type SignInGuard, type Visitor } from '../sign-in-guard';
import { keptCache, newGuard } from './kept-cache';

const near = vi.hoisted(() => new Map<string, string>());
vi.mock('../neighbours', () => ({ neighbours: async () => near }));

const minute = 60_000;
let cache: ReturnType<typeof keptCache>['cache'];
let guard: SignInGuard;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  ({ cache } = keptCache());
  guard = newGuard(cache);
});
afterEach(() => {
  vi.useRealTimers();
  near.clear();
});

const stranger: Visitor = { address: '203.0.113.9', agent: 'Browser' };
const wrong = (key: 'AUTH_ERROR_INVALID_CREDENTIALS' | 'AUTH_ERROR_TOTP_INVALID_CODE' = 'AUTH_ERROR_INVALID_CREDENTIALS') =>
  Promise.reject(new TranslatableError(key, {}, 400));
type Answer = { message: string; seconds: number };
async function guess(visitor = stranger, account: number | undefined = 1, on = guard): Promise<Answer> {
  try {
    await on.watch(visitor, account, () => wrong());
  } catch (error) {
    const { message, intlParams } = (error as TranslatableError).getResponse() as { message: string; intlParams?: { seconds?: string } };
    return { message, seconds: Number(intlParams?.seconds ?? 0) };
  }
  throw new Error('A wrong password was accepted');
}
/** Waits for as long as it is told to, until it is locked out. */
async function insist(visitor = stranger) {
  const pauses: number[] = [];
  let free = 0;
  for (let tries = 1; tries < 40; tries++) {
    const { message, seconds } = await guess(visitor);
    if (message === 'AUTH_ERROR_DEVICE_LOCKED') return { tries, free, pauses };
    if (seconds) pauses.push(seconds);
    else free++;
    vi.advanceTimersByTime(seconds * 1000);
  }
  throw new Error('It was never locked');
}

it('lets a person mistype, then makes them wait for longer and longer, and locks the device in the end', async () => {
  const { tries, free, pauses } = await insist();
  expect(free).toBeGreaterThanOrEqual(3);
  expect(free).toBeLessThanOrEqual(5);
  expect(pauses.length).toBeGreaterThanOrEqual(5);
  expect(pauses[0]).toBeLessThanOrEqual(33);
  expect(Math.max(...pauses)).toBeLessThanOrEqual(24 * 60);
  expect(pauses.slice(4).every((pause) => pause > (pauses[0] as number))).toBe(true);
  expect(tries).toBeLessThanOrEqual(15);
});

it('has no pattern', async () => {
  const runs = [];
  for (let run = 0; run < 12; run++) {
    runs.push(await insist({ ...stranger, address: `203.0.113.${run}` }));
    vi.advanceTimersByTime(11 * minute);
  }
  expect(new Set(runs.map(({ pauses }) => pauses[2])).size).toBeGreaterThan(3);
  expect(new Set(runs.map(({ tries }) => tries)).size).toBeGreaterThan(1);
});

it('does not even check a password during a pause or a lock', async () => {
  let answer = await guess();
  while (!answer.seconds) answer = await guess();
  const check = vi.fn(async () => 'in');
  await expect(guard.watch(stranger, 1, check)).rejects.toMatchObject({ status: 429, message: 'AUTH_ERROR_SIGN_IN_PAUSED' });
  vi.advanceTimersByTime(answer.seconds * 1000);
  await expect(guard.watch(stranger, 1, check)).resolves.toBe('in');
  await insist();
  check.mockClear();
  await expect(guard.watch(stranger, 1, check)).rejects.toMatchObject({ status: 423, message: 'AUTH_ERROR_DEVICE_LOCKED' });
  expect(check).not.toHaveBeenCalled();
});

it('shows a locked device, which somebody can let in again', async () => {
  const { tries } = await insist();
  const [device, ...rest] = await guard.locked();
  expect(rest).toEqual([]);
  expect(device).toEqual({ id: expect.any(String), agent: 'Browser', address: stranger.address, mac: null, lockedAt: Date.now(), tries });
  await guard.unlock(device?.id as string);
  expect(await guard.locked()).toEqual([]);
  expect((await guess()).message).toBe('AUTH_ERROR_INVALID_CREDENTIALS');
  await expect(guard.unlock(device?.id as string)).rejects.toThrow('not locked');
  await expect(guard.unlock('../x')).rejects.toThrow('not locked');
});

it('stays locked after a restart, for a month at most', async () => {
  await insist();
  const later = newGuard(cache);
  expect((await guess(stranger, 1, later)).message).toBe('AUTH_ERROR_DEVICE_LOCKED');
  vi.advanceTimersByTime(29 * 24 * 60 * minute);
  expect((await guess(stranger, 1, later)).message).toBe('AUTH_ERROR_DEVICE_LOCKED');
  vi.advanceTimersByTime(24 * 60 * minute);
  expect((await guess(stranger, 1, later)).message).toBe('AUTH_ERROR_INVALID_CREDENTIALS');
});

it('never lets strangers keep out a device that was signed in here, behind the same address too', async () => {
  const home = { ...stranger, cookie: guard.remember(stranger, 1) };
  await insist();
  for (let at = 0; at < 60; at++) await guess({ ...stranger, address: `198.51.100.${at}` });
  expect((await guess({ address: '192.0.2.1' })).message).toBe('AUTH_ERROR_SIGN_IN_PAUSED');
  await expect(guard.watch(home, 1, async () => 'in')).resolves.toBe('in');
  await insist(home);
  await expect(guard.watch(home, 1, async () => 'in')).rejects.toMatchObject({ status: 423 });
  guard.remember(home, 1);
  await expect(guard.watch(home, 1, async () => 'in')).resolves.toBe('in');
});

it('takes a device as known only for the account that signed in there', async () => {
  const cookie = guard.remember(stranger, 2);
  await insist();
  const other = newGuard(cache, 'another-secret').remember(stranger, 1);
  for (const forged of [cookie, other, cookie.replace(/^2/, '1'), '1.a.b', '1..', {}])
    expect((await guess({ ...stranger, cookie: forged })).message).toBe('AUTH_ERROR_DEVICE_LOCKED');
  await expect(guard.watch({ ...stranger, cookie }, undefined, async () => 'in')).rejects.toMatchObject({ status: 423 });
  await expect(guard.watch({ ...stranger, cookie }, 2, async () => 'in')).resolves.toBe('in');
});

it('locks the hardware address, the address and the browser, and opens all of them at once', async () => {
  const mac = 'a4:83:e7:12:9f:c0';
  near.set('192.168.1.23', mac).set('192.168.1.77', mac);
  const phone = { address: '192.168.1.23', agent: 'Phone', cookie: guard.mark(stranger) };
  await insist(phone);
  const lock = async (visitor: Visitor) => (await guard.lockOf(visitor)).lock;
  expect(await guard.lockOf({ address: '192.168.1.23' })).toEqual({ lock: 'device', address: '192.168.1.23' });
  expect(await lock({ address: '192.168.1.77' })).toBe('device');
  expect(await lock({ address: '198.51.100.4', cookie: phone.cookie })).toBe('device');
  expect(await lock({ address: '198.51.100.4' })).toBe(null);
  expect(await lock({ address: '192.168.1.23', cookie: guard.remember(stranger, 1) })).toBe(null);
  await expect(guard.admit(phone)).rejects.toMatchObject({ status: 423 });
  expect(await guard.locked()).toMatchObject([{ address: '192.168.1.23', mac }]);
  expect(await guard.unlock(mac.toUpperCase())).toHaveLength(1);
  for (const visitor of [phone, { address: '192.168.1.77' }]) expect(await lock(visitor)).toBe(null);
});

it('counts wrong codes, but neither trouble on the server nor a correct password', async () => {
  for (let at = 0; at < 20; at++) {
    await expect(guard.watch(stranger, 1, () => Promise.reject(new Error('busy')))).rejects.toThrow('busy');
    await expect(guard.watch(stranger, 1, async () => 'in')).resolves.toBe('in');
  }
  for (let at = 0; at < 6; at++) await guard.watch(stranger, 1, () => wrong('AUTH_ERROR_TOTP_INVALID_CODE')).catch(() => undefined);
  expect((await guess()).message).toBe('AUTH_ERROR_SIGN_IN_PAUSED');
});

it('does not let many tries at once slip through', async () => {
  let checks = 0;
  const all = Array.from({ length: 50 }, () =>
    guard.watch(stranger, 1, async () => {
      checks++;
      await Promise.resolve();
      return wrong();
    }),
  );
  await Promise.allSettled(all);
  expect(checks).toBeLessThanOrEqual(4);
});

it('forgets a few wrong tries after an hour, and everything after a password reset', async () => {
  for (let at = 0; at < 3; at++) await guess();
  vi.advanceTimersByTime(60 * minute);
  for (let at = 0; at < 3; at++) expect((await guess()).seconds).toBe(0);
  await insist();
  await guard.clear();
  expect((await guess()).message).toBe('AUTH_ERROR_INVALID_CREDENTIALS');
});

it('takes one IPv6 network as one visitor', () => {
  expect(networkOf('::ffff:192.0.2.7')).toBe('192.0.2.7');
  expect(networkOf('2001:db8:1:2:aaaa::1')).toBe('2001:db8:1:2::/64');
  expect(networkOf('2001:0db8:0001:0002:ffff:1:2:3')).toBe('2001:db8:1:2::/64');
  expect(networkOf('2001:db8::5')).toBe('2001:db8:0:0::/64');
  expect(networkOf('fe80::1%eth0')).toBe('fe80:0:0:0::/64');
  expect(networkOf(undefined)).toBe('');
});
