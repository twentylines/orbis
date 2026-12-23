import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { SettingsBackupTransaction } from '../system-backups/settings-backup-transaction';
import { removeRetiredThemeFiles } from './retired-theme-files';
import { ThemeFrameworkInstallService } from './theme-framework-install.service';

let root: string;
const files = async () => (await fs.readdir(path.join(root, 'state'), { recursive: true })).map(String).sort();
beforeEach(async () => {
  await fs.mkdir(os.tmpdir(), { recursive: true });
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'orbis-retired-themes-'));
  for (const name of [
    'desktop/7.json',
    'theme-settings/7.json',
    'theme-packs/7/registry.json',
    'theme-packs/7/alpine/1.0.0/image',
    'theme-packs/7/.framework/registry.json',
    'theme-packs/8/tideline/1.1.0/image',
  ]) {
    const file = path.join(root, 'state', name);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, 'saved');
  }
});
afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(root, { recursive: true, force: true });
});

it('removes old theme packs and keeps framework themes and preferences', async () => {
  await removeRetiredThemeFiles(root);
  const kept = [
    'desktop',
    'desktop/7.json',
    'theme-packs',
    'theme-packs/7',
    'theme-packs/7/.framework',
    'theme-packs/7/.framework/registry.json',
    'theme-packs/8',
  ];
  expect(await files()).toEqual(kept);
  await removeRetiredThemeFiles(root);
  expect(await files()).toEqual(kept);
  await fs.rm(path.join(root, 'state'), { recursive: true });
  await expect(removeRetiredThemeFiles(root)).resolves.toBeUndefined();
});

it('never follows a link to somewhere else', async () => {
  const packs = path.join(root, 'state', 'theme-packs');
  await fs.rename(packs, path.join(root, 'elsewhere'));
  await fs.symlink(path.join(root, 'elsewhere'), packs);
  await removeRetiredThemeFiles(root);
  expect(await fs.readFile(path.join(root, 'elsewhere/8/tideline/1.1.0/image'), 'utf8')).toBe('saved');
});

it('leaves every file in place while a settings restore still needs them', async () => {
  const before = await files();
  vi.spyOn(SettingsBackupTransaction, 'active').mockResolvedValue({ state: { phase: 'recovery' } } as never);
  await removeRetiredThemeFiles(root);
  expect(await files()).toEqual(before);
});

it('never blocks or fails the start', async () => {
  vi.spyOn(SettingsBackupTransaction, 'active').mockRejectedValue(new Error('Unreadable journal'));
  const service = new ThemeFrameworkInstallService({ get: () => ({ dataDir: root }) } as never, {} as never);
  expect(service.onApplicationBootstrap()).toBeUndefined();
  await vi.waitFor(() => expect(SettingsBackupTransaction.active).toHaveBeenCalled());
});
