import { checked, safeCount as count, sha256, uuidV4 as uuid } from '@/lib/checked';
import { type } from 'arktype';

const progress = { completedBytes: count, totalBytes: type(count).or('null') };
const base = { id: uuid, createdAt: 'number > 0', updatedAt: 'number > 0', message: 'string <= 1024', ...progress } as const;
export const exportJobSchema = type({
  ...base,
  status: "'running' | 'succeeded' | 'failed' | 'cancelled'",
  stage: "'preparing' | 'inventory' | 'quiescing' | 'database' | 'copying' | 'archiving' | 'encrypting' | 'resuming' | 'complete'",
  'expiresAt?': 'number > 0',
  'local?': 'true',
  'label?': 'string <= 200',
  'creationDownloadAvailable?': 'true',
});
export const reviewSchema = type({
  formatVersion: '1 | 2 | 3',
  'volumeCount?': 'number.integer >= 0 & number <= 1024',
  'mediaPolicy?': "'included' | 'preserve-destination'",
  createdAt: 'number > 0',
  orbisVersion: 'string <= 128',
  runtipiVersion: 'string <= 128',
  architecture: "'amd64' | 'arm64'",
  fileCount: count,
  appCount: count,
  expandedBytes: count,
  manifestSha256: sha256,
  databaseValidation: "'pending' | 'validated'",
  'databaseRecords?': count,
  'hostIdentityPolicy?': "'preserve-destination'",
  compatibility: {
    compatible: 'boolean',
    blockers: type("'runtipi-version' | 'newer-orbis' | 'unknown-orbis-version' | 'volume-restore-support'").array(),
    architectureChanged: 'boolean',
  },
}).narrow(
  (value) =>
    (value.formatVersion === 1 || value.mediaPolicy !== undefined) &&
    (value.formatVersion === 3 ? value.volumeCount !== undefined : value.volumeCount === undefined),
);
export const importJobSchema = type({
  ...base,
  status: "'awaiting-upload' | 'uploading' | 'uploaded' | 'reviewing' | 'reviewed' | 'preparing' | 'failed' | 'cancelled'",
  stage: "'upload' | 'opening' | 'inspecting' | 'database' | 'complete'",
  uploadedBytes: count,
  'local?': 'true',
  'review?': reviewSchema,
  'reviewExpiresAt?': 'number > 0',
});
export const restoreJobSchema = type({
  id: uuid,
  status: "'running' | 'succeeded' | 'rolled-back'",
  stage: 'string <= 64',
  message: 'string <= 1024',
  canCancel: 'boolean',
  updatedAt: 'number > 0',
  'local?': 'true',
  percent: type('number >= 0 & number <= 100').or('null'),
});
export const exportListSchema = type({
  available: 'boolean',
  retentionHours: count,
  jobs: exportJobSchema.array().atMostLength(32),
  'resetGeneration?': { id: uuid, createdAt: 'number.integer > 0' },
});
export const importListSchema = type({ available: 'boolean', retentionHours: count, jobs: importJobSchema.array().atMostLength(32) });
export const restoreStatusSchema = type({ job: restoreJobSchema.or('null') });
export type ExportJob = typeof exportJobSchema.infer;
export type ImportJob = typeof importJobSchema.infer;
export type RestoreJob = typeof restoreJobSchema.infer;
export type BackupReview = typeof reviewSchema.infer;
export type BackupSnapshot = {
  exports: typeof exportListSchema.infer;
  imports: typeof importListSchema.infer;
  restore: typeof restoreStatusSchema.infer;
};

export const parseBackupResponse = <T>(schema: (value: unknown) => T | type.errors, value: unknown) =>
  checked(schema, value, 'The server returned an unsupported backup response. Refresh Orbis and try again.');

export function progressPercent(completed: number, total: number | null, settled = false): number | undefined {
  if (settled) return 100;
  if (total === null || total <= 0 || !Number.isSafeInteger(total) || !Number.isSafeInteger(completed) || completed < 0) return undefined;
  return Math.min(99, Math.floor((completed / total) * 100));
}

export function canRestore(job: ImportJob, now: number): boolean {
  return Boolean(
    job.status === 'reviewed' &&
      job.review?.databaseValidation === 'validated' &&
      job.review.compatibility.compatible &&
      job.review.compatibility.blockers.length === 0 &&
      job.reviewExpiresAt &&
      job.reviewExpiresAt > now,
  );
}

export function formatBackupBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const power = Math.min(4, Math.floor(Math.log(bytes) / Math.log(1024)));
  return `${(bytes / 1024 ** power).toLocaleString(undefined, { maximumFractionDigits: 1 })} ${['B', 'KiB', 'MiB', 'GiB', 'TiB'][power]}`;
}

export const importRunning = (job: ImportJob) => ['uploading', 'reviewing', 'preparing'].includes(job.status);
export function backupPollingInterval(snapshot: BackupSnapshot | undefined, visible: boolean): number | false {
  if (!visible) return false;
  const active =
    snapshot?.exports.jobs.some((job) => job.status === 'running') ||
    snapshot?.imports.jobs.some(importRunning) ||
    (snapshot?.restore.job && !['succeeded', 'rolled-back'].includes(snapshot.restore.job.status));
  return active ? 2500 : 30_000;
}

export function savedBackupEligible(job: ExportJob, now = Date.now()) {
  return job.status === 'succeeded' && (job.expiresAt ?? job.createdAt + 24 * 60 * 60_000) > now;
}
