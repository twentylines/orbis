import { isMissing } from '@/common/read-private-file';
import fs from 'node:fs/promises';
import path from 'node:path';
import { SettingsBackupTransaction } from '../system-backups/settings-backup-transaction';

/** Removes what the retired theme packs stored. What the framework before this one kept stays, because an update that goes back needs it. */
export async function removeRetiredThemeFiles(dataDir: string) {
  const restore = await SettingsBackupTransaction.active(dataDir);
  // Undoing an interrupted settings restore compares these files with its journal.
  if (restore && !['complete', 'rolled-back'].includes(restore.state.phase)) return;
  const state = path.join(dataDir, 'state');
  await fs.rm(path.join(state, 'theme-settings'), { recursive: true, force: true });
  const packs = path.join(state, 'theme-packs');
  if ((await fs.lstat(packs).catch(() => null))?.isSymbolicLink()) return;
  const accounts = await fs.readdir(packs, { withFileTypes: true }).catch((error) => {
    if (isMissing(error)) return [];
    throw error;
  });
  for (const account of accounts) {
    if (!account.isDirectory() || !/^[1-9]\d*$/.test(account.name)) continue;
    const directory = path.join(packs, account.name);
    for (const name of await fs.readdir(directory))
      if (name !== '.framework') await fs.rm(path.join(directory, name), { recursive: true, force: true });
  }
}
