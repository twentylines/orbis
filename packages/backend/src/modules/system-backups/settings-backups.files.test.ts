import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { Request } from 'express';
import type { INestApplication } from '@nestjs/common';
import { defaultSettingsBackupSelection } from '@runtipi/common/schemas/settings-backup';
import { setResetRecoveryRequired } from '@/common/backup-maintenance';
import { SettingsBackupsService } from './settings-backups.service';
import { stabilizeDarwinFixtureCreation, stabilizeExistingDarwinFixtures } from './darwin-files.fixture';

let root: string;
let restore: () => void;
let service: SettingsBackupsService;
let app: INestApplication | undefined;
const actor = { userId: 7, sessionBinding: 'a'.repeat(64), securityBinding: 'b'.repeat(64) };
const auth = { operatorActionContext: vi.fn(), verifySensitiveAction: vi.fn() };
const source = { write: vi.fn() };
const config = { get: (key: string) => (key === 'directories' ? { dataDir: root } : key === 'userSettings' ? { timeZone: 'UTC' } : 'fixture') };
const credentials = { password: 'fixture private account proof' };
const passphrase = 'fixture private archive proof';
const req = {} as Request;
const digest = (data: Buffer) => createHash('sha256').update(data).digest('hex');
const build = () => new SettingsBackupsService(config as never, auth as never, source as never);
const create = () => service.create(7, req, credentials, defaultSettingsBackupSelection(), passphrase);
const directory = (id: string) => path.join(root, 'backups', 'settings-bundles', id);
const archive = (id: string) => path.join(directory(id), 'archive.orbis-settings');
async function terminal(id: string) {
  await vi.waitFor(async () => expect((await service.list()).jobs.find((job) => job.id === id)?.status).not.toMatch(/queued|running/), {
    timeout: 10_000,
  });
  return (await service.list()).jobs.find((job) => job.id === id);
}
async function readyBackup() {
  const accepted = await create();
  accepted.start();
  await terminal(accepted.job.id);
  return accepted.job.id;
}

beforeEach(async () => {
  if (!process.env.TMPDIR) throw new Error('Project-scoped TMPDIR required');
  root = await fs.realpath(await fs.mkdtemp(path.join(process.env.TMPDIR, 'settings-jobs-')));
  restore = stabilizeDarwinFixtureCreation(() => root);
  vi.resetAllMocks();
  auth.operatorActionContext.mockResolvedValue(actor);
  auth.verifySensitiveAction.mockResolvedValue({ operator: true });
  source.write.mockImplementation(async (options) => {
    const data = Buffer.from('opaque verified source fixture');
    options.progress({ stage: 'verifying', completedBytes: 0, totalBytes: null });
    await fs.writeFile(options.destination, data, { mode: 0o600, flag: 'wx' });
    return { bytes: data.length, sha256: digest(data) };
  });
  setResetRecoveryRequired(false);
  service = build();
});
afterEach(async () => {
  await app?.close();
  app = undefined;
  await service.onModuleDestroy();
  vi.restoreAllMocks();
  restore();
  await fs.rm(root, { recursive: true, force: true });
});

it('requires an unchanged live owner session for session download admission', async () => {
  const accepted = await create();
  accepted.start();
  await terminal(accepted.job.id);
  await expect(service.downloadInfo(accepted.job.id, 8, req)).rejects.toThrow();
  auth.operatorActionContext.mockRejectedValueOnce(new Error('Session revoked'));
  await expect(service.downloadSession(accepted.job.id, 7, req)).rejects.toThrow('Session revoked');
  auth.operatorActionContext.mockResolvedValueOnce(actor).mockResolvedValueOnce({ ...actor, securityBinding: 'c'.repeat(64) });
  await expect(service.downloadSession(accepted.job.id, 7, req)).rejects.toThrow();
  expect(auth.verifySensitiveAction).toHaveBeenCalledTimes(1);
});

it('uses a verified account password by default and rejects short defaults', async () => {
  await expect(service.create(7, req, { password: 'short' }, defaultSettingsBackupSelection())).rejects.toThrow('separate backup passphrase');
  const accepted = await service.create(7, req, credentials, defaultSettingsBackupSelection());
  accepted.start();
  await terminal(accepted.job.id);
  expect(source.write.mock.calls[0]?.[0].passphrase).toBe(credentials.password);
  const metadata = await fs.readFile(path.join(directory(accepted.job.id), 'job.json'), 'utf8');
  expect(metadata).not.toContain(credentials.password);
});

it('rejects linked or corrupt ready archives and prevents deletion during an admitted download', async () => {
  const accepted = await create();
  accepted.start();
  await terminal(accepted.job.id);
  const downloaded = await service.download(accepted.job.id, 7, req, credentials);
  await expect(service.remove(accepted.job.id, 7, req, credentials)).rejects.toThrow('download');
  downloaded.stream.destroy();
  await new Promise<void>((resolve) => downloaded.stream.once('close', resolve));
  const original = await fs.readFile(archive(accepted.job.id));
  await fs.writeFile(archive(accepted.job.id), Buffer.alloc(original.length), { mode: 0o600 });
  stabilizeExistingDarwinFixtures(root);
  await expect(service.download(accepted.job.id, 7, req, credentials)).rejects.toThrow();
  await fs.unlink(archive(accepted.job.id));
  const elsewhere = path.join(root, 'elsewhere');
  await fs.writeFile(elsewhere, original, { mode: 0o600 });
  await fs.symlink(elsewhere, archive(accepted.job.id));
  await expect(service.download(accepted.job.id, 7, req, credentials)).rejects.toThrow();
  expect(await fs.readFile(elsewhere)).toEqual(original);
});

it('lists the readable backups when one of them is damaged', async () => {
  const good = await readyBackup();
  const bad = '11111111-1111-4111-8111-111111111111';
  await fs.mkdir(directory(bad), { mode: 0o700 });
  await fs.writeFile(path.join(directory(bad), 'job.json'), '{', { mode: 0o600 });
  await fs.mkdir(path.join(root, 'backups', 'settings-bundles', 'lost+found'));
  await service.onModuleDestroy();
  service = build();
  expect((await service.list()).jobs.map((job) => job.id)).toEqual([good]);
});

it('shows a backup that was cut short and frees its place', async () => {
  const id = await readyBackup();
  const file = path.join(directory(id), 'job.json');
  await fs.writeFile(file, JSON.stringify({ ...JSON.parse(await fs.readFile(file, 'utf8')), status: 'running' }));
  await service.onModuleDestroy();
  service = build();
  expect((await service.list()).jobs[0]?.status).toBe('interrupted');
  await service.remove(id, 7, req, credentials);
  expect((await service.list()).jobs).toEqual([]);
});

it.each(['ready', 'failed'])('keeps what was left out with a %s backup', async (status) => {
  const write = source.write.getMockImplementation();
  source.write.mockImplementation(async (options) => {
    options.leftOut(['Themes are not in this backup.']);
    if (status === 'failed') throw new Error('Nothing else was chosen.');
    return write?.(options);
  });
  const id = await readyBackup();
  const saved = await fs.readFile(path.join(directory(id), 'job.json'), 'utf8');
  expect(JSON.parse(saved)).toMatchObject({ status, notes: ['Themes are not in this backup.'] });
  expect((await service.list()).jobs[0]?.notes).toEqual(['Themes are not in this backup.']);
});
