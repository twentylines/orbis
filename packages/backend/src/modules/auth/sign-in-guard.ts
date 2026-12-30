import fs from 'node:fs/promises';
import path from 'node:path';
import { createHmac, randomInt, randomUUID, timingSafeEqual } from 'node:crypto';
import { isIPv6 } from 'node:net';
import { BadRequestException, HttpStatus, Injectable, NotFoundException } from '@nestjs/common';
import { type Lockdown, type LockdownChoice, lockdownChoiceSchema, type LockedDevice, type SignInLock } from '@runtipi/common/schemas/signed-in';
import { type } from 'arktype';
import { TranslatableError } from '@/common/error/translatable-error';
import { readPrivateFile } from '@/common/read-private-file';
import { sha256Hex } from '@/common/values';
import { writePrivateFile } from '@/common/write-private-file';
import { CacheService } from '@/core/cache/cache.service';
import { ConfigurationService } from '@/core/config/configuration.service';
import { LoggerService } from '@/core/logger/logger.service';
import { neighbours } from './neighbours';
import { SessionManager } from './session.manager';

export const KNOWN_DEVICE_COOKIE = 'orbis-known-device';
export const KNOWN_DEVICE_AGE = 365 * 24 * 60 * 60 * 1000;

const PREFIX = 'sign-in-guard:';
const LOCKDOWN = `${PREFIX}lockdown`;
/** It never ends by itself. */
const LOCKDOWN_SECONDS = 10 * 365 * 24 * 60 * 60;
const usual: LockdownChoice = { enabled: false, devices: 3, keepSignedIn: true };
const FORGET_SECONDS = 60 * 60;
/** Until somebody unlocks it. A month keeps addresses that somebody else has by now from staying locked for good. */
const LOCK_SECONDS = 30 * 24 * 60 * 60;
const FIRST_PAUSE = 20_000;
const LONGEST_PAUSE = 15 * 60_000;
const FEWEST_FREE = 4;
/** All wrong tries of devices that never signed in here, wherever they come from. */
const STRANGERS = { tries: 40, window: 10 * 60_000 };
const LOCKED = 423;
const wrong = new Set(['AUTH_ERROR_INVALID_CREDENTIALS', 'AUTH_ERROR_TOTP_INVALID_CODE', 'AUTH_ERROR_TOTP_TOO_MANY_ATTEMPTS']);

export type Visitor = { address?: string | undefined; agent?: string | undefined; cookie?: unknown };
type Tries = {
  id: string;
  count: number;
  free: number;
  limit: number;
  until: number;
  agent: string | null;
  address: string | null;
  mac: string | null;
  lockedAt?: number;
};

export const plainAddress = (address = '') => address.replace(/^::ffff:(?=\d+\.)/i, '');
/** One home or one computer usually has a whole IPv6 network of its own. */
export function networkOf(address = '') {
  const plain = plainAddress(address).replace(/%.*$/, '');
  if (!isIPv6(plain)) return plain;
  const [head = '', tail] = plain.toLowerCase().split('::');
  const first = head ? head.split(':') : [];
  const last = tail ? tail.split(':') : [];
  const whole = tail === undefined ? first : [...first, ...Array<string>(Math.max(0, 8 - first.length - last.length)).fill('0'), ...last];
  return `${whole
    .slice(0, 4)
    .map((part) => part.replace(/^0+(?=.)/, ''))
    .join(':')}::/64`;
}

const paused = (milliseconds: number) =>
  new TranslatableError('AUTH_ERROR_SIGN_IN_PAUSED', { seconds: String(Math.max(1, Math.ceil(milliseconds / 1000))) }, HttpStatus.TOO_MANY_REQUESTS);
const locked = () => new TranslatableError('AUTH_ERROR_DEVICE_LOCKED', {}, LOCKED);
const lockdown = () => new TranslatableError('AUTH_ERROR_LOCKDOWN', {}, LOCKED);

const nameOf = (kind: 'device' | 'mac' | 'network', value: string) => sha256Hex(`${kind}:${value}`).slice(0, 32);

/**
 * Wrong passwords and codes make a device wait for longer and longer, for a random time, and lock it in the end:
 * its hardware address, its network address and the browser itself. A device that was signed in here before has its
 * own count, so strangers cannot keep it out.
 */
@Injectable()
export class SignInGuard {
  private readonly running = new Map<string, number>();
  private strangers = { count: 0, until: 0 };

  constructor(
    private readonly cache: CacheService,
    private readonly config: ConfigurationService,
    private readonly logger: LoggerService,
    private readonly sessions: SessionManager,
  ) {}

  private sign(text: string) {
    return createHmac('sha256', this.config.get('jwtSecret')).update(`orbis.known-device.v1:${text}`).digest('base64url');
  }

