import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { hash } from 'argon2';
import type { Request } from 'express';
import { afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { mock } from 'vitest-mock-extended';
import { SESSION_COOKIE_NAME } from '@/common/constants';
import { CacheService } from '@/core/cache/cache.service';
import { ConfigurationService } from '@/core/config/configuration.service';
import type { Database } from '@/core/database/database.module';
import type { User } from '@/core/database/drizzle/types';
import { EncryptionService } from '@/core/encryption/encryption.service';
import { FilesystemService } from '@/core/filesystem/filesystem.service';
import { PasswordService } from '@/core/password/password.service';
import { UserRepository } from '../user/user.repository';
import { passkeyAuthenticator } from './__tests__/passkey.fixture';
import { AuthService } from './auth.service';
import { CredentialChanges } from './credential-changes';
import { PasskeyService } from './passkey.service';
import { PasskeyStore } from './passkey.store';
import { SessionManager } from './session.manager';
import { TotpAuthenticator } from './utils/totp-authenticator';

const origin = 'https://orbis.example';
const oldPassword = 'synthetic-old-password';
const newPassword = 'synthetic-new-password';
const secret = 'JBSWY3DPEHPK3PXP';
let originalHash: string;
let root: string;
let account: User;
let store: PasskeyStore;
let auth: AuthService;
let passkeys: PasskeyService;
let sessions: ReturnType<typeof mock<SessionManager>>;
let passwords: PasswordService;
let encryption: EncryptionService;
let db: ReturnType<typeof database>;
let events: string[];

/** The real repository, services and passkey file; only the database connection is a stand-in. */
function database(initial: User) {
  let committed = structuredClone(initial);
  const behavior: { writeError?: boolean; commitError?: boolean } = {};
  const parameter = (value: unknown): unknown => {
    if (!value || typeof value !== 'object') return undefined;
    if ('value' in value && 'encoder' in value) return value.value;
    if ('queryChunks' in value && Array.isArray(value.queryChunks)) {
      for (const part of value.queryChunks) {
        const found = parameter(part);
        if (found !== undefined) return found;
      }
    }
    return undefined;
  };
  const find = (row: User, query: { where?: unknown }) => {
    const wanted = parameter(query.where);
    return typeof wanted === 'number'
      ? row.id === wanted
        ? structuredClone(row)
        : undefined
      : typeof wanted === 'string'
        ? row.username === wanted
          ? structuredClone(row)
          : undefined
        : wanted === true && row.operator
          ? structuredClone(row)
          : undefined;
  };
  const query = (row: () => User) => ({ user: { findFirst: async (options: { where?: unknown }) => find(row(), options) } });
  const transaction = vi.fn(async (work: (tx: unknown) => Promise<unknown>) => {
    events.push('sql-open');
    const draft = { row: structuredClone(committed), written: false };
    const operators = () => (draft.row.operator ? [structuredClone(draft.row)] : []);
    const select = () => {
      const selected = Object.assign(Promise.resolve().then(operators), {
        from: () => selected,
        where: () => selected,
        orderBy: () => selected,
        limit: async () => operators(),
      });
      return selected;
    };
    const tx = {
      execute: async () => {
        events.push('sql-lock');
      },
      query: query(() => draft.row),
      select,
      update: () => ({
        set: (patch: Partial<User>) => ({
          where: () => ({
            returning: async () => {
              events.push('sql-write');
              if (behavior.writeError) throw new Error('Synthetic SQL unavailable');
              draft.written = true;
              draft.row = { ...draft.row, ...patch };
              return [structuredClone(draft.row)];
            },
          }),
        }),
      }),
    };
    const result = await work(tx);
    if (draft.written && behavior.commitError) throw new Error('Synthetic COMMIT reply lost');
    committed = draft.row;
    events.push('sql-commit');
    return result;
  });
  return {
    value: { transaction, query: query(() => committed) } as unknown as Database,
    row: () => structuredClone(committed),
    behavior,
    replace: (value: User) => {
      committed = structuredClone(value);
    },
  };
}

beforeAll(async () => {
  originalHash = await hash(oldPassword, { memoryCost: 4096, timeCost: 2, parallelism: 1 });
});

beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'auth-sync-')));
  account = {
    id: 1,
    username: 'operator',
    password: originalHash,
    operator: true,
    totpEnabled: false,
    totpSecret: null,
    salt: null,
    createdAt: 1,
    updatedAt: 1,
    locale: 'en',
    hasSeenWelcome: true,
  };
  events = [];
  db = database(account);
  const config = {
    get: vi.fn((key: string) =>
      key === 'directories'
        ? { dataDir: root }
        : key === 'demoMode'
          ? false
          : key === 'userSettings'
            ? { domain: 'orbis.example', sslPort: 443 }
            : 'synthetic-jwt-context',
    ),
  };
  store = new PasskeyStore(config as unknown as ConfigurationService);
  await store.change((state) => {
    state.users[1] = { handle: 'aGFuZGxl', credentials: [], totpAfterPasskey: 'c'.repeat(64) };
  });
  encryption = new EncryptionService(config as unknown as ConfigurationService);
  passwords = new PasswordService();
  const verify = passwords.verify.bind(passwords);
  vi.spyOn(passwords, 'verify').mockImplementation(async (...args) => {
    events.push('proof');
    return verify(...args);
  });
  sessions = mock<SessionManager>();
  sessions.destroyAllSessionsByUserId.mockImplementation(async () => {
    events.push('sessions');
  });
  sessions.createSession.mockResolvedValue('550e8400-e29b-41d4-a716-446655440010');
  sessions.generateSalt.mockReturnValue('synthetic-totp-salt');
  sessions.isSessionForUser.mockReturnValue(true);
  const filesystem = mock<FilesystemService>();
  filesystem.readTextFile.mockImplementation((file) => fs.readFile(file, 'utf8').catch(() => null));
  filesystem.removeFile.mockImplementation((file) =>
    fs.unlink(file).then(
      () => true,
      () => false,
    ),
  );
  const users = new UserRepository(db.value);
  const changes = new CredentialChanges(users, store);
  auth = new AuthService(
    users,
    sessions,
    config as unknown as ConfigurationService,
    encryption,
    mock<CacheService>(),
    filesystem,
    passwords,
    store,
    changes,
  );
  passkeys = new PasskeyService(config as unknown as ConfigurationService, store, auth, users, sessions, changes);
});

