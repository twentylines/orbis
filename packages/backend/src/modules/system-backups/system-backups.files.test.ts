import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { text } from 'node:stream/consumers';
import type { Request } from 'express';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ConfigurationService } from '@/core/config/configuration.service';
import type { HostUpdatesService } from '../host-updates/host-updates.service';
import { BackupImportsService } from './backup-imports.service';
import { BackupRestoresService } from './backup-restores.service';
import { HostBackups, type HostBackup, type HostRestore } from './host-backups';
import { SystemBackupsService } from './system-backups.service';

const actor = { userId: 1, sessionBinding: 'a'.repeat(64), securityBinding: 'b'.repeat(64) };
const request = {} as Request;
const credentials = { password: 'fixture account password' };
const summary = {
  created: 5,
  orbis: 'v0.9.15',
  runtipi: '4.13.0',
  architecture: 'amd64',
  media: false,
  apps: [{ urn: 'notes:store', running: true }],
  volumes: [],
};

let root: string;
let backups: HostBackup[];
let restore: HostRestore | null;
let answers: Record<string, (body: Record<string, unknown>) => Promise<unknown> | unknown>;
let asked: [string, Record<string, unknown>][];
let made: SystemBackupsService;
let brought: BackupImportsService;
let restores: BackupRestoresService;
const auth = { operatorActionContext: vi.fn(), verifySensitiveAction: vi.fn() };
const security = { read: vi.fn() };

const file = (id: string) => path.join(root, 'backups', 'orbis', id, 'backup.orbis');
const backup = (value: Partial<HostBackup>): HostBackup => ({
  id: randomUUID(),
  origin: 'made',
  owner: 1,
  state: 'ready',
  step: 'done',
  created: 1,
  changed: Date.now(),
  expires: null,
  done: 0,
  total: null,
  reason: null,
  label: null,
  local: false,
  notes: [],
  size: 6,
  review: null,
  ...value,
});
async function saved(value: Partial<HostBackup> = {}) {
  const added = backup(value);
  backups.push(added);
  await fs.mkdir(path.dirname(file(added.id)), { recursive: true });
  if (added.state === 'ready') await fs.writeFile(file(added.id), 'backup');
  return added;
}

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'system-backups-'));
  await fs.mkdir(path.join(root, 'backups', 'orbis'), { recursive: true });
  vi.resetAllMocks();
  auth.operatorActionContext.mockResolvedValue(actor);
  security.read.mockResolvedValue({ revision: 1, requireCaptureAuthentication: false, requireRestoreAuthentication: true });
  backups = [];
  restore = null;
  asked = [];
  const find = (id: unknown) => backups.find((item) => item.id === id) as HostBackup;
  answers = {
    '': ({ owner, label, password }) =>
      saved({ owner: owner as number, state: 'working', step: 'copy', label: (label as string) ?? null, local: password === undefined }),
    '/receive': ({ owner, from }) => saved({ origin: 'brought', state: 'waiting', step: 'upload', owner: owner as number, label: from as string }),
    '/received': ({ id }) => Object.assign(find(id), { step: 'received', size: 6 }),
    '/check': ({ id }) =>
      Object.assign(find(id), {
        state: 'ready',
        openUntil: Date.now() + 1000,
        review: { summary, files: 3, bytes: 200, seal: 'c'.repeat(64), refused: null },
      }),
    '/cancel': ({ id }) => Object.assign(find(id), { state: 'cancelled' }),
    '/remove': () => ({ removed: true }),
    '/restore': ({ id }) => {
      restore = {
        id: randomUUID(),
        backup: id as string,
        state: 'changing',
        step: 'open',
        percent: 50,
        reason: null,
        started: 1,
        changed: 2,
        early: true,
      };
      return restore;
    },
    '/restore/cancel': () => Object.assign(restore as HostRestore, { state: 'undone', reason: 'You cancelled it.' }),
  };
  const host = {
    backups: async (action: string, body?: Record<string, unknown>) => {
      if (!body) return structuredClone({ hours: 168, revision: 2, backups, restore });
      asked.push([action, body]);
      return structuredClone(await answers[action]?.(body));
    },
  };
  const config = { get: () => ({ dataDir: root }) } as unknown as ConfigurationService;
  const link = new HostBackups(host as unknown as HostUpdatesService, config);
  made = new SystemBackupsService(link, auth as never, config, security as never);
  brought = new BackupImportsService(link, auth as never);
  restores = new BackupRestoresService(link, auth as never, brought, config, security as never);
});