  /** The account is 0 for a browser that only ever failed. */
  private browser(cookie: unknown) {
    if (typeof cookie !== 'string' || cookie.length > 160) return undefined;
    const [owner, device, proof] = cookie.split('.');
    if (!owner || !device || !proof) return undefined;
    const expected = Buffer.from(this.sign(`${owner}.${device}`));
    const given = Buffer.from(proof);
    return given.length === expected.length && timingSafeEqual(given, expected) ? { account: Number(owner), device } : undefined;
  }

  private cookie(account: number, device: string = randomUUID()) {
    const text = `${account}.${device}`;
    return `${text}.${this.sign(text)}`;
  }

  /** What a visitor can be recognised by. The last one is always there. */
  private async traces(visitor: Visitor) {
    const browser = this.browser(visitor.cookie);
    const address = plainAddress(visitor.address);
    const mac = (await neighbours()).get(address) ?? null;
    const names = [
      ...(browser ? [nameOf('device', browser.device)] : []),
      ...(mac ? [nameOf('mac', mac)] : []),
      nameOf('network', networkOf(address)),
    ];
    return { mac, names };
  }

  private read(name: string): Tries | undefined {
    const text = this.cache.get(PREFIX + name);
    return text ? (JSON.parse(text) as Tries) : undefined;
  }

  private worst(names: string[]) {
    const found = names.flatMap((name) => this.read(name) ?? []);
    return found.sort((a, b) => Number(!!b.lockedAt) - Number(!!a.lockedAt) || b.count - a.count)[0];
  }

  async watch<T>(visitor: Visitor, account: number | undefined, check: () => Promise<T>): Promise<T> {
    this.refuseInLockdown();
    const browser = this.browser(visitor.cookie);
    const known = browser && account !== undefined && browser.account === account ? browser.device : undefined;
    const { mac, names } = await this.traces(visitor);
    const own = known ? [nameOf('device', known)] : names;
    const now = Date.now();
    const tries = this.worst(own);
    if (tries?.lockedAt) throw locked();
    const left = (tries?.until ?? 0) - now;
    if (left > 0) throw paused(Math.min(left, 2 * LONGEST_PAUSE));
    if (!known && this.strangers.until > now && this.strangers.count >= STRANGERS.tries) throw paused(this.strangers.until - now);

    const place = own.at(-1) as string;
    const running = this.running.get(place) ?? 0;
    if (running && (tries?.count ?? 0) + running >= (tries?.free ?? FEWEST_FREE)) throw paused(1000);
    this.running.set(place, running + 1);
    try {
      return await check();
    } catch (error) {
      if (error instanceof TranslatableError && wrong.has(error.message)) throw await this.failed({ own, names, mac }, visitor, !known, error);
      throw error;
    } finally {
      const rest = (this.running.get(place) ?? 1) - 1;
      if (rest) this.running.set(place, rest);
      else this.running.delete(place);
    }
  }

  private async failed(from: { own: string[]; names: string[]; mac: string | null }, visitor: Visitor, stranger: boolean, error: TranslatableError) {
    const now = Date.now();
    const free = randomInt(FEWEST_FREE, 7);
    const before = this.worst(from.own) ?? { id: randomUUID(), count: 0, free, limit: free + randomInt(5, 10), until: 0 };
    if ('lockedAt' in before) return locked();
    const tries: Tries = {
      ...before,
      count: before.count + 1,
      agent: visitor.agent?.slice(0, 300) ?? null,
      address: plainAddress(visitor.address).slice(0, 64) || null,
      mac: from.mac,
    };
    const save = (names: string[], seconds: number) => {
      for (const name of names) this.cache.set(PREFIX + name, JSON.stringify(tries), seconds);
    };
    if (stranger) {
      if (this.strangers.until <= now) this.strangers = { count: 0, until: now + STRANGERS.window };
      this.strangers.count++;
    }
    if (tries.count >= tries.limit) {
      tries.lockedAt = now;
      save([...new Set([...from.own, ...from.names])], LOCK_SECONDS);
      this.logger.warn(`Signing in was locked for ${tries.address ?? 'an unknown address'} after ${tries.count} wrong tries`);
      await this.considerLockdown();
      return this.lockdown().since ? lockdown() : locked();
    }
    const pause =
      tries.count < tries.free ? 0 : Math.round((Math.min(LONGEST_PAUSE, FIRST_PAUSE * 2 ** (tries.count - tries.free)) * randomInt(60, 161)) / 100);
    tries.until = now + pause;
    save(from.own, FORGET_SECONDS + Math.ceil(pause / 1000));
    // The answer to the last code says that the whole sign-in starts again.
    return pause && error.message !== 'AUTH_ERROR_TOTP_TOO_MANY_ATTEMPTS' ? paused(pause) : error;
  }

