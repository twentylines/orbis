export function progressPercent(completed: number, total: number | null, settled = false): number | undefined {
  if (settled) return 100;
  if (total === null || total <= 0 || !Number.isSafeInteger(total) || !Number.isSafeInteger(completed) || completed < 0) return undefined;
  return Math.min(99, Math.floor((completed / total) * 100));
}

export function formatBackupBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const power = Math.min(4, Math.floor(Math.log(bytes) / Math.log(1024)));
  return `${(bytes / 1024 ** power).toLocaleString(undefined, { maximumFractionDigits: 1 })} ${['B', 'KiB', 'MiB', 'GiB', 'TiB'][power]}`;
}
