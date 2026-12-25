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

it.each(['lake', null])('takes everything else back when Sentinel reset the look after it was changed to %s', async (after) => {
  const looks = ['themes/accounts/7.json', 'themes/sign-in.json'];
  const place = (name: string) => path.join(root, 'state', name);
  await fs.mkdir(place('themes/accounts'), { recursive: true, mode: 0o700 });
  await fs.chmod(place('themes'), 0o700);
  for (const name of looks) await fs.writeFile(place(name), '{"theme":"hills"}', { mode: 0o600 });
  const { signal } = new AbortController();
  const identity = { importId: randomUUID(), reviewId: randomUUID(), archiveSha256: 'a'.repeat(64) };
  const transaction = await SettingsBackupTransaction.reserve({ dataDir: root, ownerId: 7, ...identity });
  await transaction.prepare(
    [
      { relative: 'settings.json', data: Buffer.from('after') },
      ...looks.map((relative) => ({ relative, data: Buffer.from(JSON.stringify({ theme: after })) })),
    ],
    signal,
  );
  await transaction.applyFiles(signal);
  for (const name of looks) await fs.rm(place(name));
  await finishSettingsRestore(root);
  expect((await SettingsBackupTransaction.active(root))?.state.phase).toBe('rolled-back');
  expect(await fs.readFile(settings(), 'utf8')).toBe('before');
  expect(await fs.readdir(place('themes/accounts'))).toEqual([]);
});

it('keeps an interrupted restore while the disk is full, and takes it back at a later start', async () => {
  await interrupted();
  const { open } = fs;
  const full = vi.spyOn(fs, 'open').mockImplementation(async (...values) => {
    if (values[1] === 'wx') throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC', errno: -28 });
    return open(...values);
  });
  await finishSettingsRestore(root);
  expect((await SettingsBackupTransaction.active(root))?.state.phase).toBe('applying');
  full.mockRestore();
  await finishSettingsRestore(root);
  expect(await fs.readFile(settings(), 'utf8')).toBe('before');
  expect((await SettingsBackupTransaction.active(root))?.state.phase).toBe('rolled-back');
});

it('goes on at a later start when taking a restore back takes too long', async () => {
  await interrupted();
  vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(AbortSignal.abort());
  await finishSettingsRestore(root);
  expect((await SettingsBackupTransaction.active(root))?.state.phase).toBe('recovery');
  await finishSettingsRestore(root);
  expect(await fs.readFile(settings(), 'utf8')).toBe('before');
  expect((await SettingsBackupTransaction.active(root))?.state.phase).toBe('rolled-back');
});

it.each(['prepared', 'applied'])('keeps a look that Sentinel resets before a restore is %s', async (step) => {
  const look = path.join(root, 'state/themes/sign-in.json');
  await fs.mkdir(path.dirname(look), { mode: 0o700 });
  await fs.writeFile(look, '{"theme":"hills"}', { mode: 0o600 });
  const { signal } = new AbortController();
  const identity = { importId: randomUUID(), reviewId: randomUUID(), archiveSha256: 'a'.repeat(64) };
  const transaction = await SettingsBackupTransaction.reserve({ dataDir: root, ownerId: 7, ...identity });
  const files = [
    { relative: 'themes/sign-in.json', data: Buffer.from('{"theme":"lake"}') },
    { relative: 'settings.json', data: Buffer.from('after') },
  ];
  if (step === 'prepared') await fs.rm(look);
  await transaction.prepare(files, signal);
  if (step === 'applied') await fs.rm(look);
  await transaction.applyFiles(signal);
  await transaction.complete();
  expect(await fs.readFile(settings(), 'utf8')).toBe('after');
  await expect(fs.stat(look)).rejects.toMatchObject({ code: 'ENOENT' });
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
