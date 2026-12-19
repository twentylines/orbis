export const updateIssues = {
  'mount-table-changed': 'Storage mounts changed during the network proxy check.',
  'snapshot-source-read-failed': 'Orbis couldn’t read all the files needed for the backup.',
  'snapshot-copy-failed': 'Orbis couldn’t finish copying the backup.',
  'snapshot-source-changed': 'Installation files changed while Orbis was backing them up.',
  'snapshot-copy-mismatch': 'The backup didn’t match the original installation.',
  'snapshot-seal-failed': 'Orbis couldn’t save the backup verification record.',
  'source-bootstrap-preservation-unsupported': 'Orbis couldn’t preserve the current network and security settings for restart.',
  'controller-preservation-unsupported': 'The installed updater can’t safely switch to this version.',
  'permission-denied': 'The host denied access to a required resource.',
  'file-missing': 'The host couldn’t find a required file.',
  'system-error': 'The operating system reported an error.',
  'rollback-failed': 'Orbis couldn’t restore the previous installation.',
  'recovery-required': 'There’s no automatic backup for this update.',
  'update-step-failed': 'The updater didn’t record a more specific cause.',
};

export type UpdateIssue = keyof typeof updateIssues;

export function isUpdateIssue(value: unknown): value is UpdateIssue {
  return typeof value === 'string' && Object.hasOwn(updateIssues, value);
}