afterEach(async () => {
  vi.useRealTimers();
  await fs.rm(root, { recursive: true, force: true });
});

it('says which backups have no password', async () => {
  await saved({ local: true, label: 'Made in the terminal' });
  expect((await made.list()).jobs).toMatchObject([{ local: true, label: 'Made in the terminal' }]);
});

it('shows the real reason of a failed backup, and what a good one left out', async () => {
  await saved({ state: 'failed', reason: 'The disk is full.' });
  await saved({ notes: ['One file changed while it was copied.'] });
  await saved({ origin: 'brought' });
  const { jobs, retentionHours } = await made.list();
  expect(retentionHours).toBe(168);
  expect(jobs.map((job) => job.message)).toEqual(['The disk is full.', 'The backup is ready. One file changed while it was copied.']);
});

it('does not mix up made and brought backups, and refuses names that are not backups', async () => {
  const { id } = await saved({ origin: 'brought' });
  await expect(made.remove(id)).rejects.toMatchObject({ status: 404 });
  await expect(made.cancel('../../etc')).rejects.toMatchObject({ status: 404 });
  await expect(brought.remove(randomUUID())).rejects.toMatchObject({ status: 404 });
  expect(asked).toEqual([]);
});

it('receives a file, checks it and restores it', async () => {
  const { id } = await brought.create(1, credentials);
  await expect(brought.receive(id, Readable.from(['x']), '20')).rejects.toMatchObject({ status: 400 });
  const content = 'x'.repeat(60);
  await expect(brought.receive(id, Readable.from([content]), '61')).rejects.toThrow('did not finish');
  await expect(fs.stat(file(id))).rejects.toMatchObject({ code: 'ENOENT' });
  expect(await brought.receive(id, Readable.from([content]), '60')).toMatchObject({ status: 'uploaded' });
  expect(await fs.readFile(file(id), 'utf8')).toBe(content);
  await expect(brought.receive(id, Readable.from([content]), '60')).rejects.toMatchObject({ status: 409 });
  const checked = await brought.review(id, 'a long passphrase');
  expect(checked).toMatchObject({ status: 'reviewed', review: { appCount: 1, compatibility: { compatible: true } } });
  await expect(restores.start(id, 1, request, undefined, 'c'.repeat(64))).rejects.toMatchObject({ status: 403 });
  const { job } = await restores.start(id, 1, request, credentials, 'c'.repeat(64));
  expect(job).toMatchObject({ status: 'running', canCancel: true, percent: 50 });
  expect(asked.at(-1)).toEqual(['/restore', { id, seal: 'c'.repeat(64) }]);
  const cancelled = await restores.cancel(job?.id as string, 1, request, credentials);
  expect(cancelled.job).toMatchObject({
    status: 'rolled-back',
    message: 'The backup was not restored. You cancelled it. Everything is as it was before.',
  });
  await expect(restores.cancel(randomUUID(), 1, request, credentials)).rejects.toMatchObject({ status: 404 });
});

it('asks for the password again when the key of a checked backup is gone', async () => {
  await saved({ origin: 'brought', openUntil: null, review: { summary, files: 3, bytes: 200, seal: 'c'.repeat(64), refused: null } });
  expect((await brought.list()).jobs[0]).toMatchObject({ status: 'uploaded' });
});

