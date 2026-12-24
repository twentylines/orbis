import { expect, test } from 'bun:test';
import { restoreStatusSchema } from '@/modules/system-backups/contracts';
import { isRestoreStatus } from './restore-status-api';

const uuid = '3a8c6a76-2040-4962-be53-5e54730576e0';

test('isRestoreStatus matches restoreStatusSchema on good and bad samples', () => {
  const validJob = {
    id: uuid,
    status: 'running',
    stage: 'restoring',
    message: 'Applying backup',
    canCancel: true,
    updatedAt: 1700000000000,
    percent: 45,
  };
  const samples: unknown[] = [
    { job: null },
    { job: validJob },
    { job: { ...validJob, status: 'succeeded', local: true, percent: null } },
    { job: { ...validJob, status: 'rolled-back', percent: 0, extra: 'ignored' } },
    null,
    {},
    { job: undefined },
    { job: { ...validJob, id: 'not-a-uuid' } },
    { job: { ...validJob, status: 'failed' } },
    { job: { ...validJob, stage: 'x'.repeat(65) } },
    { job: { ...validJob, message: 'x'.repeat(1025) } },
    { job: { ...validJob, updatedAt: 0 } },
    { job: { ...validJob, updatedAt: Number.NaN } },
    { job: { ...validJob, local: false } },
    { job: { ...validJob, local: undefined } },
    { job: { ...validJob, percent: -1 } },
    { job: { ...validJob, percent: 101 } },
    { job: { ...validJob, percent: Number.NaN } },
  ];
  for (const sample of samples) {
    expect(isRestoreStatus(sample)).toBe(restoreStatusSchema.allows(sample));
  }
});