const browser = () =>
  ({
    headers: { origin, host: 'orbis.example' },
    socket: { remoteAddress: '127.0.0.1' },
    cookies: { [SESSION_COOKIE_NAME]: 'synthetic-browser-session' },
    authMethod: 'session',
    user: { id: 1, operator: true },
  }) as unknown as Request;
async function enroll() {
  const key = passkeyAuthenticator();
  const { options } = await passkeys.registrationOptions(browser(), { password: oldPassword, name: 'Fixture key' });
  await passkeys.verifyRegistration(browser(), { response: key.register(options.challenge, origin, 'orbis.example') });
  return key;
}

const change = () => auth.changePassword({ userId: 1, currentPassword: oldPassword, newPassword });
const keys = async () => (await store.snapshot()).users[1];
const request = () => path.join(root, 'state/password-change-request');
async function askForReset() {
  await fs.mkdir(path.dirname(request()), { recursive: true });
  await fs.writeFile(request(), String(Math.floor(Date.now() / 1000)), { mode: 0o600 });
}
function withTotp() {
  const salt = 'synthetic-salt';
  db.replace({ ...db.row(), totpEnabled: true, salt, totpSecret: encryption.encrypt(secret, salt) });
}
const signedOutAfterSaving = () => events.indexOf('sql-commit') !== -1 && events.lastIndexOf('sql-commit') < events.indexOf('sessions');

afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(root, { recursive: true, force: true });
});

it('changes the password, keeps the passkeys and signs other sessions out once it is saved', async () => {
  const before = await keys();
  expect(await change()).toBe(true);
  expect(await passwords.verify(newPassword, db.row().password)).toBe(true);
  expect(await keys()).toEqual(before);
  expect(signedOutAfterSaving()).toBe(true);
});

it('changes nothing for a wrong password', async () => {
  await expect(auth.changePassword({ userId: 1, currentPassword: 'wrong', newPassword })).rejects.toThrow();
  expect(db.row().password).toBe(originalHash);
  expect(events).not.toContain('sql-write');
  expect(events).not.toContain('sessions');
});

it.each(['writeError', 'commitError'] as const)('signs nobody out when the database gives a %s', async (failure) => {
  db.behavior[failure] = true;
  await expect(change()).rejects.toThrow('Synthetic');
  expect(db.row().password).toBe(originalHash);
  expect(events).not.toContain('sessions');
});

it('works for an account that is not the operator', async () => {
  db.replace({ ...db.row(), operator: false });
  expect(await change()).toBe(true);
});

