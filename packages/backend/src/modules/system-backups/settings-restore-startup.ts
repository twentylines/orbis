import fs from 'node:fs/promises';
import path from 'node:path';
import { Logger } from '@nestjs/common';
import { SettingsBackupTransaction } from './settings-backup-transaction';

/** The disk cannot take anything now. What is needed to finish is still there. */
const cannotWrite = (error: unknown) => ['ENOSPC', 'EDQUOT', 'EROFS', 'EIO'].includes((error as NodeJS.ErrnoException | null)?.code ?? '');

/**
 * Takes back a settings restore that was cut short, before anything reads the settings.
 * If that is not possible, every settings file is still whole, so Orbis starts with what is there.
 */
export async function finishSettingsRestore(dataDir: string) {
  try {
    const restore = await SettingsBackupTransaction.active(dataDir);
    if (restore && !['complete', 'rolled-back'].includes(restore.state.phase)) await restore.rollback(AbortSignal.timeout(60_000));
  } catch (error) {
    if (cannotWrite(error)) {
      // Settings show it as a restore that needs attention, and it can be rolled back there once the disk has space again.
      new Logger('SettingsRestore').error('An interrupted settings restore is taken back once the disk can be written again.', error);
      return;
    }
    new Logger('SettingsRestore').error('An interrupted settings restore could not be taken back. The current settings were kept.', error);
    const store = path.join(dataDir, 'backups', 'settings-restores');
    await fs.rename(path.join(store, 'active.json'), path.join(store, `unfinished-${Date.now()}.json`)).catch(() => undefined);
  }
}
