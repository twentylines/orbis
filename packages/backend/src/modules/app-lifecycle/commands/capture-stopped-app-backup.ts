import fs from 'node:fs/promises';
import type { ModuleRef } from '@nestjs/core';
import type { AppUrn } from '@runtipi/common/types';
import { ConfigurationService } from '@/core/config/configuration.service';
import { AppsRepository } from '../../apps/apps.repository';
import { BackupManager } from '../../backups/backup.manager';
import type { AppUpdateStage } from '../../docker/app-update-stage';
import type { AppJobContext } from '../services/app-job.service';

type Options = {
  snapshotReady?: () => Promise<void>;
  job?: AppJobContext;
  /** The update that this backup belongs to. It makes one only, however often it is cut off and continued. */
  stage?: Pick<AppUpdateStage, 'recordBackup' | 'readBackup'>;
  /** Whether the app has run since then, so that an earlier backup is out of date. */
  usedSince?: (time: number) => Promise<boolean>;
};

/** Caller must positively stop and hold the original deployment first. */
export async function captureStoppedAppBackup(moduleRef: ModuleRef, appUrn: AppUrn, { snapshotReady, job, stage, usedSince }: Options = {}) {
  const backups = moduleRef.get(BackupManager, { strict: false });
  const repository = moduleRef.get(AppsRepository, { strict: false });
  const config = moduleRef.get(ConfigurationService, { strict: false });
  const noted = await stage?.readBackup();
  const file = noted && (await backups.getBackupPath(appUrn, noted).catch(() => null));
  const made = !!file && !(await usedSince?.((await fs.stat(file)).mtimeMs));
  if (!made) await backups.backupApp(appUrn, snapshotReady, job, stage && ((filename) => stage.recordBackup(filename)));
  const app = await repository.getAppByUrn(appUrn);
  await backups.cleanupOldBackups(appUrn, app?.maxBackups ?? config.get('userSettings').maxBackups);
}