it('stops an upload when it is cancelled', async () => {
  const { id } = await brought.create(1, credentials);
  const slow = new Readable({ read() {} });
  slow.push('x'.repeat(60));
  const receiving = expect(brought.receive(id, slow)).rejects.toMatchObject({ status: 400 });
  await vi.waitFor(async () => expect((await brought.list()).jobs[0]).toMatchObject({ status: 'uploading', completedBytes: 60 }));
  expect(await brought.cancel(id)).toMatchObject({ status: 'cancelled' });
  await receiving;
  await expect(fs.stat(file(id))).rejects.toMatchObject({ code: 'ENOENT' });
});

it('lets only the first of two uploads of the same backup write, and neither can end the other', async () => {
  const { id } = await brought.create(1, credentials);
  const slow = new Readable({ read() {} });
  slow.push('x'.repeat(60));
  const first = brought.receive(id, slow, '120');
  const gone = new AbortController();
  const second = brought.receive(id, Readable.from(['y'.repeat(120)]), '120', gone.signal);
  await expect(second).rejects.toMatchObject({ status: 409 });
  gone.abort();
  await vi.waitFor(async () => expect((await brought.list()).jobs[0]).toMatchObject({ status: 'uploading', completedBytes: 60 }));
  await expect(fs.stat(file(id))).rejects.toMatchObject({ code: 'ENOENT' });
  slow.push('x'.repeat(60));
  slow.push(null);
  expect(await first).toMatchObject({ status: 'uploaded' });
  expect(await fs.readFile(file(id), 'utf8')).toBe('x'.repeat(120));
  expect(await fs.readdir(path.dirname(file(id)))).toEqual(['backup.orbis']);
});

it('refuses another upload until the server has taken the file, and continues after one that was interrupted', async () => {
  const { id } = await brought.create(1, credentials);
  await fs.mkdir(path.dirname(file(id)), { recursive: true });
  await fs.writeFile(`${file(id)}.part`, 'left behind by an earlier process');
  const taken = Promise.withResolvers<void>();
  const received = answers['/received'];
  answers['/received'] = async (body) => {
    await taken.promise;
    return received?.(body);
  };
  const first = brought.receive(id, Readable.from(['x'.repeat(60)]), '60');
  await vi.waitFor(async () => expect(await fs.readFile(file(id), 'utf8')).toBe('x'.repeat(60)));
  await expect(brought.receive(id, Readable.from(['y'.repeat(60)]), '60')).rejects.toMatchObject({ status: 409 });
  taken.resolve();
  expect(await first).toMatchObject({ status: 'uploaded' });
  expect(await fs.readFile(file(id), 'utf8')).toBe('x'.repeat(60));
});

it('downloads a finished backup, and not one that is still being made', async () => {
  const { id } = await saved();
  const opened = await made.downloadForSession(id, 1, request);
  expect([opened.bytes, await text(opened.stream)]).toEqual([6, 'backup']);
  const working = await saved({ state: 'working' });
  await expect(made.downloadForSession(working.id, 1, request)).rejects.toMatchObject({ status: 409 });
});

it('gives an approved transfer one download and takes it back when it is revoked', async () => {
  const grant = await made.startTransferExport(1, credentials, 'a long passphrase', 'request-1', Date.now() + 60_000);
  const failed = expect(grant.ready).rejects.toThrow('expired');
  await grant.cancel();
  await failed;
  await expect(grant.open()).rejects.toThrow('expired');
  await expect(made.startTransferExport(1, credentials, 'a long passphrase', 'request-2', Date.now() - 1)).rejects.toMatchObject({ status: 400 });
});

it('uses the operator session and account proof to create an encrypted full backup', async () => {
  await expect(made.create(2, request, credentials, 'archive password')).rejects.toThrow();
  expect(asked).toEqual([]);
  const job = await made.create(1, request, credentials, 'archive password');
  expect(auth.verifySensitiveAction).toHaveBeenCalledWith(1, credentials.password, undefined);
  expect(asked).toEqual([['', { owner: 1, password: 'archive password' }]]);
  expect(job).toMatchObject({ status: 'running' });
  expect(JSON.stringify(job)).not.toContain('password');
});
