import { type } from 'arktype';

const id = type('string').narrow((value) => /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value));
const uniqueIds = id
  .array()
  .atMostLength(16)
  .narrow((values) => new Set(values).size === values.length);

export const settingsBackupSelectionSchema = type({
  version: '1',
  settings: 'boolean',
  dashboard: 'boolean',
  wallpapers: 'boolean',
  themes: 'boolean',
  timeMachine: uniqueIds,
})
  .onUndeclaredKey('reject')
  .narrow((value) => value.settings || value.dashboard || value.wallpapers || value.themes || value.timeMachine.length > 0);

export type SettingsBackupSelection = typeof settingsBackupSelectionSchema.infer;
export const defaultSettingsBackupSelection = (): SettingsBackupSelection => ({
  version: 1,
  settings: true,
  dashboard: true,
  wallpapers: true,
  themes: true,
  timeMachine: [],
});

export const settingsBackupRestoreSelectionSchema = type({
  version: '1',
  reviewId: id,
  archiveSha256: type('string').narrow((value) => /^[a-f0-9]{64}$/.test(value)),
  contents: settingsBackupSelectionSchema,
}).onUndeclaredKey('reject');
const size = type('0 <= number.integer <= 2200101191680');
export const settingsBackupJobSchema = type({
  version: '1',
  id,
  createdAt: '0 < number.integer <= 9007199254740991',
  status: type.enumerated('queued', 'running', 'ready', 'failed', 'cancelled', 'interrupted'),
  stage: type.enumerated('preparing', 'encrypting', 'captures', 'packaging', 'verifying', 'complete'),
  completedBytes: size,
  totalBytes: size.or('null'),
  bytes: size,
  sha256: type('string')
    .narrow((value) => /^[a-f0-9]{64}$/.test(value))
    .or('null'),
  selection: settingsBackupSelectionSchema,
  /** What could not be put into the backup, in words for the person who asked for it. */
  'notes?': type('string <= 400').array().atMostLength(30),
})
  .onDeepUndeclaredKey('reject')
  .narrow(
    (job) =>
      (job.totalBytes === null || job.completedBytes <= job.totalBytes) &&
      (job.status !== 'ready' ||
        (job.stage === 'complete' && job.bytes > 0 && job.sha256 !== null && job.completedBytes === job.bytes && job.totalBytes === job.bytes)),
  );
export type SettingsBackupJob = typeof settingsBackupJobSchema.infer;

/** A restore request can narrow the verified contents; it cannot add absent sections or captures. */
export function settingsBackupSelectionContained(available: SettingsBackupSelection, requested: SettingsBackupSelection) {
  if (!settingsBackupSelectionSchema.allows(available) || !settingsBackupSelectionSchema.allows(requested)) return false;
  return (
    (['settings', 'dashboard', 'wallpapers', 'themes'] as const).every((key) => !requested[key] || available[key]) &&
    requested.timeMachine.every((point) => available.timeMachine.includes(point))
  );
}
