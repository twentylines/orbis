import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Request } from 'express';
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from 'vitest';
import { Logger } from '@nestjs/common';
import {
  backupMaintenanceActive,
  enterBackupMutation,
  resetOperationActive,
  resetRecoveryHeld,
  setResetOperationActive,
  setResetRecoveryRequired,
} from '@/common/backup-maintenance';
import { app, appStore, link, orbisResetReceipt, user } from '@/core/database/drizzle/schema';
import { DEFAULT_DESKTOP_PREFERENCES, DesktopPreferencesService } from '../desktop-preferences/desktop-preferences.service';
import { sentinelFixture } from './recovery-session.fixture';
import { ResetState, resetActionBinding, type ResetJournal } from './reset-state';
import { ResetService } from './reset.service';

vi.mock('@/common/restoration-status', () => ({ notifyClientStatusChanged: vi.fn(), notifyResetStarted: vi.fn() }));

const actor = { userId: 7, sessionBinding: 'a'.repeat(64), securityBinding: 'b'.repeat(64) };
const apps = [{ id: 3, urn: 'notes:store' }];
const phrases = { keep: 'RESET ORBIS', remove: 'REMOVE ACCOUNTS', erase: 'ERASE DATA' };
const request = {} as Request;
const body = (scope: keyof typeof phrases = 'keep') => ({
  accounts: scope === 'keep' ? 'keep' : 'remove',
  ...(scope === 'erase' ? { eraseApps: true } : {}),
  confirmation: phrases[scope],
  method: 'password',
  password: 'fixture password',
});

let root: string;
let records: { id: number; password: string; totpEnabled: boolean; hasSeenWelcome: boolean; locale: string }[];
let receipts: { id: string }[];
let mutations: unknown[];
let service: ResetService;
const auth = { operatorActionContext: vi.fn(), verifySensitiveAction: vi.fn() };
const keys = { change: vi.fn() };
const sessions = { destroyAllSessionsByUserId: vi.fn() };
const automatic = { resetOrbisPreferences: vi.fn() };
const lifecycle = { resetInventory: vi.fn(), eraseResetApps: vi.fn() };
const assistant = { forget: vi.fn() };
const passkeys = { verifySensitive: vi.fn(), sensitiveOptions: vi.fn() };
const transaction = vi.fn();

async function file(relative: string, content = 'unchanged') {
  const target = path.join(root, relative);
  await fs.mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
  await fs.writeFile(target, content, { mode: 0o600 });
  return target;
}
const phase = async () => (await new ResetState(root).read())?.phase;
async function complete() {
  await vi.waitFor(async () => {
    expect(await phase()).toBe('complete');
    expect(backupMaintenanceActive()).toBe(false);
  });
}
const unpair = vi.fn();
function build(
  users: { getFirstOperator: () => Promise<unknown>; onCredentialsCommitted?: () => Promise<void> } = { getFirstOperator: async () => records[0] },
) {
  const cluster = { unpair, transaction: vi.fn(async (change) => change({ id: 'paired-host' })) };
  const sync = { transaction: vi.fn(async (_id, change) => change({ revision: 1, receiving: { revision: 1 }, plans: [], receipts: {} })) };
  const config = { get: () => ({ dataDir: root }), setUserSettings: vi.fn() };
  const db = {
    select: () => ({ from: (table: unknown) => (table === user ? Promise.resolve(records) : { where: async () => receipts }) }),
    transaction,
  };
  return new ResetService(
    ...([config, db, auth, passkeys, keys, sessions, cluster, sync, automatic, lifecycle, users, assistant] as unknown as ConstructorParameters<
      typeof ResetService
    >),
  );
}

beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'orbis-reset-')));
  await fs.mkdir(path.join(root, 'state'), { mode: 0o700 });
  vi.resetAllMocks();
  vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  records = [{ id: 7, password: 'existing-hash', totpEnabled: true, hasSeenWelcome: true, locale: 'fr' }];
  receipts = [];
  mutations = [];
  auth.operatorActionContext.mockResolvedValue(actor);
  keys.change.mockImplementation(async (change) => change({ users: { 7: {} } }));
  lifecycle.resetInventory.mockResolvedValue(apps);
  passkeys.verifySensitive.mockRejectedValue(new Error('Invalid passkey proof'));
  const tx = {
    execute: vi.fn(),
    delete: (table: unknown) => ({
      where: async () => {
        mutations.push(table);
        if (table === user) records = [];
      },
    }),
    update: (table: unknown) => ({
      set: (values: object) => ({
        where: async () => {
          mutations.push(table);
          records = records.map((record) => ({ ...record, ...values }));
        },
      }),
    }),
    insert: (table: unknown) => ({
      values: (value: { id: string }) => ({
        onConflictDoNothing: async () => {
          mutations.push(table);
          receipts.push(value);
        },
      }),
    }),
  };
  transaction.mockImplementation(async (work) => work(tx));
  service = build();
});

afterEach(async () => {
  vi.restoreAllMocks();
  setResetRecoveryRequired(false);
  setResetOperationActive(false);
  await fs.rm(root, { recursive: true, force: true });
});

it('keeps account security, installed app data, app configs and host trust, and leaves the cluster, while resetting user preferences', async () => {
  const preserved = [
    'state/adoption-audit/receipt.json',
    'app-data/store/app/data',
    'apps/store/app/docker-compose.yml',
    'state/cluster.json',
    'state/host-authority/receipt.json',
    'state/desktop/99.json',
    'state/widgets/places/99.json',
    'state/widgets/own/clock.json',
    'backups/archive/retained.orbis',
    'backups/time-machine/retained-point/backup.orbis',
    'backups/keyring.json',
  ];
  for (const name of preserved) await file(name);
  await fs.chmod(await file('.orbis-onboarding-origin.json', 'fixture adoption-origin'), 0o644);
  const erased = [
    'theme-settings/7.json',
    'desktop-extras/7.json',
    'onboarding/7.json',
    'wallpapers/7.image',
    'wallpapers/7.image.saved',
    'widgets/places/7.json',
    'theme-packs/7/registry.json',
    'theme-packs/7/alpine/1.0.0/image',
    'theme-packs/7/.framework/registry.json',
    'themes/installed.json',
    'themes/sign-in.json',
    'themes/accounts/7.json',
  ];
  for (const name of erased) await file(`state/${name}`, 'old preference');
  await file(
    'state/desktop/7.json',
    JSON.stringify({
      ...DEFAULT_DESKTOP_PREFERENCES,
      mode: 'light',
      workspace: { ...DEFAULT_DESKTOP_PREFERENCES.workspace, pinnedApps: ['jellyfin:fixture'] },
      appearance: { ...DEFAULT_DESKTOP_PREFERENCES.appearance, dockPins: ['jellyfin:fixture'] },
    }),
  );
  const preferences = new DesktopPreferencesService({ get: () => ({ dataDir: root }) } as never);
  expect(await preferences.read(7)).toMatchObject({
    mode: 'light',
    workspace: { pinnedApps: ['jellyfin:fixture'] },
    appearance: { dockPins: ['jellyfin:fixture'] },
  });
  const accepted = await service.accept(request, body());
  expect(backupMaintenanceActive()).toBe(true);
  expect(mutations).toEqual([]);
  accepted.start();
  accepted.start();
  await complete();
  expect(unpair).toHaveBeenCalledOnce();
  expect(records[0]).toMatchObject({ password: 'existing-hash', totpEnabled: true, hasSeenWelcome: false, locale: 'en' });
  expect(sessions.destroyAllSessionsByUserId).not.toHaveBeenCalled();
  expect(keys.change).not.toHaveBeenCalled();
  for (const name of preserved) expect(await fs.readFile(path.join(root, name), 'utf8')).toBe('unchanged');
  expect(mutations).toEqual([link, user, orbisResetReceipt]);
  expect(mutations).not.toContain(app);
  expect(mutations).not.toContain(appStore);
  for (const name of ['desktop/7.json', ...erased.filter((name) => !name.startsWith('onboarding'))])
    await expect(fs.stat(path.join(root, 'state', name))).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await preferences.onboarding(7)).toEqual({ complete: false, generation: accepted.job.id });
  expect(await preferences.read(7)).toMatchObject({
    serverName: 'Server',
    preset: 'frost',
    mode: 'dark',
    workspace: { pinnedApps: [] },
    appearance: { dockPins: [] },
  });
  await expect(fs.stat(path.join(root, '.orbis-onboarding-origin.json'))).rejects.toMatchObject({ code: 'ENOENT' });
  expect(backupMaintenanceActive()).toBe(false);
});

