import fs from 'node:fs/promises';
import path from 'node:path';
import { Logger } from '@nestjs/common';
import { SettingsBackupTransaction } from './settings-backup-transaction';

/** The disk cannot take anything now. What is needed to finish is still there. */
const cannotWrite = (error: unknown) => ['ENOSPC', 'EDQUOT', 'EROFS', 'EIO'].includes((error as NodeJS.ErrnoException | null)?.code ?? '');

/** Taking a restore back needs the files as the restore left them, so nothing may change or clear them until then. */
export async function settingsRestoreWaits(dataDir: string) {
  const restore = await SettingsBackupTransaction.active(dataDir).catch(() => null);
  return restore !== null && !['preparing', 'complete', 'rolled-back'].includes(restore.state.phase);
}

/**
 * Takes back a settings restore that was cut short, before anything reads the settings.
 * If that is not possible, every settings file is still whole, so Orbis starts with what is there.
 */
export async function finishSettingsRestore(dataDir: string, time = 60_000) {
  const signal = AbortSignal.timeout(time);
  try {
    const restore = await SettingsBackupTransaction.active(dataDir);
    if (restore && !['complete', 'rolled-back'].includes(restore.state.phase)) await restore.rollback(signal);
  } catch (error) {
    if (cannotWrite(error) || signal.aborted) {
      // Settings show it as a restore that needs attention, and it can be rolled back there. Otherwise the next start goes on with it.
      const why = signal.aborted ? 'at the next start, because it took too long' : 'once the disk can be written again';
      new Logger('SettingsRestore').error(`An interrupted settings restore is taken back ${why}.`, error);
      return;
    }
    new Logger('SettingsRestore').error('An interrupted settings restore could not be taken back. The current settings were kept.', error);
    const store = path.join(dataDir, 'backups', 'settings-restores');
    await fs.rename(path.join(store, 'active.json'), path.join(store, `unfinished-${Date.now()}.json`)).catch(() => undefined);
  }
}