it('changes the username', async () => {
  expect(await auth.changeUsername({ userId: 1, password: oldPassword, newUsername: 'New-Name' })).toBe(true);
  expect(db.row().username).toBe('new-name');
  expect(signedOutAfterSaving()).toBe(true);
});

it('turns two-step sign-in on and off, and forgets the passkey rule that needed it', async () => {
  vi.spyOn(TotpAuthenticator, 'generateSecret').mockReturnValue(secret);
  expect((await auth.getTotpUri({ userId: 1, password: oldPassword })).key).toBe(secret);
  expect(db.row().totpEnabled).toBe(false);
  const check = vi.spyOn(TotpAuthenticator, 'check').mockReturnValue(true);
  expect(await auth.setupTotp({ userId: 1, totpCode: '123456' })).toBe(true);
  expect(db.row().totpEnabled).toBe(true);
  check.mockRestore();
  expect(await auth.disableTotp({ userId: 1, password: oldPassword })).toBe(true);
  expect(db.row()).toMatchObject({ totpEnabled: false, totpSecret: null });
  expect((await keys())?.totpAfterPasskey).toBeUndefined();
});

it('adds a passkey, asks for a code after it and removes it again', async () => {
  const key = await enroll();
  expect((await keys())?.credentials[0]?.id).toBe(key.id);
  withTotp();
  expect(
    await passkeys.updatePolicy(browser(), { requireTotpAfterPasskey: true, password: oldPassword, totpCode: TotpAuthenticator.generate(secret) }),
  ).toEqual({ requireTotpAfterPasskey: true, totpEnabled: true });
  events.length = 0;
  expect(await passkeys.remove(browser(), { id: key.id, password: oldPassword, totpCode: TotpAuthenticator.generate(secret) })).toEqual({
    success: true,
  });
  expect((await keys())?.credentials).toEqual([]);
  expect(signedOutAfterSaving()).toBe(true);
});

it('refuses a passkey made for another address', async () => {
  const { options } = await passkeys.registrationOptions(browser(), { password: oldPassword, name: 'Fixture key' });
  const response = passkeyAuthenticator().register(options.challenge, origin, 'evil.example');
  await expect(passkeys.verifyRegistration(browser(), { response })).rejects.toMatchObject({ status: 400 });
  expect((await keys())?.credentials).toEqual([]);
});

it('gives a new account its passkey handle on first use', async () => {
  await store.change((state) => {
    delete state.users[1];
  });
  const { options } = await passkeys.registrationOptions(browser(), { password: oldPassword, name: 'Fixture key' });
  expect(options.user.id).toBe((await keys())?.handle);
});

it('resets the operator from the server: new password, no passkeys, no second step', async () => {
  await enroll();
  withTotp();
  await askForReset();
  events.length = 0;
  expect(await auth.changeOperatorPassword({ newPassword })).toEqual({ email: 'operator' });
  expect(await keys()).toBeUndefined();
  expect(db.row().totpEnabled).toBe(false);
  expect(await passwords.verify(newPassword, db.row().password)).toBe(true);
  await expect(fs.stat(request())).rejects.toMatchObject({ code: 'ENOENT' });
  expect(signedOutAfterSaving()).toBe(true);
});

it('keeps the reset request when saving fails, so it can be tried again', async () => {
  await askForReset();
  db.behavior.writeError = true;
  await expect(auth.changeOperatorPassword({ newPassword })).rejects.toThrow('Synthetic');
  expect(await keys()).toBeDefined();
  expect(events).not.toContain('sessions');
  db.behavior.writeError = false;
  expect(await auth.changeOperatorPassword({ newPassword })).toEqual({ email: 'operator' });
});

it('makes one first account when two people register at once', async () => {
  const users = mock<UserRepository>();
  let first: User | undefined;
  users.getFirstOperator.mockImplementation(async () => first);
  users.getUserByUsername.mockResolvedValue(undefined);
  users.createFirstOperator.mockImplementation(async (input) => {
    await new Promise((resolve) => setImmediate(resolve));
    first = { ...account, ...input };
    return first;
  });
  Object.assign(auth, { userRepository: users });
  const input = { username: 'home.user', password: 'synthetic-password' };
  const [one, two] = await Promise.allSettled([auth.register(input), auth.register(input)]);
  expect([one.status, two.status]).toEqual(['fulfilled', 'rejected']);
  expect(two).toMatchObject({ reason: { status: 403 } });
  expect(users.createFirstOperator).toHaveBeenCalledTimes(1);
});