it('removes the accounts, their sign-ins and their passkeys, and leaves apps alone', async () => {
  const widget = await file('state/widgets/own/clock.json');
  const conversation = await file('state/assistant/one.json');
  assistant.forget.mockImplementation(async () => expect(await fs.readFile(conversation, 'utf8')).toBe('unchanged'));
  (await service.accept(request, body('remove'))).start();
  await complete();
  expect(assistant.forget).toHaveBeenCalledOnce();
  await expect(fs.stat(conversation)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(records).toEqual([]);
  expect(sessions.destroyAllSessionsByUserId).toHaveBeenCalledWith(7);
  expect(keys.change).toHaveBeenCalledOnce();
  await expect(fs.stat(widget)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(lifecycle.eraseResetApps).not.toHaveBeenCalled();
});

it('erases apps before accounts, only when that was confirmed', async () => {
  lifecycle.eraseResetApps.mockImplementation(async () => {
    expect(records).toHaveLength(1);
  });
  await expect(service.accept(request, { ...body('erase'), confirmation: phrases.remove })).rejects.toThrow();
  await expect(service.accept(request, { ...body('erase'), accounts: 'keep' })).rejects.toThrow();
  (await service.accept(request, body('erase'))).start();
  await complete();
  expect(lifecycle.eraseResetApps).toHaveBeenCalledWith(apps);
  expect(records).toEqual([]);
});

it.each([
  ['an unknown choice', { ...body(), accounts: 'other' }],
  ['no confirmation', { ...body(), confirmation: '' }],
  ['an extra field', { ...body(), users: [1] }],
  ['no password', { ...body(), password: '' }],
  ['a passkey that is not valid', { accounts: 'keep', confirmation: phrases.keep, method: 'passkey', challengeId: 'x', response: {} }],
  [
    'a Sentinel unlock for removing accounts',
    { accounts: 'remove', confirmation: phrases.remove, method: 'sentinel', recoveryToken: 'a'.repeat(64) },
  ],
])('changes nothing for %s', async (_, input) => {
  await expect(service.accept(request, input)).rejects.toThrow();
  expect(await phase()).toBeUndefined();
  expect(backupMaintenanceActive()).toBe(false);
});

it('accepts the confirmation in any case, but not after the sign-in changed', async () => {
  auth.operatorActionContext.mockResolvedValueOnce(actor).mockResolvedValueOnce({ ...actor, securityBinding: 'c'.repeat(64) });
  await expect(service.accept(request, body())).rejects.toThrow('sign-in changed');
  (await service.accept(request, { ...body(), confirmation: '  reset orbis ' })).start();
  await complete();
});

it('works from Sentinel with its own unlock', async () => {
  const sentinel = await sentinelFixture();
  onTestFinished(sentinel.close);
  const input = { method: 'sentinel', recoveryToken: sentinel.recoveryToken, accounts: 'keep', confirmation: phrases.keep };
  await expect(service.accept(request, { ...input, recoveryToken: 'b'.repeat(64) })).rejects.toMatchObject({ status: 401 });
  (await service.accept(request, input)).start();
  await complete();
  expect(auth.verifySensitiveAction).not.toHaveBeenCalled();
});

it('runs one reset at a time', async () => {
  const accepted = await service.accept(request, body());
  expect(resetOperationActive()).toBe(true);
  await expect(service.accept(request, body())).rejects.toMatchObject({ status: 409 });
  accepted.start();
  await complete();
});

it('waits for a running change before it starts', async () => {
  const release = enterBackupMutation();
  let accepted = false;
  const started = service.accept(request, body()).then((value) => {
    accepted = true;
    return value;
  });
  await vi.waitFor(() => expect(backupMaintenanceActive()).toBe(true));
  expect(accepted).toBe(false);
  release?.();
  (await started).start();
  await complete();
});

it('finishes after a failure at the next start, and does not delete accounts twice', async () => {
  automatic.resetOrbisPreferences.mockRejectedValueOnce(new Error('Synthetic failure'));
  (await service.accept(request, body('remove'))).start();
  await vi.waitFor(async () => expect(await phase()).toBe('recovery'));
  await vi.waitFor(() => expect(resetOperationActive()).toBe(false));
  expect(resetRecoveryHeld()).toBe(true);
  expect(records).toHaveLength(1);
  setResetRecoveryRequired(false);
  await build().resumePending();
  expect(await phase()).toBe('complete');
  expect(records).toEqual([]);
  expect(resetRecoveryHeld()).toBe(false);
  await build().resumePending();
  expect(transaction).toHaveBeenCalledTimes(1);
});

it('keeps Sentinel open across a failed final write until setup can take over after restart', async () => {
  const earlier = path.join(root, 'state/orbis-reset/earlier-accounts.json');
  const owner = JSON.stringify({ version: 1, operators: [{ id: 7, password: 'owner' }] });
  const current = await file('state/auth/recovery.json', owner);
  const empty = JSON.stringify({ version: 1, operators: [] });
  const save = ResetState.prototype.save;
  const failure = vi.spyOn(ResetState.prototype, 'save').mockImplementation(async function (this: ResetState, value) {
    if (value.phase === 'complete') throw new Error('disk full');
    await save.call(this, value);
  });
  const running = build({ getFirstOperator: async () => records[0], onCredentialsCommitted: async () => fs.writeFile(current, empty) });
  await running.afterListen();
  (await running.accept(request, body('remove'))).start();
  await vi.waitFor(async () => expect(await phase()).toBe('recovery'));
  expect(resetRecoveryHeld()).toBe(true);
  expect(await fs.readFile(current, 'utf8')).toBe(empty);
  expect(await fs.readFile(earlier, 'utf8')).toBe(owner);
  failure.mockRestore();
  const next = build();
  await next.resumePending();
  expect(await phase()).toBe('complete');
  expect(await fs.readFile(earlier, 'utf8')).toBe(owner);
  await build({
    getFirstOperator: async () => {
      throw new Error('database down');
    },
  }).afterListen();
  expect(await fs.readFile(earlier, 'utf8')).toBe(owner);
  await next.afterListen();
  await expect(fs.stat(earlier)).rejects.toMatchObject({ code: 'ENOENT' });
  expect(transaction).toHaveBeenCalledTimes(1);
});

it('only writes the result down when the database had already finished', async () => {
  const journal: ResetJournal = { version: 1, id: randomUUID(), accounts: 'remove', users: [7], phase: 'accounts', createdAt: Date.now() };
  await new ResetState(root).save(journal);
  receipts.push({ id: journal.id });
  await service.resumePending();
  expect(await phase()).toBe('complete');
  expect(transaction).not.toHaveBeenCalled();
  expect(sessions.destroyAllSessionsByUserId).not.toHaveBeenCalled();
});

it.each(['{', JSON.stringify({ version: 9 })])('starts normally when the note about a reset is unreadable', async (content) => {
  await file('state/orbis-reset/active.json', content);
  await service.resumePending();
  expect(backupMaintenanceActive()).toBe(false);
  expect(transaction).not.toHaveBeenCalled();
});

it('ties a passkey answer to the exact choice', async () => {
  await service.options(request, { accounts: 'remove', eraseApps: true });
  expect(passkeys.sensitiveOptions).toHaveBeenCalledWith(request, resetActionBinding('remove', true));
  expect(new Set([resetActionBinding('keep'), resetActionBinding('remove'), resetActionBinding('remove', true)]).size).toBe(3);
});
