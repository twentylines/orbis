import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Logger } from '@nestjs/common';
import { SettingsBackupTransaction } from './settings-backup-transaction';
import { finishSettingsRestore } from './settings-restore-startup';

let root: string;
const settings = () => path.join(root, 'state', 'settings.json');
const store = () => path.join(root, 'backups', 'settings-restores');

beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'settings-startup-')));
  await fs.mkdir(path.join(root, 'state'), { mode: 0o700 });
  await fs.writeFile(settings(), 'before', { mode: 0o600 });
  vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(root, { recursive: true, force: true });
});

async function interrupted() {
  const transaction = await SettingsBackupTransaction.reserve({
    dataDir: root,
    ownerId: 7,
    importId: randomUUID(),
    reviewId: randomUUID(),
    archiveSha256: 'a'.repeat(64),
  });
  await transaction.prepare([{ relative: 'settings.json', data: Buffer.from('after') }], new AbortController().signal);
  await transaction.applyFiles(new AbortController().signal);
  expect(await fs.readFile(settings(), 'utf8')).toBe('after');
}

it('puts the old settings back after an interrupted restore', async () => {
  await interrupted();
  await finishSettingsRestore(root);
  expect(await fs.readFile(settings(), 'utf8')).toBe('before');
  expect((await SettingsBackupTransaction.active(root))?.state.phase).toBe('rolled-back');
});

it('keeps newer settings and lets Orbis start when it cannot be taken back', async () => {
  await interrupted();
  await fs.writeFile(settings(), 'changed since');
  await finishSettingsRestore(root);
  expect(await fs.readFile(settings(), 'utf8')).toBe('changed since');
  expect(await SettingsBackupTransaction.active(root)).toBeNull();
});

it('sets a damaged note aside, and does nothing on a first start', async () => {
  await finishSettingsRestore(root);
  await expect(fs.stat(path.join(root, 'backups'))).rejects.toMatchObject({ code: 'ENOENT' });
  await fs.mkdir(store(), { recursive: true, mode: 0o700 });
  await fs.writeFile(path.join(store(), 'active.json'), 'damaged', { mode: 0o600 });
  await finishSettingsRestore(root);
  expect(await SettingsBackupTransaction.active(root)).toBeNull();
  const [kept] = await fs.readdir(store());
  expect(await fs.readFile(path.join(store(), String(kept)), 'utf8')).toBe('damaged');
});
