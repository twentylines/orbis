import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Database } from '@/core/database/database.module';
import type { LoggerService } from '@/core/logger/logger.service';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { RecoveryAccountsService } from './recovery-accounts.service';
import { UserRepository } from './user.repository';

let root: string;
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'orbis-recovery-accounts-'));
});
afterEach(() => fs.rm(root, { recursive: true, force: true }));

const account = { id: 2, username: 'owner', password: '$argon2id$one', operator: true, totpEnabled: false, totpSecret: 'secret', salt: 'salt' };

function fixture() {
  const rows = [account];
  const select = vi.fn(() => ({ from: () => ({ where: async () => structuredClone(rows) }) }));
  const tx = { execute: async () => undefined };
  const database = { select, transaction: (work: (value: typeof tx) => Promise<unknown>) => work(tx) };
  const users = new UserRepository(database as unknown as Database);
  const logger = { error: vi.fn() };
  const service = new RecoveryAccountsService(users, { get: () => ({ dataDir: root }) }, logger as unknown as LoggerService);
  const file = path.join(root, 'state/auth/recovery.json');
  return { rows, select, users, logger, service, file, read: async () => JSON.parse(await fs.readFile(file, 'utf8')) };
}

it('keeps the recovery copy private and in step with committed credentials', async () => {
  const { rows, users, service, file, read } = fixture();
  await service.onApplicationBootstrap();
  expect(await read()).toEqual({ version: 1, operators: [{ id: 2, password: '$argon2id$one', totp: null, passkeys: [], codeAfterPasskey: false }] });
  expect((await fs.stat(file)).mode & 0o777).toBe(0o600);
  const before = await fs.stat(file);
  await users.withCredentialTransaction(async () => undefined);
  expect((await fs.stat(file)).ino).toBe(before.ino);

  await users.withCredentialTransaction(async () => {
    rows[0] = { ...account, password: '$argon2id$two', totpEnabled: true };
  });
  expect((await read()).operators).toMatchObject([{ id: 2, password: '$argon2id$two', totp: { secret: 'secret', salt: 'salt' } }]);
  expect(await fs.readdir(path.dirname(file))).toEqual(['recovery.json']);
});

it('retires fallback credentials when a new owner signs up before the next startup', async () => {
  const { rows, users, service } = fixture();
  const reset = path.join(root, 'state/orbis-reset');
  const fallback = path.join(reset, 'earlier-accounts.json');
  await fs.mkdir(reset, { recursive: true });
  await fs.writeFile(fallback, 'earlier');
  rows.length = 0;
  await service.onApplicationBootstrap();
  expect(await fs.readFile(fallback, 'utf8')).toBe('earlier');
  await users.withCredentialTransaction(async () => rows.push(account));
  await expect(fs.stat(fallback)).rejects.toMatchObject({ code: 'ENOENT' });
});

it('leaves no stale password behind when the copy cannot be refreshed', async () => {
  const { select, users, service, file, logger } = fixture();
  await service.onApplicationBootstrap();
  select.mockImplementation(() => {
    throw new Error('database');
  });
  await expect(users.withCredentialTransaction(async () => 'changed')).resolves.toBe('changed');
  await expect(fs.stat(file)).rejects.toThrow('ENOENT');
  expect(logger.error).toHaveBeenCalled();
});

it('hands over passkeys as plain key parts and leaves out what changes at every sign-in', async () => {
  const { rows, users, service, file, read } = fixture();
  rows[0] = { ...account, totpEnabled: true };
  const x = Buffer.alloc(32, 1);
  const y = Buffer.alloc(32, 2);
  const cose = Buffer.concat([Buffer.from('a5010203262001215820', 'hex'), x, Buffer.from('225820', 'hex'), y]);
  const credential = {
    id: 'one',
    publicKey: cose.toString('base64url'),
    counter: 1,
    name: 'Phone',
    rpID: 'orbis.test',
    createdAt: 1,
    lastUsedAt: null as number | null,
    transports: ['internal'],
  };
  const store = async () => {
    const totpAfterPasskey = createHash('sha256').update('secret/salt').digest('hex');
    const state = { version: 1, users: { 2: { handle: 'handle', credentials: [credential], totpAfterPasskey } } };
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(path.join(path.dirname(file), 'passkeys.json'), JSON.stringify(state));
  };
  await store();
  await service.onApplicationBootstrap();
  const passkey = { id: 'one', host: 'orbis.test', kind: 'es256', x: x.toString('base64url'), y: y.toString('base64url') };
  expect((await read()).operators).toMatchObject([{ passkeys: [passkey], codeAfterPasskey: true }]);

  const before = await fs.stat(file);
  Object.assign(credential, { counter: 2, lastUsedAt: 5 });
  await store();
  await users.withCredentialTransaction(async () => undefined);
  expect((await fs.stat(file)).ino).toBe(before.ino);

  await fs.writeFile(path.join(path.dirname(file), 'passkeys.json'), '{');
  await service.save();
  expect((await read()).operators).toMatchObject([{ password: '$argon2id$one', passkeys: [] }]);
});
