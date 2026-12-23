import { createAppUrn } from '@/common/helpers/app-helpers';
import { ConfigurationService } from '@/core/config/configuration.service';
import { AsyncMutex } from '@/utils/mutex/async-mutex';
import { APP_ASYNC_MUTEX } from '@/utils/mutex/mutex.module';
import { Inject, Injectable } from '@nestjs/common';
import type { InstallRecoveryReview } from '@runtipi/common/schemas/install-recovery-review';
import type { AppUrn } from '@runtipi/common/types';
import { AppsRepository } from '../../apps/apps.repository';
import { hasInstallRequestHold, readInstallHold, reopenSpentInstallRequest } from '../install-request-receipt';

// A stopped install may still own a spent receipt. Keep it until the
// guarded uninstall succeeds. A pending or replaced reservation must block.
export async function resetInstallReceipt(dataDir: string, urn: AppUrn, app: { id: number; createdAt: number; version: number; status: string }) {
  if (!(await hasInstallRequestHold(dataDir, urn))) return;
  const held = await readInstallHold(dataDir, urn);
  if (held?.phase !== 'spent' || app.status !== 'stopped') throw new Error('Install still pending.');
  const receipt = await reopenSpentInstallRequest(dataDir, urn, held.requestId);
  const row = receipt?.reservation;
  if (!row || row.preserveExisting || row.id !== app.id || row.createdAt !== app.createdAt || row.version !== app.version)
    throw new Error('Install reservation changed.');
  await held.verify();
  return receipt;
}

@Injectable()
export class InstallRecoveryReviewService {
  constructor(
    private readonly config: ConfigurationService,
    private readonly apps: AppsRepository,
    @Inject(APP_ASYNC_MUTEX) private readonly mutex: AsyncMutex,
  ) {}

  async review(appUrn: AppUrn): Promise<InstallRecoveryReview> {
    const sampled = () => ({ appUrn, sampledAt: new Date().toISOString() });
    const dataDir = this.config.get('directories').dataDir;
    try {
      if (this.mutex.resourceLocks.has(appUrn)) {
        const held = await hasInstallRequestHold(dataDir, appUrn);
        return { ...sampled(), state: held ? 'busy' : 'clear', hold: null };
      }
      const release = await this.mutex.acquire(appUrn);
      try {
        const receipt = await readInstallHold(dataDir, appUrn);
        if (!receipt) return { ...sampled(), state: 'clear', hold: null };
        let reservation: NonNullable<InstallRecoveryReview['hold']>['reservation'] = 'unconfirmed';
        if (receipt.row) {
          const app = await this.apps.getAppByUrn(appUrn);
          if (!app) reservation = 'missing';
          else if (
            app.id === receipt.row.id &&
            app.createdAt === receipt.row.createdAt &&
            app.version === receipt.row.version &&
            createAppUrn(app.appName, app.appStoreSlug) === appUrn
          ) {
            reservation = 'matches';
          } else reservation = 'changed';
        }
        await receipt.verify();
        return { ...sampled(), state: 'held', hold: { requestId: receipt.requestId, phase: receipt.phase, reservation } };
      } finally {
        release();
      }
    } catch {
      return { ...sampled(), state: 'unverified', hold: null };
    }
  }
}
