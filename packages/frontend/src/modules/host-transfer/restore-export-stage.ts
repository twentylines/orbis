export function restoreExportStage(stage: string | undefined) {
  const labels: Record<string, string> = {
    preparing: 'Preparing backup',
    inventory: 'Checking files',
    quiescing: 'Pausing apps',
    database: 'Copying database',
    copying: 'Copying app data',
    archiving: 'Creating archive',
    encrypting: 'Encrypting archive',
    resuming: 'Resuming apps',
    complete: 'Backup ready',
  };
  return labels[stage ?? ''] ?? 'Creating encrypted backup';
}