  /** What a browser keeps after signing in. It opens nothing by itself. */
  remember(visitor: Visitor, account: number) {
    const device = this.browser(visitor.cookie)?.device;
    if (device) this.cache.del(PREFIX + nameOf('device', device));
    return this.cookie(account, device);
  }

  /** What a browser gets that failed, so it stays the same visitor somewhere else. */
  mark(visitor: Visitor) {
    return this.browser(visitor.cookie) ? undefined : this.cookie(0);
  }

  private async isLocked(visitor: Visitor) {
    const browser = this.browser(visitor.cookie);
    const names = browser?.account ? [nameOf('device', browser.device)] : (await this.traces(visitor)).names;
    return !!this.worst(names)?.lockedAt;
  }

  /** A locked device gets in with nothing, not even a passkey. */
  async admit(visitor: Visitor) {
    this.refuseInLockdown();
    if (await this.isLocked(visitor)) throw locked();
  }

  async lockOf(visitor: Visitor): Promise<SignInLock> {
    if (this.lockdown().since) return { lock: 'lockdown', keepSignedIn: (await this.lockdownChoice()).keepSignedIn };
    return (await this.isLocked(visitor)) ? { lock: 'device', address: plainAddress(visitor.address) || null } : { lock: null };
  }

  private lockdown() {
    return JSON.parse(this.cache.get(LOCKDOWN) ?? '{}') as { since?: number; from?: number };
  }

  refuseInLockdown() {
    if (this.lockdown().since) throw lockdown();
  }

  private get lockdownFile() {
    return path.join(this.config.get('directories').dataDir, 'state', 'sign-in-lockdown.json');
  }

  private async lockdownChoice(): Promise<LockdownChoice> {
    try {
      const { bytes } = await readPrivateFile(this.lockdownFile, { maximum: 1024 });
      const value = lockdownChoiceSchema(JSON.parse(bytes.toString()));
      return value instanceof type.errors ? usual : value;
    } catch {
      return usual;
    }
  }

  async readLockdown(): Promise<Lockdown> {
    return { ...(await this.lockdownChoice()), since: this.lockdown().since ?? null };
  }

  /** Only devices that are locked from now on count. */
  endLockdown() {
    this.cache.set(LOCKDOWN, JSON.stringify({ from: Date.now() }), LOCK_SECONDS);
  }

  async chooseLockdown(body: unknown) {
    const value = lockdownChoiceSchema(body);
    if (value instanceof type.errors) throw new BadRequestException('Choose 1 to 20 devices, and whether signed-in devices stay signed in.');
    const before = await this.lockdownChoice();
    await fs.mkdir(path.dirname(this.lockdownFile), { recursive: true, mode: 0o700 });
    await writePrivateFile(this.lockdownFile, `${JSON.stringify(value)}\n`);
    if (value.enabled !== before.enabled) this.endLockdown();
  }

  private async considerLockdown() {
    const { enabled, devices, keepSignedIn } = await this.lockdownChoice();
    const { since, from = 0 } = this.lockdown();
    if (!enabled || since) return;
    const count = (await this.locked()).filter(({ lockedAt }) => lockedAt >= from).length;
    if (count < devices) return;
    this.cache.set(LOCKDOWN, JSON.stringify({ since: Date.now(), from }), LOCKDOWN_SECONDS);
    this.logger.warn(`Lockdown began after ${count} locked devices`);
    if (!keepSignedIn) await this.sessions.destroyAllSessions();
  }

  private async records() {
    const found = await this.cache.getByPrefix(PREFIX);
    return found.flatMap(({ key }) => {
      const tries = this.read(key.slice(PREFIX.length));
      return tries?.lockedAt ? [{ key, tries, lockedAt: tries.lockedAt }] : [];
    });
  }

  async locked(): Promise<LockedDevice[]> {
    const devices = new Map<string, LockedDevice>();
    for (const { tries, lockedAt } of await this.records())
      devices.set(tries.id, { id: tries.id, agent: tries.agent, address: tries.address, mac: tries.mac, lockedAt, tries: tries.count });
    return [...devices.values()].sort((a, b) => b.lockedAt - a.lockedAt);
  }

  /** One device by its id, address or hardware address. Without one every device, and the lockdown ends. */
  async unlock(which?: string) {
    const chosen = (await this.locked()).filter(({ id, address, mac }) => !which || [id, address, mac].includes(which.toLowerCase()));
    if (which && !chosen.length) throw new NotFoundException('This device is not locked.');
    const ids = new Set(chosen.map(({ id }) => id));
    for (const { key, tries } of await this.records()) if (ids.has(tries.id)) this.cache.del(key);
    this.strangers = { count: 0, until: 0 };
    if (!which && this.lockdown().since) this.endLockdown();
    return chosen;
  }

  async clear() {
    this.strangers = { count: 0, until: 0 };
    for (const { key } of await this.cache.getByPrefix(PREFIX)) this.cache.del(key);
  }
}
